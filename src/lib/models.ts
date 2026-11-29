import type { ModelManifest } from "web-sdk-pp-doclayoutv3";

export type OcrModelVariant = "tiny" | "mobile";

export const PADDLE_MODEL_CACHE = "yezhou-paddleocr-models-v2";
const LAYOUT_MODEL_CACHE = "yezhou-layout-models-v1";
const MODEL_BASE_URL = new URL("models/", typeof document === "undefined" ? "http://localhost/" : document.baseURI);

export interface ModelFileInfo {
  file: string;
  bytes: number;
  sha256: string;
  source?: string;
  license: string;
}

export interface OcrModelPackage {
  label: string;
  det: ModelFileInfo;
  rec: ModelFileInfo;
}

export interface LayoutModelPackage {
  label: string;
  sdkManifest: string;
  bytes: number;
  sha256: string;
  chunks: ModelFileInfo[];
  source: {
    name: string;
    url: string;
    license: string;
    files: Record<string, string>;
  };
}

export interface ModelAssetManifest {
  schemaVersion: 1;
  ocr: Record<OcrModelVariant, OcrModelPackage>;
  layout: { fp16: LayoutModelPackage };
  tesseract: {
    worker: ModelFileInfo;
    core: ModelFileInfo[];
    languages: Record<string, ModelFileInfo>;
  };
}

export interface ModelCacheInfo {
  supported: boolean;
  entries: number;
  totalEntries: number;
  bytes: number;
  totalBytes: number;
  complete: boolean;
}

export interface LayoutModelProgress {
  loadedBytes: number;
  totalBytes: number;
  chunkIndex: number;
  chunkCount: number;
  cached: boolean;
}

export interface LayoutModelData {
  data: ArrayBuffer;
  manifest: ModelManifest;
}

let manifestRequest: Promise<ModelAssetManifest> | null = null;

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new DOMException("模型下载已取消", "AbortError");
}

export function modelAssetUrl(file: string): string {
  return new URL(file, MODEL_BASE_URL).href;
}

export async function getModelAssetManifest(): Promise<ModelAssetManifest> {
  if (!manifestRequest) {
    manifestRequest = fetch(modelAssetUrl("manifest.json"))
      .then(async (response) => {
        if (!response.ok) throw new Error(`模型清单读取失败（HTTP ${response.status}）`);
        return response.json() as Promise<ModelAssetManifest>;
      })
      .catch((error) => {
        manifestRequest = null;
        throw error;
      });
  }
  return manifestRequest;
}

export async function getOcrModelPackage(variant: OcrModelVariant): Promise<OcrModelPackage> {
  const manifest = await getModelAssetManifest();
  return manifest.ocr[variant];
}

async function readCacheInfo(cacheName: string, files: ModelFileInfo[]): Promise<ModelCacheInfo> {
  const totalBytes = files.reduce((total, file) => total + file.bytes, 0);
  if (typeof caches === "undefined") {
    return { supported: false, entries: 0, totalEntries: files.length, bytes: 0, totalBytes, complete: false };
  }
  const cache = await caches.open(cacheName).catch(() => null);
  if (!cache) {
    return { supported: false, entries: 0, totalEntries: files.length, bytes: 0, totalBytes, complete: false };
  }
  let entries = 0;
  let bytes = 0;
  for (const file of files) {
    const response = await cache.match(modelAssetUrl(file.file));
    if (!response) continue;
    entries += 1;
    bytes += (await response.blob()).size;
  }
  return { supported: true, entries, totalEntries: files.length, bytes, totalBytes, complete: entries === files.length && bytes === totalBytes };
}

export function getPaddleModelCacheInfo(variant: OcrModelVariant): Promise<ModelCacheInfo> {
  return getOcrModelPackage(variant).then((model) => readCacheInfo(PADDLE_MODEL_CACHE, [model.det, model.rec]));
}

export async function clearPaddleModelCache(variant?: OcrModelVariant): Promise<void> {
  if (typeof caches === "undefined") return;
  if (!variant) {
    await caches.delete(PADDLE_MODEL_CACHE);
    return;
  }
  const model = await getOcrModelPackage(variant);
  const cache = await caches.open(PADDLE_MODEL_CACHE);
  await Promise.all([model.det, model.rec].map((file) => cache.delete(modelAssetUrl(file.file))));
}

