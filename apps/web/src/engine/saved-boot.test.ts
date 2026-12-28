/** Saved boots: what may be restored, what must boot normally, and what is never lost. */
import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test';
import type { EmulatorManifest } from 'fujimod/emulator';
import type { CardFile, EngineConfig, Scene } from '@fujimod/emulator-ui/engine/api';
import type {
  WasmRequest,
  WasmWorkerEvent,
  WasmWorkerRequest,
} from '@fujimod/emulator-ui/engine/wasm-worker-protocol';
import type { CameraRecord, CameraSave } from '../cameras/store';
import {
  keepSavedBoot,
  MIN_FREE_BYTES,
  readSavedBoot,
  savedBootLaunch,
  savedBootSupported,
} from './saved-boot';
import { WasmEngine } from './wasm-engine';
import { WasmWorkerRuntime } from './wasm-worker-runtime';
import { testCameraModule } from './wasm-test-module';

/** One browser: its files, page storage and camera save outlive each launch. */
let files: Map<string, Uint8Array<ArrayBuffer>>;
let page: Map<string, string>;
let disk: { quota: number; closed: boolean };
let moduleText: string;
let state: { saved?: CameraSave; revision: number };
beforeEach(() => {
  files = new Map();
  page = new Map();
  disk = { quota: 2 * MIN_FREE_BYTES, closed: false };
  moduleText = 'module';
  state = { revision: 0 };
  const directory = {
    async getFileHandle(name: string, options?: { create?: boolean }) {
      if (!files.has(name)) {
        if (!options?.create) throw new DOMException('missing', 'NotFoundError');
        files.set(name, new Uint8Array());
      }
      return {
        getFile: async () => new Blob([files.get(name)!]),
        createSyncAccessHandle: async () => ({
          write(part: Uint8Array, { at }: { at: number }) {
            const next = new Uint8Array(at + part.length);
            next.set(files.get(name)!);
            next.set(part, at);
            files.set(name, next);
            return part.length;
          },
          close() {},
        }),
      };
    },
    removeEntry: async (name: string) => void files.delete(name),
    async *keys() {
      yield* [...files.keys()].values();
    },
  };
  vi.stubGlobal('navigator', {
    languages: [],
    storage: {
      async getDirectory() {
        if (disk.closed) throw new DOMException('No storage here.', 'SecurityError');
        return { getDirectoryHandle: async () => directory };
      },
      estimate: async () => ({ quota: disk.quota, usage: 0 }),
    },
  });
  vi.stubGlobal('fetch', async () => new Response(moduleText));
  vi.stubGlobal('localStorage', {
    getItem: (name: string) => page.get(name) ?? null,
    setItem: (name: string, value: string) => void page.set(name, value),
    removeItem: (name: string) => void page.delete(name),
  });
  const events = new EventTarget();
  vi.stubGlobal('addEventListener', events.addEventListener.bind(events));
  vi.stubGlobal('removeEventListener', events.removeEventListener.bind(events));
  vi.stubGlobal('dispatchEvent', events.dispatchEvent.bind(events));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

test('a kept boot comes back whole, and replaces the one before', async () => {
  const snapshot = crypto.getRandomValues(new Uint8Array(65536));
  await keepSavedBoot('old', new Uint8Array([1]));
  await keepSavedBoot('new', snapshot);
  expect([...files.keys()]).toEqual(['new']);
  expect(await readSavedBoot('new')).toEqual(snapshot);
  expect(await readSavedBoot('old')).toBeUndefined();
});

test('a truncated or corrupt file is not a saved boot', async () => {
  await keepSavedBoot('key', crypto.getRandomValues(new Uint8Array(65536)));
  const stored = files.get('key')!;
  for (const length of [0, 3, 100, stored.length >> 1, stored.length - 1]) {
    files.set('key', stored.slice(0, length));
    expect(await readSavedBoot('key')).toBeUndefined();
  }
  for (const at of [0, stored.length >> 1, stored.length - 6, stored.length - 2]) {
    const damaged = stored.slice();
    damaged[at] = damaged[at]! ^ 1;
    files.set('key', damaged);
    expect(await readSavedBoot('key')).toBeUndefined();
  }
});

test('a launch interrupted by a reload, a navigation or a close costs nothing', async () => {
  for (let interruption = 0; interruption < 3; interruption++) {
    const launch = savedBootLaunch(async (allowed) => {
      expect(allowed).toBe(true);
      expect(page.size).toBe(1);
      return new Promise<never>(() => {});
    });
    void launch;
    dispatchEvent(new Event('pagehide'));
    expect(page.size).toBe(0);
  }
  expect(await savedBootLaunch(async (allowed) => allowed)).toBe(true);
  await savedBootLaunch(async () => Promise.reject(Error('closed'))).catch(() => {});
  expect(page.size).toBe(0);
});

test('a tab that dies during a launch stops later ones from trying for a day', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  void savedBootLaunch(async () => new Promise<never>(() => {}));
  const launch = () => savedBootLaunch(async (allowed) => allowed);
  expect([await launch(), await launch()]).toEqual([false, false]);
  vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1000 - 1);
  expect(await launch()).toBe(false);
  vi.setSystemTime(Date.now() + 1);
  expect([await launch(), await launch()]).toEqual([true, true]);
});

