import type {
  PDFDocumentLoadingTask,
  PDFDocumentProxy,
  PDFPageProxy,
} from "pdfjs-dist";
import { GlobalWorkerOptions, OPS, getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import type { TextContent } from "pdfjs-dist/types/src/display/api";
import type { PdfAnalysis, PdfFigureRegion, PdfKind, PdfOutlineEntry, PdfPageProfile, PdfRegionProfile } from "../types";
import {
  chooseOcrDpi,
  inspectTextQuality,
  isHeadingLine as isHeadingLineAlgorithm,
  isVerticalTextItem,
  linesToParagraphs as linesToParagraphsAlgorithm,
  meaningfulLength,
  nativeLinesFromItems,
  orderLinesGeometrically,
  routePage,
  textItemGeometry as textItemGeometryAlgorithm,
  textQuality,
  withLineGaps,
  type AlgorithmLine,
  type NativeTextItem,
} from "./algorithms";

export { meaningfulLength } from "./algorithms";

const PDF_OPERATION_TIMEOUT_MS = 15_000;
const PDF_IMAGE_OBJECT_TIMEOUT_MS = 2_000;

function pdfAssetRoot(): string {
  return new URL("pdfjs/", document.baseURI).href;
}

export interface PdfLine extends AlgorithmLine {
  fontFamily: string;
  bold: boolean;
  gapAfter: number;
  headingLevel?: number;
  outlineTitle?: string;
  tocId?: string;
}

export interface PdfTextPage {
  pageNumber: number;
  width: number;
  height: number;
  lines: PdfLine[];
  hasVerticalText?: boolean;
}

export interface RenderedPage {
  blob: Blob;
  canvas: HTMLCanvasElement;
  width: number;
  height: number;
}

export async function createPdfTask(file: File): Promise<PDFDocumentLoadingTask> {
  const data = new Uint8Array(await file.arrayBuffer());
  const assetRoot = pdfAssetRoot();
  GlobalWorkerOptions.workerSrc = new URL("../../node_modules/pdfjs-dist/legacy/build/pdf.worker.min.mjs", import.meta.url).href;
  return getDocument({
    data,
    cMapUrl: `${assetRoot}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${assetRoot}standard_fonts/`,
    wasmUrl: `${assetRoot}wasm/`,
    useSystemFonts: true,
  });
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException("转换已取消", "AbortError");
  }
}

export function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  throwIfAborted(signal);

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DOMException("转换已取消", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

async function withPdfTimeout<T>(promise: Promise<T>, milliseconds: number, message: string, signal?: AbortSignal): Promise<T> {
  throwIfAborted(signal);
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      abortable(promise, signal),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error(message)), milliseconds);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function titleFromFilename(filename: string): string {
  const stem = filename
    .replace(/\.pdf$/i, "")
    .replace(/\s*\[[^\]]*\]$/g, "")
    .replace(/_+/g, " ")
    .trim();
  const metadataStart = stem.search(/[（(]/);
  return (metadataStart >= 0 ? stem.slice(0, metadataStart) : stem).trim() || "未命名书籍";
}

function detectLanguage(text: string, declared: string | null): string | null {
  if (declared) return declared;
  if (/[\u3400-\u9fff]/.test(text)) return "zh-CN";
  if (/[\u3040-\u30ff]/.test(text)) return "ja-JP";
  if (/[가-힣]/.test(text)) return "ko-KR";
  if (/[A-Za-z]{4}/.test(text)) return "en";
  return null;
}

export function classifyPdfKind(textCoverage: number, imageCoverage: number): PdfKind {
  if (textCoverage >= 0.7 && imageCoverage < 0.35) return "text";
  if (textCoverage >= 0.7) return "mixed";
  if (textCoverage <= 0.2 || imageCoverage >= 0.8) return "scanned";
  return "mixed";
}

export async function renderPdfPageCanvas(
  page: PDFPageProxy,
  options: { targetWidth?: number; dpi?: number } = {},
): Promise<{ canvas: HTMLCanvasElement; width: number; height: number }> {
  const baseViewport = page.getViewport({ scale: 1 });
  const scale = options.targetWidth
    ? options.targetWidth / baseViewport.width
    : (options.dpi ?? 120) / 72;
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.ceil(viewport.width));
  canvas.height = Math.max(1, Math.ceil(viewport.height));

  const context = canvas.getContext("2d", { alpha: false });
  if (!context) throw new Error("浏览器无法创建页面画布");

  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = "high";

  await page.render({ canvas, canvasContext: context, viewport }).promise;
  return { canvas, width: canvas.width, height: canvas.height };
}

export async function renderPdfPage(
  page: PDFPageProxy,
  options: { targetWidth?: number; dpi?: number; quality?: number } = {},
): Promise<RenderedPage> {
  const rendered = await renderPdfPageCanvas(page, options);
  const blob = await new Promise<Blob>((resolve, reject) => {
    rendered.canvas.toBlob(
      (value) => (value ? resolve(value) : reject(new Error("页面图像编码失败"))),
      "image/jpeg",
      options.quality ?? 0.86,
    );
  });

  return { ...rendered, blob };
}

export interface PageImageInfo {
  hasImage: boolean;
  sourceDpi: number | null;
  imageAreaRatio: number;
  textAreaRatio: number;
  vectorAreaRatio: number;
  textImageOverlapRatio: number;
  replacementRatio: number;
  figures: PdfFigureRegion[];
  regions: PdfRegionProfile[];
}

export interface EmbeddedPageImage {
  box: { x: number; y: number; width: number; height: number };
  canvas: HTMLCanvasElement;
  hash: string;
  placement: {
    matrix: [number, number, number, number, number, number];
    pageWidth: number;
    pageHeight: number;
  };
}

export interface PdfPageAnalysis {
  textPage: PdfTextPage;
  profile: PdfPageProfile;
  language: string | null;
  operatorList: PdfOperatorList | null;
  imageObjects: Map<string, Promise<PdfImageObject | null>>;
}