export function getLayoutModelCacheInfo(): Promise<ModelCacheInfo> {
  return getModelAssetManifest().then((manifest) => readCacheInfo(LAYOUT_MODEL_CACHE, manifest.layout.fp16.chunks));
}

export async function clearLayoutModelCache(): Promise<void> {
  if (typeof caches === "undefined") return;
  const manifest = await getModelAssetManifest();
  const cache = await caches.open(LAYOUT_MODEL_CACHE);
  await Promise.all(manifest.layout.fp16.chunks.map((file) => cache.delete(modelAssetUrl(file.file))));
}

async function sha256HexBytes(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function verifyModelBytes(
  bytes: Uint8Array<ArrayBuffer>,
  expected: Pick<ModelFileInfo, "file" | "bytes" | "sha256">,
): Promise<void> {
  if (bytes.byteLength !== expected.bytes) {
    throw new Error(`模型文件大小不符：${expected.file}`);
  }
  const actual = await sha256HexBytes(bytes);
  if (actual !== expected.sha256) {
    throw new Error(`模型文件校验失败：${expected.file}`);
  }
}

export async function verifyModelBlob(blob: Blob, expected: ModelFileInfo): Promise<void> {
  if (blob.size !== expected.bytes) {
    throw new Error(`模型文件大小不符：${expected.file}`);
  }
  await verifyModelBytes(new Uint8Array(await blob.arrayBuffer()), expected);
}

async function downloadModelBytes(
  url: string,
  signal: AbortSignal | undefined,
  onBytes: (loadedBytes: number) => void,
): Promise<Uint8Array<ArrayBuffer>> {
  throwIfAborted(signal);
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`模型下载失败（HTTP ${response.status}）`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  throwIfAborted(signal);
  onBytes(bytes.byteLength);
  return bytes;
}

export async function loadLayoutModel(
  onProgress: (progress: LayoutModelProgress) => void,
  signal?: AbortSignal,
): Promise<LayoutModelData> {
  const assetManifest = await getModelAssetManifest();
  const model = assetManifest.layout.fp16;
  const manifestResponse = await fetch(modelAssetUrl(model.sdkManifest), { signal });
  if (!manifestResponse.ok) throw new Error(`版面模型清单读取失败（HTTP ${manifestResponse.status}）`);
  const manifest = await manifestResponse.json() as ModelManifest;
  const cache = typeof caches !== "undefined" ? await caches.open(LAYOUT_MODEL_CACHE).catch(() => null) : null;
  const modelBytes = new Uint8Array(model.bytes);
  let writeOffset = 0;
  let loadedBytes = 0;

  for (const [index, file] of model.chunks.entries()) {
    throwIfAborted(signal);
    const url = modelAssetUrl(file.file);
    const cachedResponse = cache ? await cache.match(url) : null;
    let bytes = cachedResponse ? new Uint8Array(await cachedResponse.arrayBuffer()) : null;
    let cached = bytes !== null;
    throwIfAborted(signal);
    if (bytes) {
      try {
        await verifyModelBytes(bytes, file);
      } catch {
        await cache?.delete(url);
        bytes = null;
        cached = false;
      }
    }
    if (!bytes) {
      const chunkStart = loadedBytes;
      const downloadedBytes = await downloadModelBytes(url, signal, (chunkLoaded) => {
        onProgress({
          loadedBytes: chunkStart + chunkLoaded,
          totalBytes: model.bytes,
          chunkIndex: index + 1,
          chunkCount: model.chunks.length,
          cached: false,
        });
      });
      await verifyModelBytes(downloadedBytes, file);
      throwIfAborted(signal);
      if (cache) await cache.put(url, new Response(downloadedBytes)).catch(() => undefined);
      bytes = downloadedBytes;
    }
    throwIfAborted(signal);
    modelBytes.set(bytes, writeOffset);
    writeOffset += bytes.byteLength;
    loadedBytes += file.bytes;
    onProgress({
      loadedBytes,
      totalBytes: model.bytes,
      chunkIndex: index + 1,
      chunkCount: model.chunks.length,
      cached,
    });
  }

  throwIfAborted(signal);
  if (writeOffset !== model.bytes) {
    throw new Error(`版面模型总大小不符：${model.sdkManifest}`);
  }
  return { data: modelBytes.buffer, manifest };
}
