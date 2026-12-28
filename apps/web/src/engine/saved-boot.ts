/**
 * A finished camera boot, kept in this browser so that a later launch restores
 * it instead of running the guest for minutes. Each camera is owned by its
 * durable save (`cameras/store.ts`); a saved boot is a disposable copy of what
 * booting that save reaches, and every doubt about one means a normal boot.
 *
 * A saved boot holds camera firmware. It never leaves the browser: nothing
 * uploads it and no report includes it.
 */
import { digest } from './identity';

const DIRECTORY = 'saved-boots';
const LOCK = 'fujimod-saved-boot';
const MAGIC = 'fujimod-saved-boot-1';
const ATTEMPTS = 'attempts.json';
const HEAD_BYTES = 4096;
const PIECE_BYTES = 1024 * 1024;
/** Largest stored file, and largest camera image it may expand to. */
export const MAX_STORED_BYTES = 128 * 1024 * 1024;
export const MAX_SNAPSHOT_BYTES = 512 * 1024 * 1024;
/** Browser storage that must stay free, so a saved boot never displaces a camera's own save. */
export const MIN_FREE_BYTES = 1024 * 1024 * 1024;
/** Unfinished attempts (a closed or crashed tab, a failed restore) before a build stops trying for a day. */
export const MAX_ATTEMPTS = 2;
export const ATTEMPTS_EXPIRE_MS = 24 * 60 * 60 * 1000;
/** How long a restore waits for another tab, or for a page being closed, to finish its own step. */
export const RESTORE_WAIT_MS = 10_000;

/**
 * Firmware that boots slowly enough to be worth keeping, and whose restored
 * camera has been compared with a booted one before and after input.
 */
export const SAVED_BOOT_FIRMWARE: ReadonlySet<string> = new Set(['xt4-212']);

/**
 * Whether this device has memory for a second camera image: capturing or
 * restoring one grows an X-T4's Wasm memory from about 700 MiB to 1.1 GiB.
 * Phones, tablets and computers that report less than 8 GB boot normally.
 */
export function savedBootSupported(host: {
  userAgent: string;
  maxTouchPoints?: number;
  /** Chromium reports it, in GB; other browsers do not. */
  deviceMemory?: number;
}) {
  return !(
    (host.deviceMemory ?? 8) < 8 ||
    /Android|iPhone|iPad|Mobi/.test(host.userAgent) ||
    // iPadOS names itself a Mac.
    (/Macintosh/.test(host.userAgent) && (host.maxTouchPoints ?? 0) > 1)
  );
}

export interface SavedBootPoint {
  firmwareId: string;
  /** Digest of everything the boot depended on except the camera's storage. */
  key: string;
  /** Digest of the camera's durable storage, both in the snapshot and in its published save. */
  storage: string;
  ticks: string;
  instructions: string;
}
export interface SavedBoot extends SavedBootPoint {
  snapshot: Uint8Array;
}
interface Header extends SavedBootPoint {
  snapshotBytes: number;
  storedBytes: number;
  sha256: string;
}
interface Attempts {
  key: string;
  count: number;
  /** Host time of the last attempt. */
  at: number;
}

function parseHeader(text: string): Header | undefined {
  const [magic, json, rest] = text.split('\n', 3);
  if (magic !== MAGIC || !json || rest === undefined) return undefined;
  const value = JSON.parse(json) as Partial<Header> | null;
  if (
    !value ||
    ![value.firmwareId, value.key, value.storage, value.ticks, value.instructions].every(
      (field) => typeof field === 'string',
    ) ||
    typeof value.sha256 !== 'string' ||
    !Number.isSafeInteger(value.snapshotBytes) ||
    !Number.isSafeInteger(value.storedBytes) ||
    value.snapshotBytes! <= 0 ||
    value.snapshotBytes! > MAX_SNAPSHOT_BYTES ||
    value.storedBytes! <= 0 ||
    value.storedBytes! > MAX_STORED_BYTES
  )
    return undefined;
  return value as Header;
}

/** WebKit fails to read a Blob or Response this large as one stream, so hand out pieces. */
function pieces(bytes: Uint8Array<ArrayBuffer>) {
  let at = 0;
  return new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) {
      if (at < bytes.length) controller.enqueue(bytes.subarray(at, (at += PIECE_BYTES)));
      else controller.close();
    },
  });
}
async function gzip(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const reader = pieces(bytes).pipeThrough(new CompressionStream('gzip')).getReader();
  const parts: Uint8Array[] = [];
  let length = 0;
  for (let read = await reader.read(); !read.done; read = await reader.read()) {
    length += read.value.length;
    if (length > MAX_STORED_BYTES) throw Error('The saved boot is too large to keep.');
    parts.push(read.value);
  }
  const result = new Uint8Array(length);
  let at = 0;
  for (const part of parts) {
    result.set(part, at);
    at += part.length;
  }
  return result;
}
/** Inflate exactly `length` bytes; anything shorter or longer is not the image that was kept. */
async function gunzip(bytes: Uint8Array<ArrayBuffer>, length: number): Promise<Uint8Array> {
  const reader = pieces(bytes).pipeThrough(new DecompressionStream('gzip')).getReader();
  const result = new Uint8Array(length);
  let at = 0;
  for (let read = await reader.read(); !read.done; read = await reader.read()) {
    if (at + read.value.length > length) throw Error('The saved boot is longer than declared.');
    result.set(read.value, at);
    at += read.value.length;
  }
  if (at !== length) throw Error('The saved boot is shorter than declared.');
  return result;
}