test('a page without storage boots normally', async () => {
  vi.stubGlobal('localStorage', undefined);
  expect(await savedBootLaunch(async (allowed) => allowed)).toBe(false);
});

test('phones, tablets and computers with little memory boot normally', () => {
  const mac = { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', maxTouchPoints: 0 };
  expect(savedBootSupported(mac)).toBe(true);
  expect(savedBootSupported({ ...mac, deviceMemory: 16 })).toBe(true);
  expect(savedBootSupported({ ...mac, deviceMemory: 8 })).toBe(false);
  expect(savedBootSupported({ ...mac, maxTouchPoints: 5 })).toBe(false);
  const phone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)';
  expect(savedBootSupported({ userAgent: phone, maxTouchPoints: 5 })).toBe(false);
  const android = 'Mozilla/5.0 (Linux; Android 16)';
  expect(savedBootSupported({ userAgent: android, maxTouchPoints: 5 })).toBe(false);
});

test('only a listed body on a supported device asks for a saved boot', async () => {
  const asks = async (firmwareId: string, deviceMemory: number) => {
    vi.stubGlobal('navigator', { userAgent: 'Macintosh', maxTouchPoints: 0, deviceMemory });
    vi.stubGlobal('document', { baseURI: 'https://example.invalid/' });
    const sent: WasmWorkerRequest[] = [];
    const worker = { postMessage: (message: WasmWorkerRequest) => void sent.push(message) };
    const engine = new WasmEngine(
      () => {},
      () => worker as unknown as Worker,
    );
    const config = { firmwareId, bundle: '/runtime/', sceneInput: false };
    void engine.boot(new ArrayBuffer(1), config, () => {});
    const boot = () =>
      sent.flatMap((message) =>
        message.type === 'rpc' && message.request.action === 'boot' ? [message.request] : [],
      );
    await vi.waitFor(() => expect(boot()).toHaveLength(1));
    dispatchEvent(new Event('pagehide'));
    return boot()[0]!.savedBoot;
  };
  expect(await asks('xt4-212', 16)).toBe(true);
  expect(await asks('xt4-212', 8)).toBe(false);
  expect(await asks('x70-110', 16)).toBe(false);
});

interface Launch {
  config?: Partial<EngineConfig>;
  dat?: number[];
  files?: CardFile[];
  scene?: Scene;
  savedBoot?: boolean;
  identity?: string;
  code?: string;
  manifest?: Partial<EmulatorManifest>;
  module?: (fake: ReturnType<typeof testCameraModule>) => void;
}
async function launch(options: Launch = {}) {
  const events: WasmWorkerEvent[] = [];
  const modules: ReturnType<typeof testCameraModule>[] = [];
  const pending = new Map<number, (event: WasmWorkerEvent) => void>();
  const manifest: EmulatorManifest = {
    schema: 1,
    abi: 1,
    module: './camera.mjs',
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
      if (!modules.length) options.module?.(fake);
      modules.push(fake);
      return { module: fake.module, manifest, identity: options.identity ?? 'binary' };
    },
    {
      saved: async () => state.saved,
      async save(_id, revision, save) {
        state = { saved: save, revision: revision + 1 };
        return { revision: revision + 1, savedAt: 1 } as CameraRecord;
      },
    },
    options.code ?? 'worker-1.js',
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
    seedIdentity: [],
    savedBoot: options.savedBoot ?? true,
  });
  expect(reply.type).toBe('reply');
  const did = (action: string) =>
    modules.some((fake) => fake.calls.some((call) => call.action === action));
  return {
    events,
    modules,
    send,
    restored: did('load_snapshot'),
    booted: did('release_boot_inputs'),
    /** Stop the live clock, as closing the camera does. */
    close: () => runtime['stop'](),
  };
}
const kept = () => [...files.keys()].filter((name) => !name.endsWith('.refused')).length;

