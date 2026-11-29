import {
  GlobalWorkerOptions,
  OPS,
  getDocument,
  type PDFDocumentLoadingTask,
  type PDFDocumentProxy,
  type PDFPageProxy,
} from "pdfjs-dist";
import type { TextContent } from "pdfjs-dist/types/src/display/api";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import type { PdfAnalysis, PdfKind } from "../types";

GlobalWorkerOptions.workerSrc = workerUrl;

const pdfAssetRoot = new URL("pdfjs/", document.baseURI).href;

export interface PdfLine {
  text: string;
  x: number;
  y: number;
  width: number;
  fontSize: number;
  fontFamily: string;
  bold: boolean;
  gapAfter: number;
  layoutTitle?: boolean;
  source?: "native" | "ocr" | "fallback";
  writingMode?: "horizontal" | "vertical";
  verticalColumn?: number;
  box?: { x: number; y: number; width: number; height: number };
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
  return getDocument({
    data,
    cMapUrl: `${pdfAssetRoot}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${pdfAssetRoot}standard_fonts/`,
    wasmUrl: `${pdfAssetRoot}wasm/`,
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

export function meaningfulLength(text: string): number {
  return text.replace(/[\s\u0000\u00ad]/g, "").length;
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

function isVerticalTextItem(item: { dir: string; transform: number[] }): boolean {
  const [a, b, c, d] = item.transform;
  return item.dir === "ttb" || (Math.abs(b) > Math.abs(a) && Math.abs(c) > Math.abs(d) && b < 0);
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

export async function analyzePdf(
  file: File,
  onProgress?: (message: string) => void,
): Promise<PdfAnalysis> {
  const task = await createPdfTask(file);
  try {
    const doc = await task.promise;
    const pageCount = doc.numPages;
    const samplePages = Array.from(
      new Set(
        [1, 2, 3, 5, 10, Math.ceil(pageCount / 4), Math.ceil(pageCount / 2), Math.ceil((pageCount * 3) / 4), pageCount]
          .filter((page) => page >= 1 && page <= pageCount),
      ),
    );

    let textPages = 0;
    let imagePages = 0;
    let combinedText = "";
    let verticalTextLength = 0;
    let sampledTextLength = 0;
    let declaredLanguage: string | null = null;
    let metadataTitle = "";
    let metadataAuthor = "";

    try {
      const metadata = await doc.getMetadata();
      const info = metadata.info as { Title?: string; Author?: string } | undefined;
      metadataTitle = info?.Title ?? "";
      metadataAuthor = info?.Author ?? "";
    } catch {
      // Some valid PDFs expose no document metadata.
    }

    for (const [index, pageNumber] of samplePages.entries()) {
      onProgress?.(`正在检查第 ${pageNumber} / ${pageCount} 页`);
      const page = await doc.getPage(pageNumber);
      try {
        const content = await page.getTextContent();
        const textItems = content.items.filter(
          (item): item is Extract<TextContent["items"][number], { str: string }> => "str" in item,
        );
        const text = textItems.map((item) => item.str).join("\n");
        const textLength = meaningfulLength(text);
        sampledTextLength += textLength;
        verticalTextLength += textItems.reduce(
          (total, item) => total + (isVerticalTextItem(item) ? meaningfulLength(item.str) : 0),
          0,
        );
        let hasImage = false;
        try {
          const operators = await page.getOperatorList();
          hasImage = operators.fnArray.some((operation) =>
            operation === OPS.paintImageXObject
            || operation === OPS.paintInlineImageXObject
            || operation === OPS.paintImageMaskXObject,
          );
        } catch {
          hasImage = false;
        }
        if (textLength >= 24 || (textLength >= 12 && !hasImage)) textPages += 1;
        if (hasImage) imagePages += 1;
        combinedText = `${combinedText}\n${text}`;
        declaredLanguage ??= content.lang;
      } finally {
        page.cleanup();
      }
      if (index < samplePages.length - 1) await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }

    const textCoverage = textPages / samplePages.length;
    const imageCoverage = imagePages / samplePages.length;
    const kind = classifyPdfKind(textCoverage, imageCoverage);

    const lastPage = await doc.getPage(pageCount);
    let lastText = "";
    try {
      const lastContent = await lastPage.getTextContent();
      lastText = lastContent.items
        .filter((item): item is Extract<TextContent["items"][number], { str: string }> => "str" in item)
        .map((item) => item.str)
        .join("\n");
    } finally {
      lastPage.cleanup();
    }
    const hasTrailingInfoPage =
      meaningfulLength(lastText) > 80 &&
      /document generated by/i.test(lastText) &&
      /pdf attachments|original file/i.test(lastText);

    let coverBlob: Blob | null = null;
    try {
      const firstPage = await doc.getPage(1);
      try {
        const cover = await renderPdfPage(firstPage, { targetWidth: 420, quality: 0.84 });
        coverBlob = cover.blob;
        cover.canvas.width = 1;
        cover.canvas.height = 1;
      } finally {
        firstPage.cleanup();
      }
    } catch {
      coverBlob = null;
    }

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
      hasVerticalText: sampledTextLength >= 24 && verticalTextLength / sampledTextLength >= 0.35,
      hasTrailingInfoPage,
      coverBlob,
    };
  } finally {
    await task.destroy();
  }
}

function appendText(previous: string, next: string): string {
  if (!previous) return next;
  if (/\s$/.test(previous) || /^\s/.test(next)) return previous + next;
  if (/[\u3400-\u9fff\u3040-\u30ff가-힣]$/.test(previous)) return previous + next;
  if (/[A-Za-z0-9,.;:!?]$/.test(previous) && /^[A-Za-z0-9]/.test(next)) return `${previous} ${next}`;
  return previous + next;
}

type RawPdfLine = Omit<PdfLine, "gapAfter"> & { hasEOL: boolean; rawHeight: number };

export async function extractPageLines(page: PDFPageProxy, pageNumber: number): Promise<PdfTextPage> {
  const content = await page.getTextContent();
  const viewport = page.getViewport({ scale: 1 });
  const rawLines: RawPdfLine[] = [];
  const verticalItems: RawPdfLine[] = [];
  let current: RawPdfLine | null = null;

  for (const item of content.items) {
    if (!("str" in item)) continue;
    const text = item.str.replace(/[\u0000]/g, "").trimEnd();
    if (!text.trim()) continue;

    const vertical = isVerticalTextItem(item);
    const fontSize = Math.max(1, vertical ? item.height : Math.hypot(item.transform[2] ?? 0, item.transform[3] ?? 0));
    const x = item.transform[4] ?? 0;
    const y = item.transform[5] ?? 0;
    const fontFamily = content.styles[item.fontName]?.fontFamily ?? item.fontName;
    const bold = /bold|black|heavy|semibold/i.test(fontFamily);
    if (vertical) {
      verticalItems.push({
        text: text.trimStart(), x, y, width: Math.max(item.width, fontSize), fontSize, fontFamily, bold,
        hasEOL: item.hasEOL, rawHeight: item.dir === "ttb" ? Math.max(item.height, fontSize) : Math.max(item.width, fontSize), source: "native", writingMode: "vertical",
      });
      current = null;
      continue;
    }

    const sameLine =
      current &&
      current.writingMode !== "vertical" &&
      !current.hasEOL &&
      Math.abs(current.y - y) < Math.max(1.5, fontSize * 0.45);

    if (sameLine && current) {
      current.text = appendText(current.text, text.trimStart());
      current.width += item.width;
      current.rawHeight = Math.max(current.rawHeight, item.height);
      current.fontSize = Math.max(current.fontSize, fontSize);
      current.bold ||= bold;
    } else {
      current = {
        text: text.trimStart(), x, y, width: item.width, fontSize, fontFamily, bold,
        hasEOL: item.hasEOL, rawHeight: Math.max(item.height, fontSize), source: "native", writingMode: "horizontal",
      };
      rawLines.push(current);
    }
  }

  const columns: RawPdfLine[][] = [];
  for (const item of verticalItems.sort((a, b) => b.x - a.x || b.y - a.y)) {
    const column = columns.find((entries) => Math.abs(entries[0].x - item.x) <= Math.max(2, item.fontSize * 0.6));
    if (column) column.push(item);
    else columns.push([item]);
  }
  for (const [columnIndex, column] of columns.entries()) {
    column.sort((a, b) => b.y - a.y || a.x - b.x);
    const fontSize = Math.max(...column.map((line) => line.fontSize));
    rawLines.push({
      text: column.map((line) => line.text).join(""),
      x: column.reduce((sum, line) => sum + line.x, 0) / column.length,
      y: Math.max(...column.map((line) => line.y)),
      width: fontSize,
      fontSize,
      fontFamily: column[0].fontFamily,
      bold: column.some((line) => line.bold),
      hasEOL: true,
      rawHeight: Math.max(...column.map((line) => line.y + line.rawHeight)) - Math.min(...column.map((line) => line.y)),
      source: "native",
      writingMode: "vertical",
      verticalColumn: columnIndex,
    });
  }

  const lines = rawLines.map((line, index): PdfLine => {
    const next = rawLines[index + 1];
    const lineWidth = line.writingMode === "vertical" ? line.fontSize : Math.max(line.width, line.fontSize * 0.5);
    const boxHeight = line.rawHeight || line.fontSize * 1.1;
    return {
      text: line.text,
      x: line.x,
      y: line.y,
      width: line.width,
      fontSize: line.fontSize,
      fontFamily: line.fontFamily,
      bold: line.bold,
      gapAfter: next ? Math.max(0, line.y - next.y - line.fontSize) : 0,
      source: line.source,
      writingMode: line.writingMode,
      verticalColumn: line.verticalColumn,
      box: {
        x: Math.min(1, Math.max(0, line.x / viewport.width)),
        y: line.writingMode === "vertical"
          ? Math.min(1, Math.max(0, 1 - line.y / viewport.height))
          : Math.min(1, Math.max(0, 1 - (line.y + boxHeight) / viewport.height)),
        width: Math.min(1, lineWidth / viewport.width),
        height: Math.min(1, boxHeight / viewport.height),
      },
    };
  });

  const verticalLength = lines
    .filter((line) => line.writingMode === "vertical")
    .reduce((total, line) => total + meaningfulLength(line.text), 0);
  const totalLength = lines.reduce((total, line) => total + meaningfulLength(line.text), 0);
  const hasVerticalText = columns.length > 0 && verticalLength >= Math.max(4, totalLength * 0.5);
  if (hasVerticalText) {
    const verticalTop = Math.max(...lines.filter((line) => line.writingMode === "vertical").map((line) => line.y), 0);
    const horizontal = lines.filter((line) => line.writingMode !== "vertical");
    const leading = horizontal.filter((line) => line.y >= verticalTop - line.fontSize).sort((a, b) => b.y - a.y);
    const trailing = horizontal.filter((line) => line.y < verticalTop - line.fontSize).sort((a, b) => b.y - a.y);
    lines.splice(0, lines.length, ...leading, ...lines.filter((line) => line.writingMode === "vertical"), ...trailing);
  }
  return {
    pageNumber,
    width: viewport.width,
    height: viewport.height,
    lines,
    hasVerticalText,
  };
}

export function pageHasVerticalText(page: PdfTextPage): boolean {
  if (page.hasVerticalText) return true;
  const vertical = page.lines.filter((line) => line.writingMode === "vertical");
  const verticalLength = vertical.reduce((total, line) => total + meaningfulLength(line.text), 0);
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
    pages.push(await extractPageLines(page, pageNumber));
    page.cleanup();
    onPage(pageNumber, doc.numPages);
  }
  return pages;
}

export function isChapterHeading(line: PdfLine, bodySize: number): boolean {
  const text = line.text.trim();
  if (!text || text.length > 90) return false;
  if (line.layoutTitle) return true;
  const explicit =
    /^(第\s*[0-9零〇一二三四五六七八九十百千万两]+\s*[章节卷部篇集]|chapter\s+([0-9]+|[ivxlcdm]+|one|two|three|four|five|six|seven|eight|nine|ten)\b|contents?\b|序言|序\s*$|前言|引言|楔子|尾声|后记|参考文献|索引)/i.test(text);
  return explicit || (text.length <= 45 && (line.fontSize >= bodySize * 1.28 || line.bold));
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
  const paragraphs: string[] = [];
  let buffer = "";

  const flush = () => {
    const value = buffer.trim();
    if (value) paragraphs.push(value);
    buffer = "";
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const text = line.text.trim();
    if (!text) continue;
    const previous = lines[index - 1];
    const pageBreak = previous && previous.gapAfter > bodySize * 5;
    const indented = line.x > (previous?.x ?? 0) + bodySize * 0.8;
    const paragraphGap = line.gapAfter > bodySize * 0.55;
    const sentenceBreak = buffer && /[。！？!?…]["'”’）)]?$/.test(buffer);

    if (buffer && (pageBreak || indented || (paragraphGap && sentenceBreak))) flush();
    buffer = appendText(buffer, text);
    if (paragraphGap && sentenceBreak) flush();
  }
  flush();
  return paragraphs;
}
