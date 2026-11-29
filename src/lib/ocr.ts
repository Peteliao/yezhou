import { PaddleOCR, type OcrResult } from "@paddleocr/paddleocr-js";
import type { PSM } from "tesseract.js";
import type { ConversionSettings } from "../types";
import { abortable, meaningfulLength, throwIfAborted, type PdfLine } from "./pdf";
import {
  PADDLE_MODEL_CACHE,
  getOcrModelPackage,
  modelAssetUrl,
  verifyModelBlob,
  type ModelFileInfo,
} from "./models";

export interface OcrModelProgress {
  loadedBytes: number;
  totalBytes: number;
  cached: boolean;
}

export interface PageOcrEngine {
  label: string;
  recognize: (canvas: HTMLCanvasElement, pageWidth: number, pageHeight: number, signal?: AbortSignal) => Promise<PdfLine[]>;
  dispose: () => Promise<void>;
  forceDispose?: () => void | Promise<void>;
}

type PaddleOcrInstance = Awaited<ReturnType<typeof PaddleOCR.create>>;

function createCachedModelFetch(
  onProgress: (progress: OcrModelProgress) => void,
  expectedFiles: ModelFileInfo[],
  signal?: AbortSignal,
): typeof fetch {
  const downloads = new Map<string, { loaded: number; total: number }>();
  const expectedByUrl = new Map(expectedFiles.map((file) => [modelAssetUrl(file.file), file]));
  let cache: Cache | null = null;
  let cacheReady: Promise<Cache | null>;

  if (typeof caches !== "undefined") {
    cacheReady = caches.open(PADDLE_MODEL_CACHE).catch(() => null);
  } else {
    cacheReady = Promise.resolve(null);
  }

  const report = (cached: boolean) => {
    let loadedBytes = 0;
    let totalBytes = 0;
    for (const download of downloads.values()) {
      loadedBytes += download.loaded;
      totalBytes += download.total;
    }
    onProgress({ loadedBytes, totalBytes, cached });
  };

  const modelFetch: typeof fetch = async (input, init) => {
    throwIfAborted(signal);
    const url = typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
    cache = await cacheReady;
    if (cache) {
      const cachedResponse = await cache.match(url);
      if (cachedResponse) {
        const blob = await cachedResponse.blob();
        const expected = expectedByUrl.get(url);
        try {
          if (expected) await verifyModelBlob(blob, expected);
          downloads.set(url, { loaded: blob.size, total: blob.size });
          report(true);
          return new Response(blob, { status: cachedResponse.status, headers: cachedResponse.headers });
        } catch {
          await cache.delete(url);
        }
      }
    }

    const response = await fetch(input, { ...init, signal });
    if (!response.ok) throw new Error(`OCR 模型下载失败（HTTP ${response.status}）`);
    const totalBytes = Number(response.headers.get("content-length")) || 0;
    const download = { loaded: 0, total: totalBytes };
    downloads.set(url, download);
    report(false);

    let body: Blob;
    if (!response.body) {
      body = await response.blob();
      download.loaded = body.size;
      download.total = body.size;
      report(false);
    } else {
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      while (true) {
        throwIfAborted(signal);
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        chunks.push(value);
        download.loaded += value.byteLength;
        report(false);
      }
      body = new Blob(chunks as BlobPart[], { type: response.headers.get("content-type") ?? "application/octet-stream" });
    }

    const expected = expectedByUrl.get(url);
    if (expected) await verifyModelBlob(body, expected);
    const result = new Response(body, { status: response.status, headers: response.headers });
    if (cache) {
      try {
        await cache.put(url, result.clone());
      } catch {
        // Storage quotas vary; the current conversion can continue without persistence.
      }
    }
    return result;
  };

  return modelFetch;
}

