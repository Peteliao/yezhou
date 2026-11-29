import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";
import type { BackendPreference, DocLayoutDetector, DocLayoutProgressEvent, LayoutDetection } from "web-sdk-pp-doclayoutv3";
import { loadLayoutModel } from "./models";
import {
  abortable,
  extractPageLines,
  extractTextPages,
  renderPdfPageCanvas,
  throwIfAborted,
  type PdfLine,
  type PdfTextPage,
} from "./pdf";

export interface LayoutRegion {
  label: string;
  readingOrder: number;
  score: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LayoutPageResult {
  textPage: PdfTextPage;
  regions: LayoutRegion[];
}

export type LayoutBlock =
  | { kind: "text"; readingOrder: number; lines: PdfLine[]; title: boolean }
  | { kind: "figure"; readingOrder: number; region: LayoutRegion; caption: string };

export interface LayoutPlan {
  blocks: LayoutBlock[];
  safeToReflow: boolean;
  reason?: string;
}

export interface LayoutExtractionResult {
  pages: PdfTextPage[];
  warnings: string[];
}

interface LayoutProgress {
  stage: "processing";
  percent: number;
  currentPage: number;
  totalPages: number;
  message: string;
}

type ProgressHandler = (progress: LayoutProgress) => void;

const IGNORED_LABELS = new Set(["header", "footer", "number", "seal"]);
const TITLE_LABELS = new Set(["doc_title", "paragraph_title"]);
const TEXT_LABELS = new Set([
  "abstract",
  "algorithm",
  "aside_text",
  "content",
  "doc_title",
  "footnote",
  "paragraph_title",
  "reference",
  "reference_content",
  "text",
  "vision_footnote",
]);
const FIGURE_LABELS = new Set(["image", "chart"]);
const COMPLEX_LABELS = new Set(["table", "formula"]);
const LAYOUT_INFERENCE_TIMEOUT_MS = 60_000;

function clamp(value: number, min = 0, max = 1): number {
  return Math.min(max, Math.max(min, value));
}

export function normalizeRegions(
  detections: readonly LayoutDetection[],
  width: number,
  height: number,
): LayoutRegion[] {
  return detections.flatMap((detection) => {
    const x = clamp(detection.box.xMin / width);
    const y = clamp(1 - detection.box.yMax / height);
    const regionWidth = clamp((detection.box.xMax - detection.box.xMin) / width);
    const regionHeight = clamp((detection.box.yMax - detection.box.yMin) / height);
    if (regionWidth <= 0 || regionHeight <= 0) return [];
    return [{
      label: detection.label,
      readingOrder: detection.readingOrder,
      score: detection.score,
      x,
      y,
      width: regionWidth,
      height: regionHeight,
    }];
  });
}

function lineBounds(line: PdfLine, page: PdfTextPage) {
  if (line.box) {
    return {
      left: clamp(line.box.x),
      right: clamp(line.box.x + line.box.width),
      bottom: clamp(1 - line.box.y - line.box.height),
      top: clamp(1 - line.box.y),
    };
  }
  const width = Math.max(line.width, line.fontSize * 0.5);
  return {
    left: clamp(line.x / page.width),
    right: clamp((line.x + width) / page.width),
    bottom: clamp((line.y - line.fontSize * 0.25) / page.height),
    top: clamp((line.y + line.fontSize * 0.85) / page.height),
  };
}

function overlapRatio(line: PdfLine, region: LayoutRegion, page: PdfTextPage): number {
  const bounds = lineBounds(line, page);
  const width = Math.max(0, Math.min(bounds.right, region.x + region.width) - Math.max(bounds.left, region.x));
  const height = Math.max(0, Math.min(bounds.top, region.y + region.height) - Math.max(bounds.bottom, region.y));
  const lineArea = Math.max(0.000001, (bounds.right - bounds.left) * (bounds.top - bounds.bottom));
  return (width * height) / lineArea;
}

function regionDistance(line: PdfLine, region: LayoutRegion, page: PdfTextPage): number {
  const bounds = lineBounds(line, page);
  const centerX = (bounds.left + bounds.right) / 2;
  const centerY = (bounds.bottom + bounds.top) / 2;
  const dx = Math.max(region.x - centerX, 0, centerX - (region.x + region.width));
  const dy = Math.max(region.y - centerY, 0, centerY - (region.y + region.height));
  return Math.hypot(dx, dy);
}

function findRegion(line: PdfLine, regions: LayoutRegion[], page: PdfTextPage): { region: LayoutRegion; overlap: number; distance: number } | null {
  let best: { region: LayoutRegion; overlap: number; distance: number } | null = null;
  for (const region of regions) {
    const overlap = overlapRatio(line, region, page);
    const distance = regionDistance(line, region, page);
    if (!best || overlap > best.overlap || (overlap === best.overlap && distance < best.distance)) {
      best = { region, overlap, distance };
    }
  }
  return best;
}

function meaningfulLength(lines: PdfLine[]): number {
  return lines.reduce((total, line) => total + line.text.replace(/\s/g, "").length, 0);
}

function regionArea(region: LayoutRegion): number {
  return region.width * region.height;
}

function regionOverlapRatio(first: LayoutRegion, second: LayoutRegion): number {
  const width = Math.max(0, Math.min(first.x + first.width, second.x + second.width) - Math.max(first.x, second.x));
  const height = Math.max(0, Math.min(first.y + first.height, second.y + second.height) - Math.max(first.y, second.y));
  return (width * height) / Math.max(0.000001, regionArea(first));
}

function regionCenterDistance(first: LayoutRegion, second: LayoutRegion): number {
  return Math.hypot(
    first.x + first.width / 2 - second.x - second.width / 2,
    first.y + first.height / 2 - second.y - second.height / 2,
  );
}

function sortLinesForReading(lines: PdfLine[]): PdfLine[] {
  const verticalLines = lines.filter((line) => line.verticalColumn !== undefined);
  if (!verticalLines.length) return lines.sort((a, b) => b.y - a.y || a.x - b.x);

  const verticalTop = Math.max(...verticalLines.map((line) => line.y));
  const zone = (line: PdfLine) => line.verticalColumn !== undefined
    ? 1
    : line.y >= verticalTop - line.fontSize ? 0 : 2;
  return lines.sort((a, b) => {
    const zoneDifference = zone(a) - zone(b);
    if (zoneDifference) return zoneDifference;
    if (a.verticalColumn !== undefined && b.verticalColumn !== undefined) {
      return a.verticalColumn - b.verticalColumn || b.y - a.y || a.x - b.x;
    }
    return b.y - a.y || a.x - b.x;
  });
}

export function orderLinesByLayout(page: PdfTextPage, regions: LayoutRegion[]): PdfLine[] {
  if (!page.lines.length || !regions.length || page.lines.some((line) => line.source === "fallback")) return page.lines;
  const contentRegions = regions.filter((region) => !IGNORED_LABELS.has(region.label));
  if (!contentRegions.length) return page.lines;
  const ignoredRegions = regions.filter((region) => IGNORED_LABELS.has(region.label));

  const ignoredLines = new Set<PdfLine>();
  for (const line of page.lines) {
    const ignored = findRegion(line, ignoredRegions, page);
    if (ignored && ignored.overlap >= 0.2) ignoredLines.add(line);
  }

  const originalLength = meaningfulLength(page.lines);
  const retainedLength = meaningfulLength(page.lines.filter((line) => !ignoredLines.has(line)));
  const filterHeaders = retainedLength >= originalLength * 0.55;
  const groups = new Map<LayoutRegion, PdfLine[]>();
  let distantLength = 0;

  for (const original of page.lines) {
    if (filterHeaders && ignoredLines.has(original)) continue;
    const match = findRegion(original, contentRegions, page);
    if (!match) continue;
    if (match.overlap === 0 && match.distance > 0.22) {
      distantLength += original.text.replace(/\s/g, "").length;
      continue;
    }
    const line = { ...original };
    line.layoutTitle = TITLE_LABELS.has(match.region.label)
      && match.region.score >= 0.45
      && line.text.trim().length <= 90;
    const group = groups.get(match.region) ?? [];
    group.push(line);
    groups.set(match.region, group);
  }

  if (distantLength > originalLength * 0.2 || meaningfulLength([...groups.values()].flat()) < originalLength * 0.65) {
    return page.lines;
  }

  const orderedRegions = [...groups.keys()].sort((a, b) =>
    a.readingOrder - b.readingOrder
    || (b.y + b.height) - (a.y + a.height)
    || a.x - b.x,
  );
  const ordered = orderedRegions.flatMap((region) => sortLinesForReading(groups.get(region) ?? []));

  return ordered.map((line, index) => {
    const next = ordered[index + 1];
    return { ...line, gapAfter: next ? Math.max(0, line.y - next.y - line.fontSize) : 0 };
  });
}

export function planPageLayout(page: PdfTextPage, regions: LayoutRegion[]): LayoutPlan {
  if (!page.lines.length && !regions.some((region) => FIGURE_LABELS.has(region.label))) {
    return { blocks: [], safeToReflow: false, reason: "页面没有可重排内容" };
  }
  if (!regions.length) {
    return {
      blocks: page.lines.length ? [{ kind: "text", readingOrder: 1, lines: page.lines, title: false }] : [],
      safeToReflow: page.lines.length > 0,
    };
  }

  const complex = regions.find((region) => COMPLEX_LABELS.has(region.label) && region.score >= 0.45 && regionArea(region) >= 0.008);
  if (complex) return { blocks: [], safeToReflow: false, reason: "包含表格或公式，保留原版更可靠" };

  const textRegions = regions.filter((region) => TEXT_LABELS.has(region.label) && region.score >= 0.4);
  const ignoredRegions = regions.filter((region) => IGNORED_LABELS.has(region.label));
  const figureRegions = regions.filter((region) => FIGURE_LABELS.has(region.label) && region.score >= 0.45 && regionArea(region) >= 0.008);
  const captionRegions = regions.filter((region) => region.label === "figure_title" && region.score >= 0.4);
  const oversizedFigure = figureRegions.find((region) => regionArea(region) > 0.65);
  if (oversizedFigure) return { blocks: [], safeToReflow: false, reason: "插图占页面比例较高，保留原版" };
  if (figureRegions.some((figure) => textRegions.some((text) => regionOverlapRatio(figure, text) > 0.25))) {
    return { blocks: [], safeToReflow: false, reason: "文字与插图区域相互重叠，保留原版" };
  }

  const originalLength = meaningfulLength(page.lines);
  const ignoredLines = new Set<PdfLine>();
  for (const line of page.lines) {
    const ignored = findRegion(line, ignoredRegions, page);
    if (ignored && ignored.overlap >= 0.2) ignoredLines.add(line);
  }
  const retainedLength = meaningfulLength(page.lines.filter((line) => !ignoredLines.has(line)));
  const filterHeaders = retainedLength >= originalLength * 0.55;
  const textGroups = new Map<LayoutRegion, PdfLine[]>();
  const captionGroups = new Map<LayoutRegion, PdfLine[]>();
  let distantLength = 0;

  for (const line of page.lines) {
    if (filterHeaders && ignoredLines.has(line)) continue;
    const captionMatch = findRegion(line, captionRegions, page);
    if (captionMatch && (captionMatch.overlap >= 0.15 || captionMatch.distance <= 0.05)) {
      const group = captionGroups.get(captionMatch.region) ?? [];
      group.push(line);
      captionGroups.set(captionMatch.region, group);
      continue;
    }
    const match = findRegion(line, textRegions, page);
    if (!match) {
      distantLength += line.text.replace(/\s/g, "").length;
      continue;
    }
    if (match.overlap < 0.06 && match.distance > 0.12) {
      distantLength += line.text.replace(/\s/g, "").length;
      continue;
    }
    const orderedLine = {
      ...line,
      layoutTitle: TITLE_LABELS.has(match.region.label) && match.region.score >= 0.45 && line.text.trim().length <= 90,
    };
    const group = textGroups.get(match.region) ?? [];
    group.push(orderedLine);
    textGroups.set(match.region, group);
  }

  const assignedLength = meaningfulLength([...textGroups.values()].flat()) + meaningfulLength([...captionGroups.values()].flat());
  if (originalLength > 0 && (distantLength > originalLength * 0.2 || assignedLength < originalLength * 0.7)) {
    return { blocks: [], safeToReflow: false, reason: "阅读顺序覆盖不足，保留原版" };
  }

  const blocks: LayoutBlock[] = [...textGroups.entries()].map(([region, lines]) => ({
    kind: "text",
    readingOrder: region.readingOrder,
    lines: sortLinesForReading(lines),
    title: TITLE_LABELS.has(region.label),
  }));
  const figureBlocks: LayoutBlock[] = figureRegions.map((region) => {
    const captions = [...captionGroups.entries()]
      .map(([captionRegion, lines]) => ({
        distance: Math.abs(captionRegion.readingOrder - region.readingOrder) + regionCenterDistance(captionRegion, region),
        text: lines.sort((a, b) => b.y - a.y || a.x - b.x).map((line) => line.text.trim()).join(" "),
      }))
      .sort((a, b) => a.distance - b.distance)[0]?.text ?? "";
    return { kind: "figure", readingOrder: region.readingOrder, region, caption: captions };
  });
  blocks.push(...figureBlocks);

  if (!blocks.length) return { blocks: [], safeToReflow: false, reason: "未识别到可重排区域" };
  blocks.sort((a, b) => a.readingOrder - b.readingOrder || (b.kind === "text" ? 0 : 1));
  return { blocks, safeToReflow: true };
}

function progressMessage(event: DocLayoutProgressEvent): string | null {
  if (event.phase === "capabilities") return "正在检查浏览器版面分析能力";
  if (event.phase === "manifest") return "正在读取版面分析模型信息";
  if (event.phase === "model") {
    if (event.status === "progress" && event.totalBytes) {
      const percent = Math.round(((event.loadedBytes ?? 0) / event.totalBytes) * 100);
      return `正在下载版面分析模型 · ${percent}%`;
    }
    return event.status === "start" ? "正在加载版面分析模型" : "版面分析模型已就绪";
  }
  if (event.phase === "session") return "正在启动版面分析引擎";
  if (event.phase === "fallback") return "版面分析正在回退到兼容模式";
  if (event.phase === "ready") return "版面分析引擎已就绪";
  return null;
}

function isAbortError(error: unknown): boolean {
  return (error instanceof DOMException && error.name === "AbortError")
    || (typeof error === "object" && error !== null && "code" in error && error.code === "ABORTED");
}

export async function createLayoutDetector(
  onProgress: ProgressHandler,
  totalPages: number,
  signal?: AbortSignal,
  backend: BackendPreference = "auto",
): Promise<DocLayoutDetector> {
  const { createDocLayout } = await import("web-sdk-pp-doclayoutv3");
  const model = await loadLayoutModel((progress) => {
    throwIfAborted(signal);
    const percent = progress.totalBytes ? progress.loadedBytes / progress.totalBytes : 0;
    onProgress({
      stage: "processing",
      percent: 2 + percent * 6,
      currentPage: 0,
      totalPages,
      message: progress.cached
        ? `版面分析模型已命中缓存 · 分片 ${progress.chunkIndex} / ${progress.chunkCount}`
        : `正在下载版面分析模型 · 分片 ${progress.chunkIndex} / ${progress.chunkCount} · ${Math.round(percent * 100)}%`,
    });
  }, signal);
  throwIfAborted(signal);
  return createDocLayout({
    model,
    backend,
    precision: "fp16",
    allowFallback: true,
    cache: true,
    signal,
    ort: { wasm: { paths: new URL("ort/", document.baseURI).href } },
    onProgress: (event) => {
      throwIfAborted(signal);
      const message = progressMessage(event);
      if (!message) return;
      const modelPercent = event.phase === "model" && event.status === "progress" && event.totalBytes
        ? clamp((event.loadedBytes ?? 0) / event.totalBytes)
        : 0;
      onProgress({
        stage: "processing",
        percent: 2 + modelPercent * 6,
        currentPage: 0,
        totalPages,
        message,
      });
    },
  });
}

export async function detectLayoutPage(
  detector: DocLayoutDetector,
  page: PDFPageProxy,
  pageNumber: number,
  canvas?: HTMLCanvasElement,
  signal?: AbortSignal,
  textPage?: PdfTextPage,
): Promise<LayoutPageResult> {
  const extractedTextPage = textPage ?? await extractPageLines(page, pageNumber);
  const rendered = canvas
    ? { canvas, width: canvas.width, height: canvas.height }
    : await renderPdfPageCanvas(page, { targetWidth: 1000 });
  try {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await abortable(Promise.race([
        detector.detect(rendered.canvas, { signal, threshold: 0.35 }),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error("版面分析超时")), LAYOUT_INFERENCE_TIMEOUT_MS);
        }),
      ]), signal);
      return { textPage: extractedTextPage, regions: normalizeRegions(result.detections, rendered.width, rendered.height) };
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  } finally {
    if (!canvas) {
      rendered.canvas.width = 1;
      rendered.canvas.height = 1;
    }
  }
}

