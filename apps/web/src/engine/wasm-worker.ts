import { WasmWorkerRuntime } from './wasm-worker-runtime';
import type { WasmWorkerRequest } from '@fujimod/emulator-ui/engine/wasm-worker-protocol';
const scope = self as unknown as DedicatedWorkerGlobalScope;
const runtime = new WasmWorkerRuntime(
  (event, transfer = []) => scope.postMessage(event, transfer),
  undefined,
  undefined,
  // A production worker's address carries the hash of its code; a development one does not.
  import.meta.env.DEV ? undefined : scope.location.href,
);
scope.onmessage = (event: MessageEvent<WasmWorkerRequest>) => runtime.receive(event.data);