export interface PdfImageObject {
  width: number;
  height: number;
  kind: number;
  data: Uint8Array | Uint8ClampedArray;
}

type PdfOperatorList = Awaited<ReturnType<PDFPageProxy["getOperatorList"]>>;
type Point = [number, number];
type Quad = [Point, Point, Point, Point];
type Transform = [number, number, number, number, number, number];
type PdfTextItem = Extract<TextContent["items"][number], { str: string }>;
type ImageObjectInfo = Pick<PdfImageObject, "width" | "height">;
type PageImageViewport = Pick<ReturnType<PDFPageProxy["getViewport"]>, "width" | "height" | "transform">;

interface PaintedImage {
  normalizedQuad: Quad;
  box: PdfFigureRegion["box"];
  sourceDpi: number | null;
}

const IDENTITY_TRANSFORM: Transform = [1, 0, 0, 1, 0, 0];
const UNIT_BOUNDS = [0, 1, 0, 1] as const;
const AREA_SCANLINES = 512;
const MAX_ANALYSIS_TEXT = 120_000;
const ANALYSIS_FULL_PAGE_LIMIT = 32;
const ANALYSIS_SAMPLE_LIMIT = 12;
const ANALYSIS_CONCURRENCY = 2;

export function selectAnalysisPages(pageCount: number, sampleLimit = ANALYSIS_SAMPLE_LIMIT): number[] {
  const total = Math.max(0, Math.floor(pageCount));
  if (total <= ANALYSIS_FULL_PAGE_LIMIT) {
    return Array.from({ length: total }, (_, index) => index + 1);
  }
  const limit = Math.min(total, Math.max(2, Math.floor(sampleLimit)));
  const selected = new Set<number>([1, total]);
  const interiorCount = limit - 2;
  for (let index = 1; index <= interiorCount; index += 1) {
    selected.add(Math.round(1 + (total - 1) * index / (interiorCount + 1)));
  }
  return [...selected].sort((first, second) => first - second);
}

function clamp(value: number, min = 0, max = 1): number {
  return Math.min(max, Math.max(min, value));
}

function transformPoint(transform: ArrayLike<number>, x: number, y: number): Point {
  return [
    transform[0] * x + transform[2] * y + transform[4],
    transform[1] * x + transform[3] * y + transform[5],
  ];
}

function unitQuad(transform: ArrayLike<number>): Quad {
  return [
    transformPoint(transform, 0, 0),
    transformPoint(transform, 1, 0),
    transformPoint(transform, 1, 1),
    transformPoint(transform, 0, 1),
  ];
}

function quadBox(quad: Quad, viewport: PageImageViewport): PdfFigureRegion["box"] {
  const points = quad.map(([x, y]) => transformPoint(viewport.transform, x, y));
  const xs = points.map((point) => point[0]);
  const ys = points.map((point) => point[1]);
  return {
    x: clamp(Math.min(...xs) / viewport.width),
    y: clamp(Math.min(...ys) / viewport.height),
    width: clamp((Math.max(...xs) - Math.min(...xs)) / viewport.width),
    height: clamp((Math.max(...ys) - Math.min(...ys)) / viewport.height),
  };
}

function normalizeQuad(quad: Quad, viewport: PageImageViewport): Quad {
  return quad.map(([x, y]) => {
    const point = transformPoint(viewport.transform, x, y);
    return [clamp(point[0] / viewport.width), clamp(point[1] / viewport.height)];
  }) as Quad;
}

function clipPolygon(poly: Point[], axis: 0 | 1, boundary: number, keepGreater: boolean): Point[] {
  const result: Point[] = [];
  for (let index = 0; index < poly.length; index += 1) {
    const current = poly[index];
    const previous = poly[(index + poly.length - 1) % poly.length];
    const currentInside = keepGreater ? current[axis] >= boundary : current[axis] <= boundary;
    const previousInside = keepGreater ? previous[axis] >= boundary : previous[axis] <= boundary;
    if (currentInside !== previousInside) {
      const ratio = (boundary - previous[axis]) / (current[axis] - previous[axis]);
      result.push([
        previous[0] + (current[0] - previous[0]) * ratio,
        previous[1] + (current[1] - previous[1]) * ratio,
      ]);
    }
    if (currentInside) result.push(current);
  }
  return result;
}

// Scanline union counts overlapping paints once and retains shear geometry.
export function polygonUnionArea(
  quads: Quad[],
  resolution = AREA_SCANLINES,
  bounds: readonly [number, number, number, number] | null = null,
): number {
  const polygons = quads.map((quad) => {
    let polygon: Point[] = quad;
    if (bounds) {
      const [left, right, top, bottom] = bounds;
      for (const [axis, boundary, greater] of [[0, left, true], [0, right, false], [1, top, true], [1, bottom, false]] as const) {
        polygon = clipPolygon(polygon, axis, boundary, greater);
      }
    }
    return polygon;
  }).filter((polygon) => polygon.length >= 3);
  let area = 0;
  for (let row = 0; row < resolution; row += 1) {
    const y = (row + 0.5) / resolution;
    const spans: Array<[number, number]> = [];
    for (const polygon of polygons) {
      const intersections: number[] = [];
      for (let index = 0; index < polygon.length; index += 1) {
        const first = polygon[index];
        const second = polygon[(index + 1) % polygon.length];
        if ((first[1] <= y && second[1] > y) || (second[1] <= y && first[1] > y)) {
          intersections.push(first[0] + (y - first[1]) * (second[0] - first[0]) / (second[1] - first[1]));
        }
      }
      intersections.sort((a, b) => a - b);
      for (let index = 0; index + 1 < intersections.length; index += 2) {
        spans.push([intersections[index], intersections[index + 1]]);
      }
    }
    spans.sort((a, b) => a[0] - b[0]);
    let start: number | null = null;
    let end = 0;
    for (const span of spans) {
      if (start === null) {
        start = span[0];
        end = span[1];
      } else if (span[0] <= end) end = Math.max(end, span[1]);
      else {
        area += Math.max(0, end - start);
        start = span[0];
        end = span[1];
      }
    }
    if (start !== null) area += Math.max(0, end - start);
  }
  return area / resolution;
}

