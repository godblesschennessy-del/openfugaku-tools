/** Saved boots: what may be restored, what must boot normally, and what is never lost. */
import { expect, test, vi } from 'vite-plus/test';
import type { EmulatorManifest } from 'fujimod/emulator';
import type { CardFile, EngineConfig, Scene } from '@fujimod/emulator-ui/engine/api';
import type {
  WasmRequest,
  WasmWorkerEvent,
} from '@fujimod/emulator-ui/engine/wasm-worker-protocol';
import type { CameraRecord, CameraSave } from '../cameras/store';
import {
  ATTEMPTS_EXPIRE_MS,
  MAX_ATTEMPTS,
  RESTORE_WAIT_MS,
  MIN_FREE_BYTES,
  SavedBootStore,
  savedBootSupported,
  type SavedBootPoint,
} from './saved-boot';
import { WasmWorkerRuntime } from './wasm-worker-runtime';
import { testCameraModule } from './wasm-test-module';

/** The part of a browser's private file system the store uses. */
function memoryStorage() {
  const files = new Map<string, Uint8Array<ArrayBuffer>>();
  const control = { quota: 10 * MIN_FREE_BYTES, full: false, closed: false };
  const missing = () => new DOMException('missing', 'NotFoundError');
  const handle = (name: string) => ({
    async getFile() {
      const bytes = files.get(name);
      if (!bytes) throw missing();
      return new Blob([bytes]);
    },
    async createSyncAccessHandle() {
      return {
        truncate: (size: number) => files.set(name, files.get(name)!.slice(0, size)),
        write(part: Uint8Array, { at }: { at: number }) {
          if (control.full && name.endsWith('.boot'))
            throw new DOMException('full', 'QuotaExceededError');
          const old = files.get(name)!;
          const next = new Uint8Array(Math.max(old.length, at + part.length));
          next.set(old);
          next.set(part, at);
          files.set(name, next);
          return part.length;
        },
        flush() {},
        close() {},
      };
    },
  });
  const directory = {
    async getFileHandle(name: string, options?: { create?: boolean }) {
      if (!files.has(name)) {
        if (!options?.create) throw missing();
        files.set(name, new Uint8Array());
      }
      return handle(name);
    },
    async removeEntry(name: string) {
      if (!files.delete(name)) throw missing();
    },
    async *keys() {
      yield* files.keys();
    },
  };
  const manager = {
    getDirectory: async () => {
      if (control.closed) throw new DOMException('No storage here.', 'SecurityError');
      return { getDirectoryHandle: async () => directory };
    },
    estimate: async () => ({ quota: control.quota, usage: 0 }),
  };
  return { files, control, manager: manager as unknown as StorageManager };
}
const boots = (files: Map<string, unknown>) =>
  [...files.keys()].filter((name) => name.endsWith('.boot'));
const point: SavedBootPoint = {
  firmwareId: 'xt4-212',
  key: 'key',
  storage: 'storage',
  ticks: '17',
  instructions: '34',
};
const image = new Uint8Array(5000).map((_, index) => index * 7);

test('a kept boot returns exactly for its own key and storage', async () => {
  const { files, manager } = memoryStorage();
  const store = new SavedBootStore(manager);
  await store.keep(point, image);
  expect(await store.find('xt4-212', 'key', 'storage')).toEqual({ ...point, snapshot: image });
  expect(boots(files)).toEqual(['xt4-212.boot']);
});

test.each([
  ['another key', 'other', 'storage'],
  ['other camera storage', 'key', 'other'],
])('%s finds nothing and deletes the old boot', async (_name, key, storage) => {
  const { files, manager } = memoryStorage();
  const store = new SavedBootStore(manager);
  await store.keep(point, image);
  expect(await store.find('xt4-212', key, storage)).toBeUndefined();
  expect(boots(files)).toEqual([]);
});

