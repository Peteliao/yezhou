import { PaddleOCR, type OcrResult } from "@paddleocr/paddleocr-js";
import type { PSM } from "tesseract.js";
import type { ConversionSettings } from "../types";
import { abortable, meaningfulLength, throwIfAborted, type PdfLine } from "./pdf";
import {
  classifyTextOrientation,
  minimumAreaRectangle,
  mergeNativeAndOcrLines as mergeNativeAndOcrLinesAlgorithm,
  orderLinesGeometrically,
  textSimilarity,
} from "./algorithms";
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

export interface OcrRunMetrics {
  totalMs: number;
  detMs?: number;
  recMs?: number;
  detectedBoxes?: number;
  recognizedCount?: number;
  averageConfidence?: number;
  backend?: string;
}

export interface PageOcrEngine {
  label: string;
  lastMetrics?: OcrRunMetrics;
  recognize: (canvas: HTMLCanvasElement, pageWidth: number, pageHeight: number, signal?: AbortSignal, pageNumber?: number) => Promise<PdfLine[]>;
  dispose: () => Promise<void>;
  forceDispose?: () => void | Promise<void>;
}

type PaddleOcrInstance = Awaited<ReturnType<typeof PaddleOCR.create>>;

const WARM_OCR_TTL_MS = 5 * 60_000;
let warmedOcrEngine: { key: string; engine: PageOcrEngine; expiresAt: number } | null = null;

function ocrEngineKey(settings: ConversionSettings): string {
  return `${settings.ocrModel}\u0000${settings.ocrLanguage}`;
}

export async function disposeWarmedOcrEngine(): Promise<void> {
  const warmed = warmedOcrEngine;
  warmedOcrEngine = null;
  if (warmed) await disposeOcrEngine(warmed.engine);
}

export async function prewarmPaddleOcrEngine(
  settings: ConversionSettings,
  onProgress: (progress: OcrModelProgress) => void,
  signal?: AbortSignal,
): Promise<void> {
  await disposeWarmedOcrEngine();
  const engine = await createPaddleOcrEngine(settings, onProgress, signal);
  warmedOcrEngine = { key: ocrEngineKey(settings), engine, expiresAt: Date.now() + WARM_OCR_TTL_MS };
}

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
        textDetLimitSideLen: 2600,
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
        textDetLimitSideLen: 2600,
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