function boxArea(box: PdfFigureRegion["box"]): number {
  return box.width * box.height;
}

function intersectionArea(first: PdfFigureRegion["box"], second: PdfFigureRegion["box"]): number {
  return Math.max(0, Math.min(first.x + first.width, second.x + second.width) - Math.max(first.x, second.x))
    * Math.max(0, Math.min(first.y + first.height, second.y + second.height) - Math.max(first.y, second.y));
}

function unionBox(boxes: PdfFigureRegion["box"][]): PdfFigureRegion["box"] {
  if (!boxes.length) return { x: 0, y: 0, width: 0, height: 0 };
  const left = Math.min(...boxes.map((box) => box.x));
  const top = Math.min(...boxes.map((box) => box.y));
  const right = Math.max(...boxes.map((box) => box.x + box.width));
  const bottom = Math.max(...boxes.map((box) => box.y + box.height));
  return { x: left, y: top, width: right - left, height: bottom - top };
}

function nativeTextItem(item: PdfTextItem, fontName = item.fontName): NativeTextItem {
  return {
    text: item.str,
    x: item.transform[4] ?? 0,
    y: item.transform[5] ?? 0,
    width: item.width,
    height: item.height,
    transform: item.transform as NativeTextItem["transform"],
    dir: item.dir,
    hasEOL: item.hasEOL,
    fontName,
  };
}

export function textItemGeometry(
  item: Pick<PdfTextItem, "transform" | "width" | "height" | "dir">,
  viewport: PageImageViewport,
  pageWidth = viewport.width,
  pageHeight = viewport.height,
): { corners: Quad; box: PdfFigureRegion["box"] } {
  const geometry = textItemGeometryAlgorithm(nativeTextItem(item as PdfTextItem), pageWidth, pageHeight);
  const corners = geometry.corners as Quad;
  return { corners, box: quadBox(corners, viewport) };
}

function getPdfObject<T>(page: PDFPageProxy, id: string): Promise<T | null> {
  return new Promise((resolve) => {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const finish = (value: T | null) => {
      if (timeout) clearTimeout(timeout);
      resolve(value);
    };
    try {
      timeout = setTimeout(() => finish(null), PDF_IMAGE_OBJECT_TIMEOUT_MS);
      page.objs.get(id, (object: T | null) => finish(object ?? null), () => finish(null));
    } catch {
      finish(null);
    }
  });
}

function placedImageDpi(image: ImageObjectInfo | null, transform: Transform): number | null {
  if (!image || image.width <= 0 || image.height <= 0) return null;
  const horizontalScale = Math.hypot(transform[0], transform[1]);
  const verticalScale = Math.hypot(transform[2], transform[3]);
  if (horizontalScale <= 0 || verticalScale <= 0) return null;
  return Math.round(Math.min(image.width * 72 / horizontalScale, image.height * 72 / verticalScale));
}

function vectorQuads(operators: Awaited<ReturnType<PDFPageProxy["getOperatorList"]>>): Quad[] {
  const quads: Quad[] = [];
  let transform = IDENTITY_TRANSFORM;
  const stack: Transform[] = [];
  for (let index = 0; index < operators.fnArray.length; index += 1) {
    const operation = operators.fnArray[index];
    const args = operators.argsArray[index];
    if (operation === OPS.save) stack.push(transform);
    else if (operation === OPS.restore) transform = stack.pop() ?? IDENTITY_TRANSFORM;
    else if (operation === OPS.transform && args.length >= 6) transform = multiplyTransform(transform, args.slice(0, 6));
    else if (operation === OPS.rectangle && args.length >= 4) {
      const [x, y, width, height] = args;
      quads.push([
        transformPoint(transform, x, y), transformPoint(transform, x + width, y),
        transformPoint(transform, x + width, y + height), transformPoint(transform, x, y + height),
      ]);
    } else if (operation === OPS.constructPath) {
      // PDF.js stores path coordinates in a typed buffer. Its optimizer may
      // already have folded a preceding transform into these coordinates.
      const values = args[1]?.[0] as ArrayLike<number> | undefined;
      if (!values) continue;
      const points: Point[] = [];
      for (let offset = 0; offset < values.length;) {
        const pathOperation = values[offset];
        if ((pathOperation === 0 || pathOperation === 1) && offset + 2 < values.length) {
          points.push([values[offset + 1], values[offset + 2]]);
          offset += 3;
        } else if (pathOperation === 2 && offset + 6 < values.length) {
          points.push([values[offset + 5], values[offset + 6]]);
          offset += 7;
        } else offset += 1;
      }
      if (points.length >= 3) {
        const xs = points.map((point) => point[0]);
        const ys = points.map((point) => point[1]);
        quads.push([[Math.min(...xs), Math.min(...ys)], [Math.max(...xs), Math.min(...ys)], [Math.max(...xs), Math.max(...ys)], [Math.min(...xs), Math.max(...ys)]]);
      }
    }
  }
  return quads;
}