/** OPFS sync handles exist in dedicated workers, where every method here runs. */
async function writeFile(handle: FileSystemFileHandle, parts: Uint8Array<ArrayBuffer>[]) {
  const file = await handle.createSyncAccessHandle();
  try {
    file.truncate(0);
    let at = 0;
    for (const part of parts)
      for (let from = 0; from < part.length;) {
        const count = file.write(part.subarray(from), { at });
        if (count <= 0) throw Error('The saved boot could not be written.');
        from += count;
        at += count;
      }
    file.flush();
  } finally {
    file.close();
  }
}

/** The one saved boot of this browser. Every failure is reported as "no saved boot". */
export class SavedBootStore {
  constructor(private storage: StorageManager = navigator.storage) {}
  private async directory() {
    return (await this.storage.getDirectory()).getDirectoryHandle(DIRECTORY, { create: true });
  }
  /** Whether keeping a boot leaves ample room for the cameras' own saves. */
  async room(): Promise<boolean> {
    const { quota, usage } = await this.storage.estimate();
    return quota !== undefined && usage !== undefined && quota - usage >= MIN_FREE_BYTES;
  }
  /** The saved boot for exactly this key and camera storage. Any other one is deleted. */
  async find(firmwareId: string, key: string, storage: string): Promise<SavedBoot | undefined> {
    try {
      const file = await (
        await (await this.directory()).getFileHandle(firmwareId + '.boot')
      ).getFile();
      const head = await file.slice(0, HEAD_BYTES).text();
      const header = parseHeader(head);
      const start = head.indexOf('\n', MAGIC.length + 1) + 1;
      if (
        header?.firmwareId === firmwareId &&
        header.key === key &&
        header.storage === storage &&
        file.size === start + header.storedBytes
      ) {
        const stored = new Uint8Array(await file.slice(start).arrayBuffer());
        if ((await digest(stored)) === header.sha256) {
          const { snapshotBytes, storedBytes: _stored, sha256: _sha256, ...point } = header;
          return { ...point, snapshot: await gunzip(stored, snapshotBytes) };
        }
      }
    } catch (error) {
      if (error instanceof DOMException && error.name === 'NotFoundError') return undefined;
      console.warn('The saved boot is unreadable:', error);
    }
    await this.discard();
    return undefined;
  }
  /** Replace whatever is kept with this boot. */
  async keep(point: SavedBootPoint, snapshot: Uint8Array<ArrayBuffer>): Promise<void> {
    if (snapshot.length > MAX_SNAPSHOT_BYTES) throw Error('The camera image is too large to keep.');
    const stored = await gzip(snapshot);
    const header: Header = {
      ...point,
      snapshotBytes: snapshot.length,
      storedBytes: stored.length,
      sha256: await digest(stored),
    };
    // Another tab may be restoring or writing: wait for it, then replace its file.
    await navigator.locks.request(LOCK, async () => {
      await this.discard();
      const name = point.firmwareId + '.boot';
      const directory = await this.directory();
      try {
        const head = new TextEncoder().encode(`${MAGIC}\n${JSON.stringify(header)}\n`);
        await writeFile(await directory.getFileHandle(name, { create: true }), [head, stored]);
      } catch (error) {
        await directory.removeEntry(name).catch(() => {});
        throw error;
      }
    });
  }
  /** Delete every saved boot. The attempt count stays. */
  async discard(): Promise<void> {
    try {
      const directory = await this.directory();
      const names: string[] = [];
      for await (const name of directory.keys()) if (name !== ATTEMPTS) names.push(name);
      for (const name of names) await directory.removeEntry(name).catch(() => {});
    } catch {
      // Storage that cannot be listed holds nothing a launch would use.
    }
  }
  /**
   * Run one step that needs a second camera image in memory, alone among this
   * browser's tabs. A step that never finishes, because the tab died or it
   * threw, stays counted; after MAX_ATTEMPTS the build stops trying for a day.
   * Only a restore that produced a camera clears the count: `run` returns a
   * falsy value when there was nothing to restore.
   */
  async attempt<T>(key: string, step: 'restore' | 'capture', run: () => Promise<T>) {
    let started = false;
    const exclusive = async (lock: Lock | null) => {
      if (!lock) return undefined;
      started = true;
      const before = await this.attempts(key);
      if (before >= MAX_ATTEMPTS) return undefined;
      await this.count(key, before + 1);
      const result = await run();
      await this.count(key, step === 'restore' && result ? 0 : before);
      return result;
    };
    // A capture holds a running camera still, so it never waits.
    if (step === 'capture') return navigator.locks.request(LOCK, { ifAvailable: true }, exclusive);
    try {
      const signal = AbortSignal.timeout(RESTORE_WAIT_MS);
      return await navigator.locks.request(LOCK, { signal }, exclusive);
    } catch (error) {
      if (started) throw error;
      return undefined;
    }
  }
  private async attempts(key: string): Promise<number> {
    try {
      const file = await (await (await this.directory()).getFileHandle(ATTEMPTS)).getFile();
      const { key: counted, count, at } = JSON.parse(await file.text()) as Attempts;
      const age = Date.now() - at;
      return counted === key && age >= 0 && age < ATTEMPTS_EXPIRE_MS ? count : 0;
    } catch (error) {
      if (error instanceof DOMException && error.name === 'NotFoundError') return 0;
      // A tab died while counting. Skip this launch and start over with the next one.
      await (await this.directory()).removeEntry(ATTEMPTS);
      return MAX_ATTEMPTS;
    }
  }
  private async count(key: string, count: number) {
    const value: Attempts = { key, count, at: Date.now() };
    const directory = await this.directory();
    await writeFile(await directory.getFileHandle(ATTEMPTS, { create: true }), [
      new TextEncoder().encode(JSON.stringify(value)),
    ]);
  }
}