test('truncated, altered and foreign files are never restored', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { files, manager } = memoryStorage();
  const store = new SavedBootStore(manager);
  await store.keep(point, image);
  const good = files.get('xt4-212.boot')!;
  const damaged: Uint8Array<ArrayBuffer>[] = [
    new Uint8Array(),
    good.slice(0, 10),
    good.slice(0, 200),
    good.slice(0, -1),
    new Uint8Array([...good, 0]),
    new TextEncoder().encode('fujimod-saved-boot-1\n{not json}\n'),
    new TextEncoder().encode('fujimod-saved-boot-1\nnull\n'),
  ];
  // Every single altered byte is caught, in the header as well as in the image.
  for (let at = 0; at < good.length; at += 11) {
    const bytes = good.slice();
    bytes[at]! ^= 1;
    damaged.push(bytes);
  }
  for (const bytes of damaged) {
    files.set('xt4-212.boot', bytes);
    const found = await store.find('xt4-212', 'key', 'storage');
    // The tick and instruction counts are checked against the restored camera instead.
    if (found) expect([found.ticks, found.instructions]).not.toEqual(['17', '34']);
    else expect(boots(files)).toEqual([]);
  }
  vi.restoreAllMocks();
});

test('one boot is kept at a time, and a failed write leaves none', async () => {
  const { files, control, manager } = memoryStorage();
  const store = new SavedBootStore(manager);
  files.set('older.boot', new Uint8Array(9));
  await store.keep(point, image);
  await store.keep({ ...point, key: 'next' }, image);
  expect(boots(files)).toEqual(['xt4-212.boot']);
  expect((await store.find('xt4-212', 'next', 'storage'))?.key).toBe('next');
  control.full = true;
  await expect(store.keep(point, image)).rejects.toThrow('full');
  expect(boots(files)).toEqual([]);
});

test('nothing is kept without ample free browser storage', async () => {
  const { control, manager } = memoryStorage();
  const store = new SavedBootStore(manager);
  expect(await store.room()).toBe(true);
  control.quota = MIN_FREE_BYTES - 1;
  expect(await store.room()).toBe(false);
});

test('a build that keeps failing to restore stops trying; a new build may try', async () => {
  const { files, manager } = memoryStorage();
  const store = new SavedBootStore(manager);
  const crash = async () => {
    throw Error('out of memory');
  };
  for (let count = 0; count < MAX_ATTEMPTS; count++) {
    await expect(store.attempt('key', 'restore', crash)).rejects.toThrow('out of memory');
    // Capturing another boot in between proves nothing about restoring one.
    if (count + 1 < MAX_ATTEMPTS)
      expect(await store.attempt('key', 'capture', async () => 'captured')).toBe('captured');
  }
  const run = vi.fn(async () => 'ran');
  expect(await store.attempt('key', 'restore', run)).toBeUndefined();
  expect(await store.attempt('key', 'capture', run)).toBeUndefined();
  expect(run).not.toHaveBeenCalled();
  expect(await store.attempt('new build', 'restore', run)).toBe('ran');
  // A half-written count is thrown away with that launch.
  files.set('attempts.json', new TextEncoder().encode('{"key":"new bu'));
  expect(await store.attempt('new build', 'restore', run)).toBeUndefined();
  expect(await store.attempt('new build', 'restore', run)).toBe('ran');
});

test('a tab that dies whenever it captures stops trying, though nothing was there to restore', async () => {
  const store = new SavedBootStore(memoryStorage().manager);
  const dies = vi.fn(async () => {
    throw Error('the tab is gone');
  });
  for (let launch = 0; launch < MAX_ATTEMPTS + 2; launch++) {
    await store.attempt('key', 'restore', async () => false);
    await store.attempt('key', 'capture', dies).catch(() => {});
  }
  expect(dies).toHaveBeenCalledTimes(MAX_ATTEMPTS);
});

test('unfinished attempts are forgotten after a day', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const store = new SavedBootStore(memoryStorage().manager);
    const crash = async () => Promise.reject(Error('reloaded'));
    for (let count = 0; count < MAX_ATTEMPTS; count++)
      await store.attempt('key', 'restore', crash).catch(() => {});
    vi.setSystemTime(Date.now() + ATTEMPTS_EXPIRE_MS - 1000);
    expect(await store.attempt('key', 'restore', async () => 'ran')).toBeUndefined();
    vi.setSystemTime(Date.now() + 2000);
    expect(await store.attempt('key', 'restore', async () => 'ran')).toBe('ran');
  } finally {
    vi.useRealTimers();
  }
});