export async function disposeLayoutDetector(detector: DocLayoutDetector | null): Promise<void> {
  if (!detector) return;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      detector.dispose().catch(() => undefined),
      new Promise<void>((resolve) => {
        timeout = setTimeout(resolve, 1500);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
    const executor = (detector as unknown as { executor?: { dispose(): Promise<void> } }).executor;
    if (!executor) return;
    let forceTimeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        executor.dispose().catch(() => undefined),
        new Promise<void>((resolve) => {
          forceTimeout = setTimeout(resolve, 1500);
        }),
      ]);
    } finally {
      if (forceTimeout) clearTimeout(forceTimeout);
    }
  }
}

export async function extractLayoutAwareTextPages(
  doc: PDFDocumentProxy,
  onPage: (page: number, total: number) => void,
  onProgress: ProgressHandler,
  signal?: AbortSignal,
): Promise<LayoutExtractionResult> {
  let detector: DocLayoutDetector | null = null;
  try {
    try {
      detector = await createLayoutDetector(onProgress, doc.numPages, signal);
    } catch (error) {
      throwIfAborted(signal);
      if (isAbortError(error) || !("gpu" in navigator)) throw error;
      onProgress({
        stage: "processing",
        percent: 8,
        currentPage: 0,
        totalPages: doc.numPages,
        message: "WebGPU 版面分析启动失败，正在切换 WASM",
      });
      detector = await createLayoutDetector(onProgress, doc.numPages, signal, "wasm");
    }
    throwIfAborted(signal);

    const pages: PdfTextPage[] = [];
    for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber += 1) {
      throwIfAborted(signal);
      const page = await doc.getPage(pageNumber);
      try {
        const result = await detectLayoutPage(detector, page, pageNumber, undefined, signal);
        result.textPage.lines = orderLinesByLayout(result.textPage, result.regions);
        pages.push(result.textPage);
      } finally {
        page.cleanup();
      }
      onPage(pageNumber, doc.numPages);
      onProgress({
        stage: "processing",
        percent: 8 + (pageNumber / doc.numPages) * 55,
        currentPage: pageNumber,
        totalPages: doc.numPages,
        message: `正在分析版面与阅读顺序 · ${pageNumber} / ${doc.numPages}`,
      });
    }
    return { pages, warnings: [] };
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) {
      throw new DOMException("转换已取消", "AbortError");
    }
    const pages = await extractTextPages(doc, onPage, signal);
    return { pages, warnings: ["版面分析未能完成，已自动降级为基础文字重排。"] };
  } finally {
    await disposeLayoutDetector(detector);
  }
}
