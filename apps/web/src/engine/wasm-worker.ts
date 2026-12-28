import { WasmWorkerRuntime, type SavedBoots } from './wasm-worker-runtime';
import { SavedBootStore } from './saved-boot';
import type { SavedBootWrite } from './saved-boot-writer';
import type { WasmWorkerRequest } from '@fujimod/emulator-ui/engine/wasm-worker-protocol';
const scope = self as unknown as DedicatedWorkerGlobalScope;
const boots: SavedBoots = {
  store: new SavedBootStore(),
  // A production worker's address carries the hash of its code.
  code: scope.location.href,
  write(point, snapshot) {
    const writer = new Worker(new URL('./saved-boot-writer.ts', import.meta.url), {
      type: 'module',
    });
    const finish = (error?: string) => {
      if (error) console.warn('This boot is not kept:', error);
      writer.terminate();
    };
    writer.onmessage = ({ data }: MessageEvent<string | undefined>) => finish(data);
    writer.onerror = (event) => finish(event.message || 'The saved boot writer failed.');
    const message = { point, snapshot: snapshot as Uint8Array<ArrayBuffer> };
    writer.postMessage(message satisfies SavedBootWrite, [message.snapshot.buffer]);
  },
};
const runtime = new WasmWorkerRuntime(
  (event, transfer = []) => scope.postMessage(event, transfer),
  undefined,
  undefined,
  // The development server's worker address says nothing about its code.
  import.meta.env.DEV ? undefined : boots,
);
scope.onmessage = (event: MessageEvent<WasmWorkerRequest>) => runtime.receive(event.data);