function textRegions(lines: PdfLine[], images: PaintedImage[]): PdfRegionProfile[] {
  if (!lines.length) return [];
  const boxes = lines.flatMap((line) => line.box ? [line.box] : []);
  const heights = boxes.map((box) => box.height).sort((a, b) => a - b);
  const medianHeight = heights[Math.floor(heights.length / 2)] ?? 0.02;
  const groups: PdfLine[][] = [];
  for (const line of [...lines].sort((a, b) => (a.box?.y ?? 0) - (b.box?.y ?? 0))) {
    const box = line.box;
    if (!box) continue;
    const target = groups.find((group) => {
      const region = unionBox(group.flatMap((entry) => entry.box ? [entry.box] : []));
      const verticalGap = Math.max(0, box.y - region.y - region.height, region.y - box.y - box.height);
      const horizontalOverlap = Math.min(region.x + region.width, box.x + box.width) - Math.max(region.x, box.x);
      return verticalGap <= Math.max(0.006, medianHeight * 1.8) && horizontalOverlap >= -Math.max(0.01, medianHeight);
    });
    if (target) target.push(line);
    else groups.push([line]);
  }
  return groups.map((group) => {
    const box = unionBox(group.flatMap((line) => line.box ? [line.box] : []));
    const text = group.map((line) => line.text).join("\n");
    const nativeLength = meaningfulLength(text);
    const nativeQuality = textQuality(text);
    const imageOverlap = images.reduce((total, image) => total + intersectionArea(box, image.box), 0) / Math.max(0.000001, boxArea(box));
    return {
      id: 0,
      route: nativeLength < 24 || nativeQuality < 0.68 || imageOverlap >= 0.08 ? "ocr" as const : "native" as const,
      box,
      nativeLength,
      nativeQuality,
      imageAreaRatio: clamp(imageOverlap),
    };
  });
}

export async function inspectPageImages(
  page: PDFPageProxy,
  nativeLength: number,
  textContent?: TextContent,
  textPage?: PdfTextPage,
  signal?: AbortSignal,
  operatorList?: PdfOperatorList | null,
  imageObjects?: Map<string, Promise<PdfImageObject | null>>,
): Promise<PageImageInfo> {
  void nativeLength;
  try {
    throwIfAborted(signal);
    const operators = operatorList === undefined
      ? await withPdfTimeout(page.getOperatorList(), PDF_OPERATION_TIMEOUT_MS, "PDF 页面指令读取超时", signal)
      : operatorList;
    if (!operators) return emptyPageImageInfo();
    throwIfAborted(signal);
    const viewport = page.getViewport({ scale: 1 });
    const rawViewport = page.getViewport({ scale: 1, rotation: 0 });
    const images: PaintedImage[] = [];
    const objectCache = imageObjects ?? new Map<string, Promise<PdfImageObject | null>>();
    let transform = IDENTITY_TRANSFORM;
    const stack: Transform[] = [];
    for (let index = 0; index < operators.fnArray.length; index += 1) {
      throwIfAborted(signal);
      const operation = operators.fnArray[index];
      const args = operators.argsArray[index];
      if (operation === OPS.save) stack.push(transform);
      else if (operation === OPS.restore) transform = stack.pop() ?? IDENTITY_TRANSFORM;
      else if (operation === OPS.transform && args.length >= 6) transform = multiplyTransform(transform, args.slice(0, 6));
      else if (operation === OPS.paintImageXObject || operation === OPS.paintImageMaskXObject || operation === OPS.paintInlineImageXObject) {
        let image: ImageObjectInfo | null = null;
        if (operation === OPS.paintInlineImageXObject) image = args[0] as ImageObjectInfo | null;
        else {
          const id = String(args[0]);
          let pending = objectCache.get(id);
          if (!pending) {
            pending = getPdfObject<PdfImageObject>(page, id);
            objectCache.set(id, pending);
          }
          image = await pending;
        }
        const quad = unitQuad(transform);
        const box = quadBox(quad, viewport);
        if (boxArea(box) <= 0) continue;
        images.push({ normalizedQuad: normalizeQuad(quad, viewport), box, sourceDpi: placedImageDpi(image, transform) });
      }
    }

    const content = textContent ?? await abortable(page.getTextContent(), signal);
    const textItems = content.items.filter((item): item is PdfTextItem => "str" in item && Boolean(item.str.trim()));
    const geometry = textItems.map((item) => textItemGeometry(item, viewport, rawViewport.width, rawViewport.height));
    const textAreaRatio = polygonUnionArea(geometry.map((item) => normalizeQuad(item.corners, viewport)), 96, UNIT_BOUNDS);
    const vectorAreaRatio = polygonUnionArea(
      vectorQuads(operators)
        .filter((quad) => {
          const box = quadBox(quad, viewport);
          return !(box.width >= 0.65 && box.height >= 0.65 && boxArea(box) >= 0.65);
        })
        .map((quad) => normalizeQuad(quad, viewport)),
      128,
      UNIT_BOUNDS,
    );
    const textImageOverlapArea = geometry.reduce((total, item) => {
      return total + images.reduce((sum, image) => sum + intersectionArea(item.box, image.box), 0);
    }, 0);
    const textBoxArea = geometry.reduce((total, item) => total + boxArea(item.box), 0);
    const nonWhitespaceLength = textItems.reduce((total, item) => total + item.str.replace(/\s/g, "").length, 0);
    const replacementRatio = nonWhitespaceLength
      ? textItems.reduce((total, item) => total + (item.str.match(/\uFFFD/g)?.length ?? 0), 0) / nonWhitespaceLength
      : 0;
    const figures: PdfFigureRegion[] = images
      .filter((image) => !(image.box.width >= 0.65 && image.box.height >= 0.65 && boxArea(image.box) >= 0.65))
      .map((image) => ({ box: image.box, sourceDpi: image.sourceDpi }));
    const textRegionProfiles = textRegions(textPage?.lines ?? [], images);
    const imageRegions: PdfRegionProfile[] = images.map((image) => {
      const regionTextLength = geometry.reduce((total, item, index) => {
        return total + (intersectionArea(item.box, image.box) > boxArea(item.box) * 0.2 ? meaningfulLength(textItems[index].str) : 0);
      }, 0);
      return {
        id: 0,
        route: regionTextLength === 0 ? "ocr" as const : "native" as const,
        box: image.box,
        nativeLength: regionTextLength,
        nativeQuality: regionTextLength ? 0.96 : 0,
        imageAreaRatio: 1,
      };
    });
    const regions = [...textRegionProfiles, ...imageRegions]
      .sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x)
      .map((region, id) => ({ ...region, id }));
    const sourceDpis = images.flatMap((image) => image.sourceDpi ? [image.sourceDpi] : []);
    return {
      hasImage: images.length > 0,
      sourceDpi: sourceDpis.length ? Math.max(...sourceDpis) : null,
      imageAreaRatio: polygonUnionArea(images.map((image) => image.normalizedQuad), AREA_SCANLINES, UNIT_BOUNDS),
      textAreaRatio,
      vectorAreaRatio,
      textImageOverlapRatio: textBoxArea ? clamp(textImageOverlapArea / textBoxArea) : 0,
      replacementRatio: clamp(replacementRatio),
      figures,
      regions,
    };
  } catch (error) {
    throwIfAborted(signal);
    return emptyPageImageInfo();
  }
}

