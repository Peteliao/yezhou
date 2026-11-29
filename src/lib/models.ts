export const PADDLE_MODEL_CACHE = "yezhou-paddleocr-models-v1";

export interface ModelCacheInfo {
  supported: boolean;
  entries: number;
  bytes: number;
}

export async function getPaddleModelCacheInfo(): Promise<ModelCacheInfo> {
  if (typeof caches === "undefined") return { supported: false, entries: 0, bytes: 0 };
  const cache = await caches.open(PADDLE_MODEL_CACHE).catch(() => null);
  if (!cache) return { supported: false, entries: 0, bytes: 0 };
  const requests = await cache.keys();
  let bytes = 0;
  for (const request of requests) {
    const response = await cache.match(request);
    if (response) bytes += (await response.blob()).size;
  }
  return { supported: true, entries: requests.length, bytes };
}

export async function clearPaddleModelCache(): Promise<void> {
  if (typeof caches !== "undefined") await caches.delete(PADDLE_MODEL_CACHE);
}

export async function getLayoutModelCacheInfo(): Promise<ModelCacheInfo> {
  const { estimateModelCache } = await import("web-sdk-pp-doclayoutv3");
  const estimate = await estimateModelCache();
  return {
    supported: true,
    entries: estimate.entryCount,
    bytes: estimate.persistentBytes || estimate.bytes,
  };
}

export async function clearLayoutModelCache(): Promise<void> {
  const { clearAllModelCache } = await import("web-sdk-pp-doclayoutv3");
  await clearAllModelCache();
}