function ocrResultToLines(result: OcrResult, pageWidth: number, pageHeight: number, pageNumber?: number): PdfLine[] {
  const scaleX = pageWidth / Math.max(1, result.image.width);
  const scaleY = pageHeight / Math.max(1, result.image.height);
  const lines: PdfLine[] = result.items.flatMap((item) => {
    const text = item.text.trim();
    if (!text || meaningfulLength(text) === 0 || item.poly.length < 4) return [];
    const rectangle = minimumAreaRectangle(item.poly);
    const left = rectangle.box.x * scaleX;
    const top = rectangle.box.y * scaleY;
    const width = rectangle.box.width * scaleX;
    const height = rectangle.box.height * scaleY;
    if (width <= 0 || height <= 0) return [];
    const orientation = classifyTextOrientation(rectangle.angle, text);
    const vertical = orientation === 90 || orientation === 270;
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
      confidence: Math.max(0, Math.min(1, item.score)),
      writingMode: vertical ? "vertical" as const : "horizontal" as const,
      angle: orientation,
      box: {
        x: Math.min(1, Math.max(0, left / pageWidth)),
        y: Math.min(1, Math.max(0, top / pageHeight)),
        width: Math.min(1, width / pageWidth),
        height: Math.min(1, height / pageHeight),
      },
      pageNumber,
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
  return orderLinesGeometrically(lines.map((line) => {
    const verticalColumn = columnByLine.get(line);
    return verticalColumn === undefined ? line : { ...line, verticalColumn };
  }), pageWidth, pageHeight);
}

export function estimateOcrCer(native: PdfLine[], ocr: PdfLine[]): number {
  if (!native.length || !ocr.length) return 0;
  let total = 0;
  let count = 0;
  for (const nativeLine of native) {
    const nativeBox = nativeLine.box;
    const match = ocr.find((line) => {
      if (!nativeBox || !line.box) return false;
      const overlapX = Math.max(0, Math.min(nativeBox.x + nativeBox.width, line.box.x + line.box.width) - Math.max(nativeBox.x, line.box.x));
      const overlapY = Math.max(0, Math.min(nativeBox.y + nativeBox.height, line.box.y + line.box.height) - Math.max(nativeBox.y, line.box.y));
      return overlapX * overlapY > 0;
    });
    if (!match) continue;
    total += 1 - textSimilarity(nativeLine.text, match.text);
    count += 1;
  }
  return count ? Math.min(1, total / count) : 0;
}

export async function deskewCanvas(canvas: HTMLCanvasElement): Promise<HTMLCanvasElement> {
  const sample = document.createElement("canvas");
  sample.width = 256;
  sample.height = Math.max(1, Math.round(256 * canvas.height / Math.max(1, canvas.width)));
  const context = sample.getContext("2d", { willReadFrequently: true });
  if (!context || sample.width < 32 || sample.height < 32) return canvas;
  context.fillStyle = "#fff";
  context.fillRect(0, 0, sample.width, sample.height);
  context.drawImage(canvas, 0, 0, sample.width, sample.height);
  const pixels = context.getImageData(0, 0, sample.width, sample.height).data;
  let bestAngle = 0;
  let bestScore = 0;
  for (let angle = -5; angle <= 5; angle += 0.5) {
    const radians = angle * Math.PI / 180;
    const projection = new Float32Array(sample.height);
    for (let y = 1; y < sample.height - 1; y += 1) {
      for (let x = 1; x < sample.width - 1; x += 1) {
        const offset = (y * sample.width + x) * 4;
        const darkness = 255 - (pixels[offset] + pixels[offset + 1] + pixels[offset + 2]) / 3;
        if (darkness < 45) continue;
        const projected = Math.round(y * Math.cos(radians) - x * Math.sin(radians));
        if (projected >= 0 && projected < projection.length) projection[projected] += darkness;
      }
    }
    const score = projection.reduce((sum, value) => sum + value * value, 0);
    if (score > bestScore) {
      bestScore = score;
      bestAngle = angle;
    }
  }
  if (Math.abs(bestAngle) < 0.5) return canvas;
  const corrected = document.createElement("canvas");
  corrected.width = canvas.width;
  corrected.height = canvas.height;
  const output = corrected.getContext("2d");
  if (!output) return canvas;
  output.fillStyle = "#fff";
  output.fillRect(0, 0, corrected.width, corrected.height);
  output.translate(corrected.width / 2, corrected.height / 2);
  output.rotate(-bestAngle * Math.PI / 180);
  output.drawImage(canvas, -canvas.width / 2, -canvas.height / 2);
  return corrected;
}

export async function createPaddleOcrEngine(
  settings: ConversionSettings,
  onProgress: (progress: OcrModelProgress) => void,
  signal?: AbortSignal,
): Promise<PageOcrEngine> {
  const key = ocrEngineKey(settings);
  if (warmedOcrEngine?.key === key && warmedOcrEngine.expiresAt > Date.now()) {
    const engine = warmedOcrEngine.engine;
    warmedOcrEngine = null;
    return engine;
  }
  await disposeWarmedOcrEngine();
  const ocr = await createPaddleOcr(settings, onProgress, signal);
  const engine: PageOcrEngine = {
    label: "飞桨 PaddleOCR",
    recognize: async (canvas, pageWidth, pageHeight, pageSignal, pageNumber) => {
      const [result] = await abortable(ocr.predict(canvas), pageSignal);
      if (!result) return [];
      const lines = ocrResultToLines(result, pageWidth, pageHeight, pageNumber);
      engine.lastMetrics = {
        ...result.metrics,
        backend: result.runtime.recProvider,
        averageConfidence: lines.length
          ? lines.reduce((total, line) => total + (line.confidence ?? 0), 0) / lines.length
          : 0,
      };
      return lines;
    },
    dispose: async () => {
      await ocr.dispose();
    },
    forceDispose: () => {
      const transport = (ocr as unknown as { transportClient?: { dispose(): void } }).transportClient;
      transport?.dispose();
    },
  };
  return engine;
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
  const engine: PageOcrEngine = {
    label: "Tesseract 兼容 OCR",
    recognize: async (canvas, pageWidth, pageHeight, pageSignal, pageNumber) => {
      const startedAt = performance.now();
      await abortable(worker.setParameters({
        user_defined_dpi: String(Math.max(72, Math.round(canvas.width / Math.max(1, pageWidth) * 72))),
      }), pageSignal);
      const result = await abortable(worker.recognize(canvas), pageSignal);
      const scaleX = pageWidth / Math.max(1, canvas.width);
      const scaleY = pageHeight / Math.max(1, canvas.height);
      const lines: PdfLine[] = (result.data.blocks ?? []).flatMap((block) => block.paragraphs.flatMap((paragraph) => {
        const text = paragraph.text.trim();
        const box = paragraph.bbox;
        if (!text || box.x1 <= box.x0 || box.y1 <= box.y0) return [];
        const left = box.x0 * scaleX;
        const top = box.y0 * scaleY;
        const width = (box.x1 - box.x0) * scaleX;
        const height = (box.y1 - box.y0) * scaleY;
        return [{
          text,
          x: left,
          y: pageHeight - top - height,
          width,
          fontSize: Math.max(6, height * 0.82),
          fontFamily: "serif",
          bold: false,
          gapAfter: 0,
          source: "fallback" as const,
          confidence: Math.max(0, Math.min(1, paragraph.confidence / 100)),
          box: {
            x: Math.min(1, Math.max(0, left / pageWidth)),
            y: Math.min(1, Math.max(0, top / pageHeight)),
            width: Math.min(1, width / pageWidth),
            height: Math.min(1, height / pageHeight),
          },
          pageNumber,
        }];
      }));
      if (lines.length) {
        engine.lastMetrics = {
          totalMs: performance.now() - startedAt,
          recognizedCount: lines.length,
          averageConfidence: lines.reduce((total, line) => total + (line.confidence ?? 0), 0) / lines.length,
          backend: "wasm",
        };
        return orderLinesGeometrically(lines, pageWidth, pageHeight);
      }
      engine.lastMetrics = {
        totalMs: performance.now() - startedAt,
        recognizedCount: 0,
        averageConfidence: 0,
        backend: "wasm",
      };
      return [];
    },
    dispose: async () => {
      await worker.terminate();
    },
    forceDispose: async () => {
      await worker.terminate();
    },
  };
  return engine;
}

export function mergeNativeAndOcrLines(
  native: PdfLine[],
  ocr: PdfLine[],
  pageWidth = 1,
  pageHeight = 1,
): PdfLine[] {
  return mergeNativeAndOcrLinesAlgorithm(native, ocr, pageWidth, pageHeight) as PdfLine[];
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