function emptyPageImageInfo(): PageImageInfo {
  return {
    hasImage: false, sourceDpi: null, imageAreaRatio: 0, textAreaRatio: 0,
    vectorAreaRatio: 0, textImageOverlapRatio: 0, replacementRatio: 0, figures: [], regions: [],
  };
}
export function multiplyTransform(left: number[], right: number[]): Transform {
  const [a, b, c, d, e, f] = left;
  const [g, h, i, j, k, l] = right;
  return [
    a * g + c * h,
    b * g + d * h,
    a * i + c * j,
    b * i + d * j,
    a * k + c * l + e,
    b * k + d * l + f,
  ];
}

function embeddedImageCanvas(image: PdfImageObject): HTMLCanvasElement | null {
  const { width, height, kind, data } = image;
  if (width <= 0 || height <= 0) return null;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) return null;

  if (kind === 3 && data.length >= width * height * 4) {
    context.putImageData(new ImageData(new Uint8ClampedArray(data), width, height), 0, 0);
    return canvas;
  }
  if (kind !== 1 && kind !== 2) return null;

  const rgba = new Uint8ClampedArray(width * height * 4);
  if (kind === 2 && data.length >= width * height * 3) {
    for (let offset = 0, target = 0; offset < width * height * 3; offset += 3, target += 4) {
      rgba[target] = data[offset];
      rgba[target + 1] = data[offset + 1];
      rgba[target + 2] = data[offset + 2];
      rgba[target + 3] = 255;
    }
  } else if (kind === 1) {
    const rowBytes = Math.ceil(width / 8);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const value = (data[y * rowBytes + Math.floor(x / 8)] ?? 0) & (0x80 >> (x % 8));
        const target = (y * width + x) * 4;
        rgba[target] = value ? 0 : 255;
        rgba[target + 1] = rgba[target];
        rgba[target + 2] = rgba[target];
        rgba[target + 3] = 255;
      }
    }
  } else {
    return null;
  }
  context.putImageData(new ImageData(rgba, width, height), 0, 0);
  return canvas;
}

