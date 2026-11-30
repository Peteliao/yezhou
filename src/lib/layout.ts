import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";
import type { BackendPreference, DocLayoutDetector, DocLayoutProgressEvent, LayoutDetection } from "web-sdk-pp-doclayoutv3";
import { loadLayoutModel } from "./models";
import { matchFiguresToCaptions, orderLinesGeometrically, withLineGaps } from "./algorithms";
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
  | { kind: "text"; readingOrder: number; region?: LayoutRegion; lines: PdfLine[]; title: boolean }
  | { kind: "figure"; readingOrder: number; region: LayoutRegion; caption: string }
  | { kind: "complex"; readingOrder: number; region: LayoutRegion; lines: PdfLine[] }
  | { kind: "caption"; readingOrder: number; text: string };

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
const LAYOUT_INITIALIZATION_TIMEOUT_MS = 45_000;
const WARM_LAYOUT_TTL_MS = 5 * 60_000;
let warmedLayoutDetector: { backend: BackendPreference; detector: DocLayoutDetector; expiresAt: number } | null = null;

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
      top: clamp(line.box.y),
      bottom: clamp(line.box.y + line.box.height),
    };
  }
  const width = Math.max(line.width, line.fontSize * 0.5);
  return {
    left: clamp(line.x / page.width),
    right: clamp((line.x + width) / page.width),
    top: clamp(1 - (line.y + line.fontSize * 0.85) / page.height),
    bottom: clamp(1 - (line.y - line.fontSize * 0.25) / page.height),
  };
}