export async function createPaddleOcr(
  settings: ConversionSettings,
  onProgress: (progress: OcrModelProgress) => void,
  signal?: AbortSignal,
): Promise<PaddleOcrInstance> {
  onProgress({ loadedBytes: 0, totalBytes: 0, cached: false });
  const model = await getOcrModelPackage(settings.ocrModel);
  const modelFetch = createCachedModelFetch(onProgress, [model.det, model.rec], signal);
  const detAsset = { url: modelAssetUrl(model.det.file) };
  const recAsset = { url: modelAssetUrl(model.rec.file) };
  const ortOptions = {
    backend: "auto",
    wasmPaths: new URL("ort/", document.baseURI).href,
    numThreads: Math.min(4, Math.max(1, navigator.hardwareConcurrency || 2)),
    simd: true,
    proxy: false,
  };
  const options = settings.ocrModel === "tiny"
    ? {
        textDetectionModelName: "PP-OCRv6_tiny_det",
        textRecognitionModelName: "PP-OCRv6_tiny_rec",
        textDetectionModelAsset: detAsset,
        textRecognitionModelAsset: recAsset,
        ortOptions,
        fetch: modelFetch,
        textDetectionBatchSize: 1,
        textRecognitionBatchSize: 6,
        textDetLimitSideLen: 1600,
        textDetLimitType: "max" as const,
      }
    : {
        lang: settings.ocrLanguage,
        ocrVersion: "PP-OCRv5",
        textDetectionModelName: "PP-OCRv5_mobile_det",
        textRecognitionModelName: "PP-OCRv5_mobile_rec",
        textDetectionModelAsset: detAsset,
        textRecognitionModelAsset: recAsset,
        ortOptions,
        fetch: modelFetch,
        textDetectionBatchSize: 1,
        textRecognitionBatchSize: 6,
        textDetLimitSideLen: 1600,
        textDetLimitType: "max" as const,
      };
  let ocr: PaddleOcrInstance | null = null;
  try {
    ocr = await abortable(PaddleOCR.create(options), signal);
    throwIfAborted(signal);
    return ocr;
  } catch (error) {
    if (ocr) await ocr.dispose().catch(() => undefined);
    throw error;
  }
}

function ocrResultToLines(result: OcrResult, pageWidth: number, pageHeight: number): PdfLine[] {
  const scaleX = pageWidth / Math.max(1, result.image.width);
  const scaleY = pageHeight / Math.max(1, result.image.height);
  const lines: PdfLine[] = result.items.flatMap((item) => {
    const text = item.text.trim();
    if (!text || meaningfulLength(text) === 0 || item.poly.length < 4) return [];
    const xs = item.poly.map((point) => point[0]);
    const ys = item.poly.map((point) => point[1]);
    const left = Math.min(...xs) * scaleX;
    const top = Math.min(...ys) * scaleY;
    const width = (Math.max(...xs) - Math.min(...xs)) * scaleX;
    const height = (Math.max(...ys) - Math.min(...ys)) * scaleY;
    if (width <= 0 || height <= 0) return [];
    const vertical = height > width * 1.2
      && /[\u3400-\u9fff\u3040-\u30ff]/.test(text);
    const fontSize = Math.max(6, (vertical ? width : height) * 0.82);
    return [{
      text,
      x: left,
      y: pageHeight - top - height,
      width,
      fontSize,
      fontFamily: "sans-serif",
      bold: false,
      gapAfter: 0,
      source: "ocr" as const,
      writingMode: vertical ? "vertical" as const : "horizontal" as const,
      box: {
        x: Math.min(1, Math.max(0, left / pageWidth)),
        y: Math.min(1, Math.max(0, top / pageHeight)),
        width: Math.min(1, width / pageWidth),
        height: Math.min(1, height / pageHeight),
      },
    }];
  });
  const columns: PdfLine[][] = [];
  const columnByLine = new Map<PdfLine, number>();
  for (const line of lines.filter((entry) => entry.writingMode === "vertical").sort((a, b) => b.x - a.x || b.y - a.y)) {
    let columnIndex = columns.findIndex((entries) =>
      Math.abs(entries[0].x - line.x) <= Math.max(2, line.fontSize * 0.6),
    );
    if (columnIndex < 0) {
      columnIndex = columns.length;
      columns.push([]);
    }
    columns[columnIndex].push(line);
    columnByLine.set(line, columnIndex);
  }
  return lines
    .map((line) => {
      const verticalColumn = columnByLine.get(line);
      return verticalColumn === undefined ? line : { ...line, verticalColumn };
    })
    .sort((a, b) => {
      if (a.verticalColumn !== undefined && b.verticalColumn !== undefined) {
        return a.verticalColumn - b.verticalColumn || b.y - a.y || a.x - b.x;
      }
      return (a.box?.y ?? 0) - (b.box?.y ?? 0) || a.x - b.x;
    });
}

