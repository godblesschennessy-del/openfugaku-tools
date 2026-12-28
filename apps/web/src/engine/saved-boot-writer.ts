/** Compress and store one saved boot away from the running camera. */
import { SavedBootStore, type SavedBootPoint } from './saved-boot';

export interface SavedBootWrite {
  point: SavedBootPoint;
  snapshot: Uint8Array<ArrayBuffer>;
}
const scope = self as unknown as DedicatedWorkerGlobalScope;
scope.onmessage = async ({ data }: MessageEvent<SavedBootWrite>) => {
  try {
    await new SavedBootStore().keep(data.point, data.snapshot);
    scope.postMessage(undefined);
  } catch (error) {
    scope.postMessage(String(error));
  }
};
