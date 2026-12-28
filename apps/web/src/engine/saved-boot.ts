/**
 * A finished camera boot, kept in this browser so that a later launch restores
 * it instead of running the guest for minutes. It is a disposable copy: each
 * camera is owned by its durable save (`cameras/store.ts`), and a saved boot
 * that is missing, old or damaged only means a normal boot.
 *
 * It holds camera firmware. Nothing uploads it and no report includes it.
 */
const DIRECTORY = 'saved-boots';
const MARK = 'fujimod-saved-boot-launch';
const DAY_MS = 24 * 60 * 60 * 1000;
const REFUSED = '.refused';
const PIECE_BYTES = 1024 * 1024;
/** Largest file kept. An X-T4 takes 39 MB. */
const MAX_FILE_BYTES = 128 * 1024 * 1024;
/** Browser storage that must stay free for the cameras' own saves. */
export const MIN_FREE_BYTES = 1024 * 1024 * 1024;

/**
 * Firmware that boots slowly enough to be worth keeping, and whose restored
 * camera has been compared with a booted one before and after input.
 */
export const SAVED_BOOT_FIRMWARE: ReadonlySet<string> = new Set(['xt4-212']);

/**
 * Whether this device has room for a second camera image in memory. Phones,
 * tablets and computers that report less than 16 GB boot normally.
 */
export function savedBootSupported(host: {
  userAgent: string;
  maxTouchPoints: number;
  /** Chromium reports it, in GB; other browsers do not. */
  deviceMemory?: number;
}) {
  return !(
    (host.deviceMemory ?? 16) < 16 ||
    /Android/.test(host.userAgent) ||
    // iPhones and iPads name themselves Macs; no Mac has a touch screen.
    (/Mac OS X/.test(host.userAgent) && host.maxTouchPoints > 1)
  );
}

/**
 * Run one launch, and tell it whether it may use a saved boot. A mark stands
 * while it does. Finishing, reloading, navigating and closing all remove the
 * mark; a tab that dies for lack of memory cannot, so launches boot normally
 * for a day. They also do while another tab's launch holds the mark.
 */
export async function savedBootLaunch<T>(run: (allowed: boolean) => Promise<T>): Promise<T> {
  const clear = () => localStorage.removeItem(MARK);
  try {
    const age = Date.now() - Number(localStorage.getItem(MARK));
    if (age >= 0 && age < DAY_MS) return await run(false);
    localStorage.setItem(MARK, String(Date.now()));
  } catch {
    return run(false);
  }
  addEventListener('pagehide', clear);
  try {
    return await run(true);
  } finally {
    clear();
    removeEventListener('pagehide', clear);
  }
}

/** Give a camera image's memory back now; the collector can leave it for minutes. */
export function releaseImage(image: Uint8Array) {
  // Not in the ES2023 library; a browser without it collects the image later.
  (image.buffer as { transfer?: (length: number) => unknown }).transfer?.(0);
}
async function directory() {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(DIRECTORY, { create: true });
}
/** WebKit fails to stream a Blob this large, so hand out pieces. */
function pieces(bytes: Uint8Array<ArrayBuffer>) {
  let at = 0;
  return new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) {
      if (at < bytes.length) controller.enqueue(bytes.subarray(at, (at += PIECE_BYTES)));
      else controller.close();
    },
  });
}

/** The boot kept under `key`, or undefined. The gzip checksum rejects a damaged file. */
export async function readSavedBoot(key: string): Promise<Uint8Array | undefined> {
  try {
    const file = await (await (await directory()).getFileHandle(key)).getFile();
    const stored = new Uint8Array(await file.arrayBuffer());
    // A gzip file ends with the length of its content.
    const length = new DataView(stored.buffer).getUint32(stored.length - 4, true);
    const snapshot = new Uint8Array(length);
    const reader = pieces(stored).pipeThrough(new DecompressionStream('gzip')).getReader();
    let at = 0;
    for (let read = await reader.read(); !read.done; read = await reader.read()) {
      snapshot.set(read.value, at);
      at += read.value.length;
    }
    return snapshot;
  } catch {
    return undefined;
  }
}
/** Keep this boot in place of any other. Runs in a worker, where OPFS has sync handles. */
export async function keepSavedBoot(key: string, snapshot: Uint8Array<ArrayBuffer>) {
  const { quota = 0, usage = 0 } = await navigator.storage.estimate();
  if (quota - usage < MIN_FREE_BYTES) return;
  await discardSavedBoots();
  const file = await (
    await (await directory()).getFileHandle(key, { create: true })
  ).createSyncAccessHandle();
  try {
    const reader = pieces(snapshot).pipeThrough(new CompressionStream('gzip')).getReader();
    let at = 0;
    for (let read = await reader.read(); !read.done; read = await reader.read()) {
      at += file.write(read.value, { at });
      if (at > MAX_FILE_BYTES) throw Error('The saved boot is too large to keep.');
    }
  } finally {
    file.close();
  }
}
/** Delete the saved boot and keep none under `key`: restoring or capturing it failed. */
export async function refuseSavedBoot(key: string) {
  await discardSavedBoots();
  await (await directory()).getFileHandle(key + REFUSED, { create: true });
}
export async function savedBootRefused(key: string): Promise<boolean> {
  try {
    return !!(await (await directory()).getFileHandle(key + REFUSED));
  } catch {
    return false;
  }
}
async function discardSavedBoots() {
  const kept = await directory();
  for await (const name of kept.keys()) await kept.removeEntry(name);
}