export function hashImagePixels(width: number, height: number, data: ArrayLike<number>): string {
  let hash = 0x811c9dc5;
  const hashByte = (value: number) => {
    hash ^= value & 0xff;
    hash = Math.imul(hash, 0x01000193);
  };
  hashByte(width);
  hashByte(width >> 8);
  hashByte(height);
  hashByte(height >> 8);
  const pixelCount = Math.max(1, Math.floor(data.length / 4));
  const sampleCount = Math.min(4096, pixelCount);
  for (let sample = 0; sample < sampleCount; sample += 1) {
    const pixel = Math.floor(sample * pixelCount / sampleCount);
    hashByte(data[pixel * 4]);
    hashByte(data[pixel * 4 + 1] ?? 0);
    hashByte(data[pixel * 4 + 2] ?? 0);
    hashByte(data[pixel * 4 + 3] ?? 255);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export async function extractEmbeddedPageImages(
  page: PDFPageProxy,
  signal?: AbortSignal,
  seenHashes?: Set<string>,
  operatorList?: PdfOperatorList | null,
  imageObjects?: Map<string, Promise<PdfImageObject | null>>,
): Promise<EmbeddedPageImage[]> {
  const operators = operatorList === undefined
    ? await abortable(page.getOperatorList(), signal)
    : operatorList;
  if (!operators) return [];
  const viewport = page.getViewport({ scale: 1 });
  const canvases = new Map<string, HTMLCanvasElement>();
  const objectCache = imageObjects ?? new Map<string, Promise<PdfImageObject | null>>();
  const hashes = new Map<string, string>();
  const images: EmbeddedPageImage[] = [];
  let transform: Transform = IDENTITY_TRANSFORM;
  const stack: Transform[] = [];

  for (let index = 0; index < operators.fnArray.length; index += 1) {
    throwIfAborted(signal);
    const operation = operators.fnArray[index];
    const args = operators.argsArray[index];
    if (operation === OPS.save) {
      stack.push(transform);
    } else if (operation === OPS.restore) {
      transform = stack.pop() ?? IDENTITY_TRANSFORM;
    } else if (operation === OPS.transform && args.length >= 6) {
      transform = multiplyTransform(transform, args.slice(0, 6));
    } else if (operation === OPS.paintImageXObject) {
      const id = String(args[0]);
      const box = quadBox(unitQuad(transform), viewport);
      if (boxArea(box) <= 0) continue;
      let canvas = canvases.get(id);
      if (!canvas) {
        let pending = objectCache.get(id);
        if (!pending) {
          pending = getPdfObject<PdfImageObject>(page, id);
          objectCache.set(id, pending);
        }
        const image = await pending;
        canvas = image ? embeddedImageCanvas(image) ?? undefined : undefined;
        if (canvas) {
          canvases.set(id, canvas);
          const pixels = canvas.getContext("2d", { willReadFrequently: true })?.getImageData(0, 0, canvas.width, canvas.height).data;
          hashes.set(id, pixels ? hashImagePixels(canvas.width, canvas.height, pixels) : `id:${id}`);
        }
      }
      if (!canvas) continue;
      const hash = hashes.get(id) ?? `id:${id}`;
      if (seenHashes?.has(hash)) continue;
      seenHashes?.add(hash);
      images.push({
        canvas,
        box,
        hash,
        placement: {
          matrix: multiplyTransform(viewport.transform, transform),
          pageWidth: viewport.width,
          pageHeight: viewport.height,
        },
      });
    }
  }
  return images;
}

export async function profilePdfPage(
  page: PDFPageProxy,
  pageNumber: number,
  signal?: AbortSignal,
): Promise<PdfPageAnalysis> {
  const operatorPromise = withPdfTimeout(page.getOperatorList(), PDF_OPERATION_TIMEOUT_MS, "PDF 页面指令读取超时", signal);
  void operatorPromise.catch(() => undefined);
  const content = await withPdfTimeout(page.getTextContent(), PDF_OPERATION_TIMEOUT_MS, "PDF 文字提取超时", signal);
  const textPage = await extractPageLines(page, pageNumber, signal, content);
  throwIfAborted(signal);
  let operatorList: PdfOperatorList | null = null;
  try {
    operatorList = await operatorPromise;
  } catch (error) {
    throwIfAborted(signal);
    void error;
  }
  const text = textPage.lines.map((line) => line.text).join("\n");
  const nativeLength = meaningfulLength(text);
  const quality = inspectTextQuality(text);
  const nativeQuality = quality.score;
  const imageObjects = new Map<string, Promise<PdfImageObject | null>>();
  const imageInfo = await inspectPageImages(page, nativeLength, content, textPage, signal, operatorList, imageObjects);
  const route = routePage({ nativeLength, nativeQuality, ...imageInfo });
  return {
    textPage,
    language: content.lang ?? null,
    operatorList,
    imageObjects,
    profile: {
      pageNumber,
      route,
      nativeLength,
      nativeQuality,
      printableRatio: quality.printableRatio,
      glyphAnomalyRate: quality.glyphAnomalyRate,
      repeatedCharRatio: quality.repeatedCharRatio,
      ...imageInfo,
      hasVerticalText: pageHasVerticalText(textPage),
    },
  };
}

function normalizeOutlineTitle(title: string): string {
  return title.normalize("NFKC").toLocaleLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

export async function readPdfOutline(doc: PDFDocumentProxy): Promise<PdfOutlineEntry[]> {
  let outline: Awaited<ReturnType<PDFDocumentProxy["getOutline"]>>;
  try {
    outline = await doc.getOutline();
  } catch {
    return [];
  }
  const entries: PdfOutlineEntry[] = [];
  const walk = async (items: NonNullable<typeof outline>, level: number) => {
    for (const item of items) {
      let pageNumber: number | null = null;
      try {
        const destination = typeof item.dest === "string" ? await doc.getDestination(item.dest) : item.dest;
        if (destination?.[0]) {
          const index = await doc.getPageIndex(destination[0] as Parameters<PDFDocumentProxy["getPageIndex"]>[0]);
          if (index >= 0 && index < doc.numPages) pageNumber = index + 1;
        }
      } catch {
        pageNumber = null;
      }
      const title = item.title.trim();
      if (title && pageNumber) entries.push({ title, page: pageNumber, level });
      if (item.items?.length) await walk(item.items, level + 1);
    }
  };
  if (outline) await walk(outline, 1);
  const seen = new Set<string>();
  return entries.filter((entry) => {
    const title = normalizeOutlineTitle(entry.title);
    const key = `${entry.page}\u0000${title}`;
    if (!title || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function applyOutlineHeadings(pages: PdfTextPage[], outline: PdfOutlineEntry[]): PdfTextPage[] {
  const byPage = new Map<number, PdfOutlineEntry[]>();
  for (const entry of outline) {
    const matches = byPage.get(entry.page) ?? [];
    matches.push(entry);
    byPage.set(entry.page, matches);
  }
  return pages.map((page) => {
    const entries = byPage.get(page.pageNumber);
    if (!entries?.length) return page;
    let changed = false;
    const lines = page.lines.map((line) => {
      const normalized = normalizeOutlineTitle(line.text);
      const entry = entries.find((candidate) => {
        const title = normalizeOutlineTitle(candidate.title);
        return normalized === title || (title.length >= 4 && (normalized.startsWith(title) || normalized.endsWith(title)));
      });
      if (!entry) return line;
      changed = true;
      return { ...line, headingLevel: entry.level, outlineTitle: entry.title };
    });
    return changed ? { ...page, lines } : page;
  });
}

export function summarizePdfProfiles(pageProfiles: PdfPageProfile[]): {
  textCoverage: number;
  imageCoverage: number;
  kind: PdfKind;
  hasIllustrations: boolean;
  hasVerticalText: boolean;
  totalNativeLength: number;
  verticalLength: number;
} {
  const profiles = pageProfiles.filter(Boolean);
  const pageCount = Math.max(1, profiles.length);
  const textCoverage = profiles.filter((profile) => profile.nativeLength >= 24 || (profile.nativeLength >= 12 && !profile.hasImage)).length / pageCount;
  const imageCoverage = profiles.filter((profile) => profile.hasImage).length / pageCount;
  const totalNativeLength = profiles.reduce((total, profile) => total + profile.nativeLength, 0);
  const verticalLength = profiles.reduce((total, profile) => total + (profile.hasVerticalText ? profile.nativeLength : 0), 0);
  return {
    textCoverage,
    imageCoverage,
    kind: classifyPdfKind(textCoverage, imageCoverage),
    hasIllustrations: profiles.some((profile) => profile.figures.length > 0),
    hasVerticalText: totalNativeLength >= 24 && verticalLength / totalNativeLength >= 0.35,
    totalNativeLength,
    verticalLength,
  };
}

export async function analyzePdf(
  file: File,
  onProgress?: (message: string) => void,
  signal?: AbortSignal,
): Promise<PdfAnalysis> {
  throwIfAborted(signal);
  const task = await createPdfTask(file);
  try {
    const doc = await task.promise;
    const pageCount = doc.numPages;
    throwIfAborted(signal);
    let combinedText = "";
    let lastText = "";
    let declaredLanguage: string | null = null;
    let metadataTitle = "";
    let metadataAuthor = "";
    const pageProfiles: PdfPageProfile[] = [];
    const sampledTextPages: PdfTextPage[] = [];

    onProgress?.("正在读取文档元数据");
    try {
      const metadata = await abortable(doc.getMetadata(), signal);
      const info = metadata.info as { Title?: string; Author?: string } | undefined;
      metadataTitle = info?.Title ?? "";
      metadataAuthor = info?.Author ?? "";
    } catch (error) {
      throwIfAborted(signal);
      // Some valid PDFs expose no document metadata.
      void error;
    }

    // Sampling selects sensible defaults; conversion profiles every page precisely.
    const selectedPages = selectAnalysisPages(pageCount);
    let completedPages = 0;
    for (let offset = 0; offset < selectedPages.length; offset += ANALYSIS_CONCURRENCY) {
      throwIfAborted(signal);
      const batch = selectedPages.slice(offset, offset + ANALYSIS_CONCURRENCY);
      onProgress?.(selectedPages.length === pageCount
        ? `正在检查第 ${batch[0]} / ${pageCount} 页`
        : `正在快速检查 · ${completedPages + 1} / ${selectedPages.length} 抽样页`);
      await Promise.all(batch.map(async (pageNumber) => {
        throwIfAborted(signal);
        const page = await doc.getPage(pageNumber);
        try {
          const { textPage, profile, language } = await profilePdfPage(page, pageNumber, signal);
          pageProfiles[pageNumber - 1] = profile;
          sampledTextPages.push(textPage);
          const text = textPage.lines.map((line) => line.text).join("\n");
          if (combinedText.length < MAX_ANALYSIS_TEXT) {
            combinedText += `${combinedText ? "\n" : ""}${text}`.slice(0, MAX_ANALYSIS_TEXT - combinedText.length);
          }
          if (pageNumber === pageCount) lastText = text;
          declaredLanguage ??= language;
        } catch {
          throwIfAborted(signal);
        } finally {
          page.cleanup();
        }
      }));
      completedPages += batch.length;
    }

    const summary = summarizePdfProfiles(pageProfiles);
    const { textCoverage, imageCoverage, kind, hasIllustrations } = summary;
    throwIfAborted(signal);
    onProgress?.("正在读取PDF书签");
    const outline = await abortable(readPdfOutline(doc), signal);
    const sourceDpis = pageProfiles.flatMap((profile) => profile.sourceDpi ? [profile.sourceDpi] : []);
    const recommendedOcrDpi = chooseOcrDpi(sourceDpis.length ? Math.max(...sourceDpis) : null, 12);

    const hasTrailingInfoPage =
      meaningfulLength(lastText) > 80 &&
      /document generated by/i.test(lastText) &&
      /pdf attachments|original file/i.test(lastText);

    let coverBlob: Blob | null = null;
    try {
      throwIfAborted(signal);
      onProgress?.("正在生成封面预览");
      const firstPage = await doc.getPage(1);
      try {
        const cover = await renderPdfPage(firstPage, { targetWidth: 420, quality: 0.84 });
        coverBlob = cover.blob;
        cover.canvas.width = 1;
        cover.canvas.height = 1;
      } finally {
        firstPage.cleanup();
      }
    } catch (error) {
      throwIfAborted(signal);
      coverBlob = null;
      void error;
    }

    throwIfAborted(signal);
    return {
      title: metadataTitle.trim() || titleFromFilename(file.name),
      author: metadataAuthor.trim(),
      pageCount,
      fileSize: file.size,
      kind,
      textCoverage,
      imageCoverage,
      detectedLanguage: kind === "scanned" && /[\u3400-\u9fff]/.test(file.name)
        ? "zh-CN"
        : detectLanguage(combinedText || file.name, declaredLanguage),
      hasVerticalText: summary.hasVerticalText,
      hasTrailingInfoPage,
      hasIllustrations,
      recommendedOcrDpi,
      estimatedBodyFontSize: bodyFontSize(sampledTextPages),
      pageProfiles,
      outline,
      coverBlob,
    };
  } finally {
    await task.destroy();
  }
}

function lineGeometry(
  line: AlgorithmLine,
  geometries: Array<{ item: PdfTextItem; corners: Quad }>,
  viewport: PageImageViewport,
  rawViewport: PageImageViewport,
): { corners: Quad; box: PdfFigureRegion["box"] } {
  const box = line.box;
  const tolerance = Math.max(0.002, line.fontSize / rawViewport.height * 0.6);
  const matching = geometries.filter(({ item, corners }) => {
    if (Boolean(isVerticalTextItem(item)) !== (line.writingMode === "vertical")) return false;
    const itemBox = quadBox(corners, rawViewport);
    const centerX = itemBox.x + itemBox.width / 2;
    const centerY = itemBox.y + itemBox.height / 2;
    return box && centerX >= box.x - tolerance && centerX <= box.x + box.width + tolerance
      && centerY >= box.y - tolerance && centerY <= box.y + box.height + tolerance;
  });
  if (matching.length) {
    const corners = matching.flatMap((entry) => entry.corners);
    // A line may contain many text items; its box is the bounds of all corners.
    const xs = corners.map((point) => point[0]);
    const ys = corners.map((point) => point[1]);
    const quad: Quad = [[Math.min(...xs), Math.min(...ys)], [Math.max(...xs), Math.min(...ys)], [Math.max(...xs), Math.max(...ys)], [Math.min(...xs), Math.max(...ys)]];
    return { corners: quad, box: quadBox(quad, viewport) };
  }
  const fallback = box ?? {
    x: clamp(line.x / rawViewport.width),
    y: clamp(1 - (line.y + line.fontSize) / rawViewport.height),
    width: clamp(line.width / rawViewport.width),
    height: clamp(line.fontSize / rawViewport.height),
  };
  const left = fallback.x * rawViewport.width;
  const right = (fallback.x + fallback.width) * rawViewport.width;
  const top = (1 - fallback.y - fallback.height) * rawViewport.height;
  const bottom = (1 - fallback.y) * rawViewport.height;
  const corners: Quad = [[left, bottom], [right, bottom], [right, top], [left, top]];
  return { corners, box: quadBox(corners, viewport) };
}

export async function extractPageLines(
  page: PDFPageProxy,
  pageNumber: number,
  signal?: AbortSignal,
  existingContent?: TextContent,
): Promise<PdfTextPage> {
  const content = existingContent ?? await withPdfTimeout(page.getTextContent(), PDF_OPERATION_TIMEOUT_MS, "PDF 文字提取超时", signal);
  const viewport = page.getViewport({ scale: 1 });
  const textViewport = page.getViewport({ scale: 1, rotation: 0 });
  const items: NativeTextItem[] = content.items.flatMap((item) => {
    if (!("str" in item)) return [];
    const native = nativeTextItem(item, content.styles[item.fontName]?.fontFamily ?? item.fontName);
    native.text = item.str.replace(/[\u0000]/g, "").trim();
    return [native];
  });
  const geometries = content.items.flatMap((item): Array<{ item: PdfTextItem; corners: Quad }> => {
    if (!("str" in item) || !item.str.trim()) return [];
    return [{ item, corners: textItemGeometry(item, textViewport).corners }];
  });
  const nativeLines = nativeLinesFromItems(items, textViewport.width, textViewport.height, pageNumber);
  const ordered = orderLinesGeometrically(nativeLines, textViewport.width, textViewport.height);
  const lines: PdfLine[] = withLineGaps(ordered).map((line) => {
    const geometry = lineGeometry(line, geometries, viewport, textViewport);
    const anchor = transformPoint(viewport.transform, line.x, line.y);
    return {
      text: line.text,
      x: anchor[0],
      y: anchor[1],
      width: line.width,
      fontSize: line.fontSize,
      fontFamily: line.fontFamily ?? "sans-serif",
      bold: Boolean(line.bold),
      gapAfter: line.gapAfter ?? 0,
      source: line.source,
      writingMode: line.writingMode,
      verticalColumn: line.verticalColumn,
      box: geometry.box,
      pageNumber: line.pageNumber,
      angle: ((line.angle ?? 0) + viewport.rotation + 540) % 360 - 180,
    };
  });
  const verticalLength = lines
    .filter((line) => line.writingMode === "vertical")
    .reduce((total, line) => total + meaningfulLength(line.text), 0);
  const totalLength = lines.reduce((total, line) => total + meaningfulLength(line.text), 0);
  return {
    pageNumber,
    width: viewport.width,
    height: viewport.height,
    lines,
    hasVerticalText: verticalLength >= Math.max(4, totalLength * 0.45),
  };
}

export function pageHasVerticalText(page: PdfTextPage): boolean {
  if (page.hasVerticalText) return true;
  const verticalLength = page.lines
    .filter((line) => line.writingMode === "vertical")
    .reduce((total, line) => total + meaningfulLength(line.text), 0);
  const totalLength = page.lines.reduce((total, line) => total + meaningfulLength(line.text), 0);
  return verticalLength >= 4 && verticalLength >= totalLength * 0.45;
}

export function horizontalizeVerticalPage(page: PdfTextPage): PdfTextPage {
  if (!pageHasVerticalText(page)) return page;
  const horizontal = page.lines.filter((line) => line.writingMode !== "vertical");
  const columns: PdfLine[][] = [];
  for (const line of page.lines.filter((entry) => entry.writingMode === "vertical").sort((a, b) => b.x - a.x || b.y - a.y)) {
    const column = columns.find((entries) => Math.abs(entries[0].x - line.x) <= Math.max(2, line.fontSize * 0.6));
    if (column) column.push(line);
    else columns.push([line]);
  }
  const verticalLines = columns.flatMap((column, columnIndex) => {
    column.sort((a, b) => b.y - a.y || a.x - b.x);
    return column.map((line, index) => ({
      ...line,
      writingMode: "horizontal" as const,
      verticalColumn: columnIndex,
      gapAfter: index === column.length - 1 ? Math.max(line.fontSize, page.height * 0.012) : 0,
    }));
  });
  const verticalTop = Math.max(...page.lines.filter((line) => line.writingMode === "vertical").map((line) => line.y), 0);
  const leadingHorizontal = horizontal.filter((line) => line.y >= verticalTop - line.fontSize).sort((a, b) => b.y - a.y);
  const trailingHorizontal = horizontal.filter((line) => line.y < verticalTop - line.fontSize).sort((a, b) => b.y - a.y);
  return { ...page, lines: [...leadingHorizontal, ...verticalLines, ...trailingHorizontal], hasVerticalText: true };
}

export async function extractTextPages(
  doc: PDFDocumentProxy,
  onPage: (page: number, total: number) => void,
  signal?: AbortSignal,
): Promise<PdfTextPage[]> {
  const pages: PdfTextPage[] = [];
  for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber += 1) {
    throwIfAborted(signal);
    const page = await doc.getPage(pageNumber);
    try {
      pages.push(await extractPageLines(page, pageNumber, signal));
    } finally {
      page.cleanup();
    }
    onPage(pageNumber, doc.numPages);
  }
  return pages;
}

export function isChapterHeading(line: PdfLine, bodySize: number): boolean {
  if (line.headingLevel !== undefined) return line.headingLevel > 0;
  return isHeadingLineAlgorithm(line, bodySize);
}

export function bodyFontSize(pages: PdfTextPage[]): number {
  const weighted = pages
    .flatMap((page) => page.lines)
    .filter((line) => line.text.trim().length > 0)
    .sort((a, b) => a.fontSize - b.fontSize);
  if (!weighted.length) return 12;
  const total = weighted.reduce((sum, line) => sum + line.text.length, 0);
  let running = 0;
  for (const line of weighted) {
    running += line.text.length;
    if (running >= total / 2) return line.fontSize;
  }
  return weighted[weighted.length - 1].fontSize;
}

export function linesToParagraphs(lines: PdfLine[], bodySize: number): string[] {
  return linesToParagraphsAlgorithm(lines, bodySize);
}