export async function createPaddleOcrEngine(
  settings: ConversionSettings,
  onProgress: (progress: OcrModelProgress) => void,
  signal?: AbortSignal,
): Promise<PageOcrEngine> {
  const ocr = await createPaddleOcr(settings, onProgress, signal);
  return {
    label: "飞桨 PaddleOCR",
    recognize: async (canvas, pageWidth, pageHeight, pageSignal) => {
      const [result] = await abortable(ocr.predict(canvas), pageSignal);
      if (!result) return [];
      return ocrResultToLines(result, pageWidth, pageHeight);
    },
    dispose: async () => {
      await ocr.dispose();
    },
    forceDispose: () => {
      const transport = (ocr as unknown as { transportClient?: { dispose(): void } }).transportClient;
      transport?.dispose();
    },
  };
}

export async function createTesseractOcrEngine(
  settings: ConversionSettings,
  onStatus: (message: string) => void,
  signal?: AbortSignal,
): Promise<PageOcrEngine> {
  const { createWorker } = await import("tesseract.js");
  const language = settings.ocrLanguage === "en" ? "eng" : settings.ocrLanguage === "japan" ? "jpn" : "chi_sim+eng";
  const tesseractBase = new URL("models/tesseract/", document.baseURI);
  const worker = await abortable(createWorker(language, 1, {
    workerPath: new URL("worker.min.js", tesseractBase).href,
    corePath: new URL("core/", tesseractBase).href,
    langPath: new URL("lang/", tesseractBase).href,
    logger: (message) => {
      if (message.status !== "recognizing text") {
        onStatus(`正在加载兼容 OCR · ${Math.round(message.progress * 100)}%`);
      }
    },
  }), signal);
  try {
    await worker.setParameters({
      tessedit_pageseg_mode: "3" as PSM,
      preserve_interword_spaces: "1",
      user_defined_dpi: String(settings.dpi),
    });
  } catch (error) {
    await worker.terminate().catch(() => undefined);
    throw error;
  }
  return {
    label: "Tesseract 兼容 OCR",
    recognize: async (canvas, pageWidth, pageHeight, pageSignal) => {
      const result = await abortable(worker.recognize(canvas), pageSignal);
      const values = result.data.text.split(/\n+/).map((line) => line.trim()).filter(Boolean);
      const fontSize = Math.max(8, Math.min(14, pageHeight / 60));
      const lineHeight = Math.max(fontSize * 1.25, (pageHeight - fontSize * 2) / Math.max(1, values.length));
      return values.map((text, index): PdfLine => ({
        text,
        x: pageWidth * 0.05,
        y: pageHeight - fontSize - index * lineHeight,
        width: pageWidth * 0.9,
        fontSize,
        fontFamily: "serif",
        bold: false,
        gapAfter: 0,
        source: "fallback",
      }));
    },
    dispose: async () => {
      await worker.terminate();
    },
    forceDispose: async () => {
      await worker.terminate();
    },
  };
}

export function mergeNativeAndOcrLines(native: PdfLine[], ocr: PdfLine[]): PdfLine[] {
  if (meaningfulLength(native.map((line) => line.text).join("\n")) < 24 || !native.length) return ocr;
  const merged = [...native];
  for (const ocrLine of ocr) {
    const ocrBox = ocrLine.box;
    if (!ocrBox) continue;
    const overlaps = native.some((nativeLine) => {
      const nativeBox = nativeLine.box;
      if (!nativeBox) return false;
      const width = Math.max(0, Math.min(ocrBox.x + ocrBox.width, nativeBox.x + nativeBox.width) - Math.max(ocrBox.x, nativeBox.x));
      const height = Math.max(0, Math.min(ocrBox.y + ocrBox.height, nativeBox.y + nativeBox.height) - Math.max(ocrBox.y, nativeBox.y));
      const overlap = width * height;
      const ocrArea = Math.max(0.000001, ocrBox.width * ocrBox.height);
      const nativeArea = Math.max(0.000001, nativeBox.width * nativeBox.height);
      return overlap / Math.min(ocrArea, nativeArea) >= 0.2;
    });
    if (!overlaps) merged.push(ocrLine);
  }
  return merged.sort((a, b) => (b.box?.y ?? 0) - (a.box?.y ?? 0) || a.x - b.x);
}

export async function disposeOcrEngine(engine: PageOcrEngine | null): Promise<void> {
  if (!engine) return;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      engine.dispose().catch(() => undefined),
      new Promise<void>((resolve) => {
        timeout = setTimeout(resolve, 1500);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
    await Promise.resolve(engine.forceDispose?.()).catch(() => undefined);
  }
}