function overlapRatio(line: PdfLine, region: LayoutRegion, page: PdfTextPage): number {
  const bounds = lineBounds(line, page);
  const width = Math.max(0, Math.min(bounds.right, region.x + region.width) - Math.max(bounds.left, region.x));
  const height = Math.max(0, Math.min(bounds.bottom, region.y + region.height) - Math.max(bounds.top, region.y));
  const lineArea = Math.max(0.000001, (bounds.right - bounds.left) * (bounds.bottom - bounds.top));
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

function sortLinesForReading(lines: PdfLine[], page: PdfTextPage): PdfLine[] {
  return withLineGaps(orderLinesGeometrically(lines, page.width, page.height));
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
    const title = TITLE_LABELS.has(match.region.label)
      && match.region.score >= 0.45
      && original.text.trim().length <= 90;
    const line = {
      ...original,
      layoutTitle: title,
      headingLevel: title ? original.headingLevel ?? (match.region.label === "doc_title" ? 1 : 2) : original.headingLevel,
    };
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
  const ordered = orderedRegions.flatMap((region) => sortLinesForReading(groups.get(region) ?? [], page));
  return withLineGaps(ordered);
}

function reconcileRegionOrder(regions: LayoutRegion[]): LayoutRegion[] {
  const prior = [...regions].sort((a, b) => a.readingOrder - b.readingOrder || b.y - a.y || a.x - b.x);
  let columnInversion = false;
  for (let index = 1; index < prior.length; index += 1) {
    const previous = prior[index - 1];
    const current = prior[index];
    const verticalOverlap = Math.max(0, Math.min(previous.y + previous.height, current.y + current.height) - Math.max(previous.y, current.y));
    const horizontalGap = previous.x - (current.x + current.width);
    if (horizontalGap > 0.015 && verticalOverlap > 0) {
      columnInversion = true;
      break;
    }
  }
  if (!columnInversion) return prior;
  return orderLinesGeometrically(regions.map((region) => ({
    text: "",
    x: region.x,
    y: 1 - region.y - region.height,
    width: region.width,
    fontSize: Math.max(0.01, region.height),
    box: { x: region.x, y: region.y, width: region.width, height: region.height },
    pageNumber: 1,
  })), 1, 1).map((line) => regions[regions.findIndex((region) => region.x === line.x && region.y === line.box?.y)]).filter(Boolean);
}

export function planPageLayout(page: PdfTextPage, regions: LayoutRegion[]): LayoutPlan {
  const visibleRegions = regions.filter((region) => region.score >= 0.4 && regionArea(region) >= 0.004);
  if (!page.lines.length && !visibleRegions.some((region) => FIGURE_LABELS.has(region.label) || COMPLEX_LABELS.has(region.label))) {
    return { blocks: [], safeToReflow: false, reason: "页面没有可重排内容" };
  }
  if (!visibleRegions.length) {
    return {
      blocks: page.lines.length ? [{ kind: "text", readingOrder: 1, lines: page.lines, title: false }] : [],
      safeToReflow: page.lines.length > 0,
    };
  }

  const complexRegions = visibleRegions.filter((region) => COMPLEX_LABELS.has(region.label));
  const textRegions = visibleRegions.filter((region) => TEXT_LABELS.has(region.label));
  const ignoredRegions = visibleRegions.filter((region) => IGNORED_LABELS.has(region.label));
  const figureRegions = visibleRegions.filter((region) => FIGURE_LABELS.has(region.label));
  const captionRegions = visibleRegions.filter((region) => region.label === "figure_title");
  const visualRegions = [...figureRegions, ...complexRegions];
  const ignoredLines = new Set<PdfLine>();
  const originalLength = meaningfulLength(page.lines);

  for (const line of page.lines) {
    const ignored = findRegion(line, ignoredRegions, page);
    if (ignored && ignored.overlap >= 0.2) ignoredLines.add(line);
  }
  const retainedLength = meaningfulLength(page.lines.filter((line) => !ignoredLines.has(line)));
  const filterHeaders = retainedLength >= originalLength * 0.55;
  const textGroups = new Map<LayoutRegion, PdfLine[]>();
  const captionGroups = new Map<LayoutRegion, PdfLine[]>();
  const visualGroups = new Map<LayoutRegion, PdfLine[]>();
  const unassigned: PdfLine[] = [];

  for (const line of page.lines) {
    if (filterHeaders && ignoredLines.has(line)) continue;
    const captionMatch = findRegion(line, captionRegions, page);
    if (captionMatch && (captionMatch.overlap >= 0.15 || captionMatch.distance <= 0.05)) {
      const group = captionGroups.get(captionMatch.region) ?? [];
      group.push(line);
      captionGroups.set(captionMatch.region, group);
      continue;
    }
    const visualMatch = visualRegions
      .map((region) => ({ region, overlap: overlapRatio(line, region, page) }))
      .sort((a, b) => b.overlap - a.overlap)[0];
    if (visualMatch && visualMatch.overlap >= 0.35) {
      const group = visualGroups.get(visualMatch.region) ?? [];
      group.push(line);
      visualGroups.set(visualMatch.region, group);
      continue;
    }
    const match = findRegion(line, textRegions, page);
    if (match && (match.overlap >= 0.06 || match.distance <= 0.12)) {
      const title = TITLE_LABELS.has(match.region.label) && match.region.score >= 0.45 && line.text.trim().length <= 90;
      const orderedLine = {
        ...line,
        layoutTitle: title,
        headingLevel: title ? line.headingLevel ?? (match.region.label === "doc_title" ? 1 : 2) : line.headingLevel,
      };
      const group = textGroups.get(match.region) ?? [];
      group.push(orderedLine);
      textGroups.set(match.region, group);
    } else {
      unassigned.push(line);
    }
  }

  if (unassigned.length) {
    const bounds = unassigned.map((line) => lineBounds(line, page));
    const left = Math.min(...bounds.map((box) => box.left));
    const right = Math.max(...bounds.map((box) => box.right));
    const top = Math.min(...bounds.map((box) => box.top));
    const bottom = Math.max(...bounds.map((box) => box.bottom));
    textGroups.set({
      label: "text",
      readingOrder: Math.min(...textRegions.map((region) => region.readingOrder), 1),
      score: 1,
      x: left,
      y: top,
      width: Math.max(0.01, right - left),
      height: Math.max(0.01, top - bottom),
    }, sortLinesForReading(unassigned, page));
  }

  const assignedLength = meaningfulLength([
    ...textGroups.values(),
    ...captionGroups.values(),
    ...visualGroups.values(),
  ].flat());
  if (originalLength > 0 && assignedLength < originalLength * 0.7) {
    return { blocks: [], safeToReflow: false, reason: "阅读顺序覆盖不足，保留原版" };
  }

  const blocks: LayoutBlock[] = [...textGroups.entries()].map(([region, lines]) => ({
    kind: "text",
    readingOrder: region.readingOrder,
    region,
    lines: sortLinesForReading(lines, page),
    title: TITLE_LABELS.has(region.label),
  }));
  const captions = [...captionGroups.entries()].map(([captionRegion, lines]) => ({
    x: captionRegion.x,
    y: captionRegion.y,
    width: captionRegion.width,
    height: captionRegion.height,
    readingOrder: captionRegion.readingOrder,
    text: sortLinesForReading(lines, page).map((line) => line.text.trim()).join(" "),
  }));
  const captionMatches = matchFiguresToCaptions(figureRegions, captions);
  const matchedCaptions = new Set<number>();
  const figureBlocks: LayoutBlock[] = figureRegions.map((region, index) => {
    const captionIndex = captionMatches.get(index);
    if (captionIndex !== undefined) matchedCaptions.add(captionIndex);
    return {
      kind: "figure",
      readingOrder: region.readingOrder,
      region,
      caption: captionIndex === undefined ? "" : captions[captionIndex].text,
    };
  });
  const complexBlocks: LayoutBlock[] = complexRegions.map((region) => ({
    kind: "complex",
    readingOrder: region.readingOrder,
    region,
    lines: sortLinesForReading(visualGroups.get(region) ?? [], page),
  }));
  const unmatchedCaptions: LayoutBlock[] = captions.flatMap((caption, index) =>
    matchedCaptions.has(index) ? [] : [{ kind: "caption" as const, readingOrder: caption.readingOrder, text: caption.text }],
  );
  blocks.push(...figureBlocks, ...complexBlocks, ...unmatchedCaptions);
  if (!blocks.length) return { blocks: [], safeToReflow: false, reason: "未识别到可重排区域" };

  const orderedRegions = reconcileRegionOrder(blocks.map((block) => ({
    label: block.kind,
    readingOrder: block.readingOrder,
    score: 1,
    x: "region" in block && block.region ? block.region.x : 0,
    y: "region" in block && block.region ? block.region.y : 0,
    width: "region" in block && block.region ? block.region.width : 0.01,
    height: "region" in block && block.region ? block.region.height : 0.01,
  })));
  const orderByKind = new Map(orderedRegions.map((region, index) => [`${region.label}:${region.readingOrder}`, index]));
  blocks.sort((a, b) => (orderByKind.get(`${a.kind}:${a.readingOrder}`) ?? a.readingOrder) - (orderByKind.get(`${b.kind}:${b.readingOrder}`) ?? b.readingOrder));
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

export async function disposeWarmedLayoutDetector(): Promise<void> {
  const warmed = warmedLayoutDetector;
  warmedLayoutDetector = null;
  if (warmed) await disposeLayoutDetector(warmed.detector);
}

export async function prewarmLayoutDetector(
  onProgress: ProgressHandler,
  totalPages: number,
  signal?: AbortSignal,
  backend: BackendPreference = "auto",
): Promise<void> {
  await disposeWarmedLayoutDetector();
  const detector = await initializeLayoutDetector(onProgress, totalPages, signal, backend);
  warmedLayoutDetector = { backend, detector, expiresAt: Date.now() + WARM_LAYOUT_TTL_MS };
}

export async function createLayoutDetector(
  onProgress: ProgressHandler,
  totalPages: number,
  signal?: AbortSignal,
  backend: BackendPreference = "auto",
): Promise<DocLayoutDetector> {
  if (warmedLayoutDetector?.backend === backend && warmedLayoutDetector.expiresAt > Date.now()) {
    const detector = warmedLayoutDetector.detector;
    warmedLayoutDetector = null;
    return detector;
  }
  await disposeWarmedLayoutDetector();
  return initializeLayoutDetector(onProgress, totalPages, signal, backend);
}

async function initializeLayoutDetector(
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
  const initializationController = new AbortController();
  const abortInitialization = () => initializationController.abort();
  signal?.addEventListener("abort", abortInitialization, { once: true });
  if (signal?.aborted) initializationController.abort();
  const startedAt = performance.now();
  let latestMessage = "正在启动版面分析引擎";
  let initializationTimeout: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  const reportProgress = (message = latestMessage) => {
    latestMessage = message;
    const elapsed = performance.now() - startedAt;
    const detail = elapsed >= 3_000 ? ` · 已等待 ${Math.floor(elapsed / 1_000)} 秒` : "";
    onProgress({
      stage: "processing",
      percent: 8 + Math.min(0.95, elapsed / LAYOUT_INITIALIZATION_TIMEOUT_MS) * 4,
      currentPage: 0,
      totalPages,
      message: `${message}${detail}`,
    });
  };
  const heartbeat = setInterval(() => reportProgress(), 1_000);
  const pending = Promise.resolve().then(() => createDocLayout({
    model,
    backend,
    precision: "fp16",
    allowFallback: true,
    cache: true,
    signal: initializationController.signal,
    ort: { wasm: { paths: new URL("ort/", document.baseURI).href } },
    onProgress: (event) => {
      throwIfAborted(initializationController.signal);
      const message = progressMessage(event);
      if (message) reportProgress(message);
    },
  }));
  void pending.then((detector) => {
    if (settled) void disposeLayoutDetector(detector);
  }, () => undefined);
  try {
    const detector = await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        initializationTimeout = setTimeout(() => {
          reject(new Error("版面分析引擎启动超时"));
          initializationController.abort();
        }, LAYOUT_INITIALIZATION_TIMEOUT_MS);
      }),
    ]);
    settled = true;
    onProgress({
      stage: "processing",
      percent: 12,
      currentPage: 0,
      totalPages,
      message: "版面分析引擎已就绪",
    });
    return detector;
  } catch (error) {
    settled = true;
    initializationController.abort();
    throw error;
  } finally {
    settled = true;
    clearInterval(heartbeat);
    if (initializationTimeout) clearTimeout(initializationTimeout);
    signal?.removeEventListener("abort", abortInitialization);
  }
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
        percent: 12,
        currentPage: 0,
        totalPages: doc.numPages,
        message: "WebGPU 版面分析启动失败，正在切换 WASM",
      });
      detector = await createLayoutDetector(onProgress, doc.numPages, signal, "wasm");
    }
    throwIfAborted(signal);

    const pages: PdfTextPage[] = [];
    const warnings: string[] = [];
    let consecutiveFailures = 0;
    let layoutDisabled = false;
    for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber += 1) {
      throwIfAborted(signal);
      const page = await doc.getPage(pageNumber);
      try {
        if (layoutDisabled || !detector) {
          pages.push(await extractPageLines(page, pageNumber));
        } else {
          try {
            const result = await detectLayoutPage(detector, page, pageNumber, undefined, signal);
            result.textPage.lines = orderLinesByLayout(result.textPage, result.regions);
            pages.push(result.textPage);
            consecutiveFailures = 0;
          } catch (error) {
            throwIfAborted(signal);
            if (isAbortError(error)) throw error;
            consecutiveFailures += 1;
            pages.push(await extractPageLines(page, pageNumber));
            if (!warnings.length) warnings.push("部分页面版面分析失败，已逐页降级为基础文字重排。");
            if (consecutiveFailures >= 3) {
              layoutDisabled = true;
              await disposeLayoutDetector(detector);
              detector = null;
            }
          }
        }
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
    return { pages, warnings };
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