test('the second launch restores the first one’s boot and still saves the camera', async () => {
  const first = await launch();
  expect([first.booted, first.restored, kept()]).toEqual([true, false, 1]);
  first.close();
  const second = await launch();
  expect([second.booted, second.restored]).toEqual([false, true]);
  expect(state.revision).toBe(2);
  expect(second.events.some((event) => event.type === 'metrics')).toBe(true);
  expect((await second.send({ action: 'press', id: 'menu' })).type).toBe('reply');
  second.close();
});

const changed: [string, Launch][] = [
  ['a new runtime binary', { identity: 'other' }],
  ['new worker code', { code: 'worker-2.js' }],
  ['a changed manifest', { manifest: { jitThreshold: 5 } }],
  ['other firmware bytes', { dat: [2] }],
  ['a requested restart', { config: { restart: true } }],
  ['held buttons', { config: { bootInputs: [{ id: 'menu' }] } }],
  ['chosen switch positions', { config: { initialPositions: { focus: 'M' } } }],
  ['a replay', { config: { execution: { mode: 'live' } } }],
  ['SD card files', { files: [{ path: '/a', bytes: new Uint8Array([1]) }] }],
  ['a scene', { scene: { width: 1, height: 1, rgb: new Uint8Array(3) } }],
  ['modifications', { config: { camera: { id: 'camera', revision: 1, modEnabled: true } } }],
  ['a session without a saved camera', { config: { camera: undefined } }],
  ['a device or launch that may not use one', { savedBoot: false }],
];
test.each(changed)('%s boots normally', async (_name, options) => {
  (await launch()).close();
  const second = await launch(options);
  expect([second.booted, second.restored]).toEqual([true, false]);
  second.close();
});

test('new module text, changed or missing camera storage and closed files boot normally', async () => {
  for (const change of [
    () => (moduleText = 'other'),
    () => (state.saved = { ...state.saved!, durable: new Uint8Array([1, 3]).buffer }),
    () => (state.saved = undefined),
    () => (disk.closed = true),
  ]) {
    (await launch()).close();
    change();
    const second = await launch();
    expect([second.booted, second.restored, second.modules.length]).toEqual([true, false, 1]);
    second.close();
  }
});

test('a start that takes the host clock keeps no boot', async () => {
  (await launch({ manifest: { construction: 'session' } })).close();
  expect(kept()).toBe(0);
});

test('a browser with little storage left keeps no boot', async () => {
  disk.quota = MIN_FREE_BYTES - 1;
  (await launch()).close();
  expect(kept()).toBe(0);
});

const trap = () => {
  throw new WebAssembly.RuntimeError('unreachable');
};
test('a restore that fails boots a fresh module, and is not tried again', async () => {
  (await launch()).close();
  const second = await launch({ module: ({ module }) => (module.Camera.fromSnapshot = trap) });
  expect([second.booted, second.modules.length, kept()]).toEqual([true, 2, 0]);
  expect([...new Uint8Array(state.saved!.durable)]).toEqual([1, 2]);
  second.close();
  const third = await launch();
  expect([third.booted, third.restored, third.modules.length]).toEqual([true, false, 1]);
  third.close();
});

test('a capture that fails boots a fresh module, and is not tried again', async () => {
  const module: Launch['module'] = ({ module }) => (module.Camera.prototype.exportSnapshot = trap);
  const first = await launch({ module });
  expect([first.booted, first.modules.length, kept()]).toEqual([true, 2, 0]);
  first.close();
  const second = await launch({ module });
  expect([second.booted, second.modules.length]).toEqual([true, 1]);
  second.close();
});

test('a restored camera that stops is not restored again', async () => {
  (await launch()).close();
  const second = await launch();
  second.modules[0]!.fail();
  await vi.waitFor(() => {
    expect(second.events.some((event) => event.type === 'error' && event.fault)).toBe(true);
    expect(kept()).toBe(0);
  });
  const third = await launch();
  expect([third.booted, third.restored]).toEqual([true, false]);
  third.close();
});