test('a restore waits for another tab; a capture, which holds a camera still, does not', async () => {
  const store = new SavedBootStore(memoryStorage().manager);
  const order: string[] = [];
  const capture = vi.fn(async () => 'captured');
  let second: Promise<unknown> | undefined;
  await store.attempt('key', 'restore', async () => {
    second = store.attempt('key', 'restore', async () => order.push('second'));
    expect(await store.attempt('key', 'capture', capture)).toBeUndefined();
    order.push('first');
    return true;
  });
  await second;
  expect(order).toEqual(['first', 'second']);
  expect(capture).not.toHaveBeenCalled();
});

test('a restore stops waiting for a tab that never finishes', async () => {
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort());
  try {
    const store = new SavedBootStore(memoryStorage().manager);
    const run = vi.fn(async () => 'ran');
    expect(await store.attempt('key', 'restore', run)).toBeUndefined();
    expect(run).not.toHaveBeenCalled();
    expect(timeout).toHaveBeenCalledWith(RESTORE_WAIT_MS);
  } finally {
    timeout.mockRestore();
  }
});

test('phones, tablets and computers with little memory boot normally', () => {
  const mac =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15';
  expect(savedBootSupported({ userAgent: mac, maxTouchPoints: 0 })).toBe(true);
  expect(savedBootSupported({ userAgent: mac, maxTouchPoints: 5 })).toBe(false);
  expect(savedBootSupported({ userAgent: mac, maxTouchPoints: 0, deviceMemory: 8 })).toBe(true);
  expect(savedBootSupported({ userAgent: mac, maxTouchPoints: 0, deviceMemory: 4 })).toBe(false);
  expect(savedBootSupported({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0)' })).toBe(false);
  expect(savedBootSupported({ userAgent: 'Mozilla/5.0 (Linux; Android 16)' })).toBe(false);
});

interface Launch {
  config?: Partial<EngineConfig>;
  dat?: number[];
  files?: CardFile[];
  scene?: Scene;
  seedIdentity?: { path: string; sha256: string }[];
  savedBoot?: boolean;
  identity?: string;
  moduleIdentity?: string;
  code?: string;
  manifest?: Partial<EmulatorManifest>;
  module?: (fake: ReturnType<typeof testCameraModule>) => void;
  save?: (save: CameraSave) => void | Promise<void>;
}
/** One browser: its file system and camera save outlive each launch's worker. */
function browser() {
  const disk = memoryStorage();
  const state = { saved: undefined as CameraSave | undefined, revision: 0 };
  async function launch(options: Launch = {}) {
    const events: WasmWorkerEvent[] = [];
    const writes: Promise<void>[] = [];
    const modules: ReturnType<typeof testCameraModule>[] = [];
    const pending = new Map<number, (event: WasmWorkerEvent) => void>();
    const store = new SavedBootStore(disk.manager);
    const manifest: EmulatorManifest = {
      schema: 1,
      abi: 1,
      module: '',
      wasm: '',
      construction: 'application',
      session: { configurationId: 'xt4-212' },
      rewind: false,
      ticksPerSecond: 54000000,
      // The fake module's snapshots stand at this tick.
      bootTicks: 17,
      output: 0,
      ...options.manifest,
    };
    const runtime = new WasmWorkerRuntime(
      (event) => {
        events.push(event);
        if (event.type === 'reply' || event.type === 'error') pending.get(event.serial!)?.(event);
      },
      async () => {
        const fake = testCameraModule();
        options.module?.(fake);
        modules.push(fake);
        return {
          module: fake.module,
          manifest,
          identity: options.identity ?? 'binary',
          moduleIdentity: async () => options.moduleIdentity ?? 'module',
        };
      },
      {
        saved: async () => state.saved,
        async save(_id, revision, save) {
          await options.save?.(save);
          state.saved = save;
          state.revision = revision + 1;
          return { revision: revision + 1, savedAt: 1 } as CameraRecord;
        },
      },
      {
        store,
        code: options.code ?? 'worker-1.js',
        write: (at, snapshot) =>
          void writes.push(store.keep(at, snapshot as Uint8Array<ArrayBuffer>)),
      },
    );
    let serial = 0;
    const send = (request: WasmRequest) =>
      new Promise<WasmWorkerEvent>((resolve) => {
        pending.set(++serial, resolve);
        runtime.receive({ type: 'rpc', serial, request });
      });
    const reply = await send({
      action: 'boot',
      dat: new Uint8Array(options.dat ?? [1]).buffer,
      config: {
        firmwareId: 'xt4-212',
        bundle: 'https://example.invalid/runtime/',
        sceneInput: false,
        camera: { id: 'camera', revision: state.revision, modEnabled: false },
        ...options.config,
      },
      files: options.files ?? [],
      scene: options.scene,
      seedIdentity: options.seedIdentity ?? [],
      savedBoot: options.savedBoot ?? true,
    });
    const keptAtReply = writes.length;
    // Requests are served in order, so this one waits for the capture behind the boot.
    await send({ action: 'card_state' });
    await Promise.all(writes);
    const calls = modules.flatMap((fake) => fake.calls);
    return {
      events,
      modules,
      reply,
      send,
      keptAtReply,
      kept: writes.length,
      restored: modules.length === 1 && calls.some((call) => call.action === 'load_snapshot'),
      booted: calls.some((call) => call.action === 'release_boot_inputs'),
      /** Stop the live clock, as closing the camera does. */
      close: () => runtime['stop'](),
    };
  }
  return { disk, state, launch };
}

test('the second launch restores the first one’s boot and still saves the camera', async () => {
  const b = browser();
  const first = await b.launch();
  expect(first.reply.type).toBe('reply');
  expect([first.booted, first.restored]).toEqual([true, false]);
  expect([first.keptAtReply, first.kept]).toEqual([0, 1]);
  first.close();
  const second = await b.launch();
  expect(second.reply.type).toBe('reply');
  expect([second.booted, second.restored, second.kept]).toEqual([false, true, 0]);
  expect(b.state.revision).toBe(2);
  expect(second.events.some((event) => event.type === 'metrics')).toBe(true);
  expect((await second.send({ action: 'press', id: 'menu' })).type).toBe('reply');
  second.close();
});

const changed: [string, Launch][] = [
  ['a new runtime binary', { identity: 'other' }],
  ['new generated module text', { moduleIdentity: 'other' }],
  ['new worker code', { code: 'worker-2.js' }],
  ['a changed manifest', { manifest: { jitThreshold: 5 } }],
  [
    'other camera settings',
    { manifest: { session: { configurationId: 'xt4-212', settings: {} } } },
  ],
  ['other firmware bytes', { dat: [2] }],
  ['a body that boots quickly', { config: { firmwareId: 'x70-110' } }],
  ['a user-requested restart', { config: { restart: true } }],
  ['held buttons', { config: { bootInputs: [{ id: 'menu' }] } }],
  ['chosen switch positions', { config: { initialPositions: { focus: 'M' } } }],
  ['a replay', { config: { execution: { mode: 'live' } } }],
  ['SD card files', { files: [{ path: '/a', bytes: new Uint8Array([1]) }] }],
  ['SD card identities', { seedIdentity: [{ path: '/a', sha256: 'a' }] }],
  ['a scene', { scene: { width: 1, height: 1, rgb: new Uint8Array(3) } }],
  ['modifications', { config: { camera: { id: 'camera', revision: 1, modEnabled: true } } }],
  ['a session without a saved camera', { config: { camera: undefined } }],
  ['a phone', { savedBoot: false }],
];
test.each(changed)('%s boots normally', async (_name, options) => {
  const b = browser();
  (await b.launch()).close();
  const second = await b.launch(options);
  expect(second.reply.type).toBe('reply');
  expect([second.booted, second.restored]).toEqual([true, false]);
  second.close();
});

test('changed, missing or powered-off camera storage boots normally', async () => {
  for (const change of [
    (saved: CameraSave) => ({ ...saved, durable: new Uint8Array([1, 3]).buffer }),
    (saved: CameraSave) => ({ ...saved, poweredOn: false }),
    () => undefined,
  ]) {
    const b = browser();
    (await b.launch()).close();
    b.state.saved = change(b.state.saved!);
    const second = await b.launch();
    expect([second.booted, second.restored]).toEqual([true, false]);
    second.close();
  }
});

test('a private window without file storage boots normally, in the module it already loaded', async () => {
  const b = browser();
  b.disk.control.closed = true;
  for (let count = 0; count < 2; count++) {
    const launch = await b.launch();
    expect(launch.reply.type).toBe('reply');
    expect([launch.booted, launch.restored, launch.kept]).toEqual([true, false, 0]);
    expect(launch.modules.length).toBe(1);
    launch.close();
  }
});

test('a camera that does not restore as it was kept boots in a fresh module', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const faults: Launch['module'][] = [
    // Reports another time than the kept point.
    ({ module }) => {
      const restore = module.Camera.fromSnapshot.bind(module.Camera);
      module.Camera.fromSnapshot = (bytes) => {
        const camera = restore(bytes);
        camera.runUntil(18n);
        return camera;
      };
    },
    // Stands at the kept point after another number of instructions, or the reverse.
    ...(['ticks', 'instructions'] as const).map((field): Launch['module'] => ({ module }) => {
      const restore = module.Camera.fromSnapshot.bind(module.Camera);
      module.Camera.fromSnapshot = (bytes) => {
        const camera = restore(bytes);
        const status = camera.status.bind(camera);
        camera.status = () => Object.assign(status(), { [field]: 5n });
        return camera;
      };
    }),
    // Carries other storage than the camera's save.
    ({ module }) => {
      const restore = module.Camera.fromSnapshot.bind(module.Camera);
      module.Camera.fromSnapshot = (bytes) => {
        const camera = restore(bytes);
        camera.save = () => ({ durable: new Uint8Array([9]), positions: {}, poweredOn: true });
        return camera;
      };
    },
    ({ module }) => {
      module.Camera.fromSnapshot = () => {
        throw new WebAssembly.RuntimeError('unreachable');
      };
    },
  ];
  for (const module of faults) {
    const b = browser();
    (await b.launch()).close();
    const second = await b.launch({ module });
    expect(second.reply.type).toBe('reply');
    expect(second.booted).toBe(true);
    expect(second.modules).toHaveLength(2);
    expect(second.modules[1]!.calls.some((call) => call.action === 'load_snapshot')).toBe(false);
    expect(second.kept).toBe(0);
    expect(boots(b.disk.files)).toEqual([]);
    expect([...new Uint8Array(b.state.saved!.durable)]).toEqual([1, 2]);
    second.close();
  }
  warn.mockRestore();
});

test('a browser with little storage left keeps no boot', async () => {
  const b = browser();
  b.disk.control.quota = MIN_FREE_BYTES - 1;
  const first = await b.launch();
  expect([first.booted, first.kept]).toEqual([true, 0]);
  first.close();
});

test('the camera stands still from the end of its boot until it is captured', async () => {
  const b = browser();
  const first = await b.launch({ save: () => new Promise((resolve) => setTimeout(resolve, 100)) });
  expect(first.kept).toBe(1);
  const file = new TextDecoder().decode(b.disk.files.get('xt4-212.boot'));
  expect(JSON.parse(file.split('\n')[1]!)).toMatchObject({ ticks: '17' });
  first.close();
});

test('a full browser gives a saved boot’s room back to the camera’s own save', async () => {
  const b = browser();
  (await b.launch()).close();
  expect(boots(b.disk.files)).toHaveLength(1);
  const second = await b.launch({
    save() {
      if (boots(b.disk.files).length) throw new DOMException('full', 'QuotaExceededError');
    },
  });
  expect(second.restored).toBe(true);
  expect(boots(b.disk.files)).toEqual([]);
  expect(b.state.revision).toBe(2);
  expect(second.events.some((event) => event.type === 'saved' && event.error)).toBe(false);
  second.close();
});

test('a camera that could not be saved is not kept either', async () => {
  const b = browser();
  const first = await b.launch({
    save() {
      throw Error('This camera changed in another tab. Reload it before saving.');
    },
  });
  expect(first.kept).toBe(0);
  expect(boots(b.disk.files)).toEqual([]);
  first.close();
});

test('a restored camera that stops is not restored again', async () => {
  const b = browser();
  (await b.launch()).close();
  const second = await b.launch();
  expect(second.restored).toBe(true);
  second.modules[0]!.fail();
  await vi.waitFor(() => {
    expect(second.events.some((event) => event.type === 'error' && event.fault)).toBe(true);
    expect(boots(b.disk.files)).toEqual([]);
  });
  second.close();
});
