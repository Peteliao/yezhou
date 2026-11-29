import JSZip from "jszip";
import type { PDFDocumentProxy } from "pdfjs-dist";
import type {
  ConversionProgress,
  ConversionResult,
  ConversionSettings,
  EbookFormat,
  PdfAnalysis,
  TocEntry,
} from "../types";
import {
  abortable,
  bodyFontSize,
  createPdfTask,
  extractPageLines,
  extractTextPages,
  horizontalizeVerticalPage,
  isChapterHeading,
  linesToParagraphs,
  meaningfulLength,
  pageHasVerticalText,
  renderPdfPageCanvas,
  throwIfAborted,
  type PdfLine,
  type PdfTextPage,
} from "./pdf";
import {
  createLayoutDetector,
  detectLayoutPage,
  disposeLayoutDetector,
  extractLayoutAwareTextPages,
  orderLinesByLayout,
  planPageLayout,
  type LayoutBlock,
  type LayoutPlan,
  type LayoutRegion,
} from "./layout";
import type { PageOcrEngine } from "./ocr";
import { convertedLanguage, createScriptConverter, type ScriptConverter } from "./script";
import { EBOOK_FORMATS, convertEpubToFormat } from "./ebook-formats";

type OcrModule = typeof import("./ocr");

interface Chapter {
  title: string;
  pageNumber: number;
  file: string;
  lines: PdfLine[];
}

interface BookResult {
  entries: TocEntry[];
  manifest: string;
  spine: string;
  warnings: string[];
  mode: "reflow" | "image" | "mixed";
  pageCount: number;
  coverImage?: { file: string; blob: Blob } | null;
}

interface FigureAsset {
  file: string;
  blob: Blob;
  caption: string;
}

const XML_DECLARATION = '<?xml version="1.0" encoding="utf-8"?>';
const EPUB_NS = "http://www.idpf.org/2007/ops";
const XHTML_NS = "http://www.w3.org/1999/xhtml";
const OCR_INFERENCE_TIMEOUT_MS = 60_000;
const OCR_INITIALIZATION_TIMEOUT_MS = 60_000;

function cleanXml(value: string): string {
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
}

export function escapeXml(value: string): string {
  return cleanXml(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function safeFilename(title: string, extension = EBOOK_FORMATS.epub.extension): string {
  const name = cleanXml(title)
    .replace(/[\\/:*?"<>|]/g, "-")
    .replace(/\s+/g, " ")
    .replace(/[. ]+$/g, "")
    .slice(0, 90)
    .trim();
  return `${name || "converted-book"}${extension}`;
}

function chapterTitle(start: number, end: number): string {
  return start === end ? `第 ${start} 页` : `第 ${start}–${end} 页`;
}

function splitTextIntoChapters(pages: PdfTextPage[]): Chapter[] {
  const chapters: Chapter[] = [];
  const fontSize = bodyFontSize(pages);
  let current: Chapter | null = null;

  const flush = () => {
    if (current && current.lines.some((line) => line.text.trim())) chapters.push(current);
    current = null;
  };

  for (const page of pages) {
    for (const line of page.lines) {
      if (isChapterHeading(line, fontSize)) {
        flush();
        current = { title: line.text.trim(), pageNumber: page.pageNumber, file: "", lines: [] };
      } else {
        current ??= { title: chapterTitle(page.pageNumber, page.pageNumber), pageNumber: page.pageNumber, file: "", lines: [] };
        current.lines.push(line);
      }
    }
  }
  flush();

  if (chapters.length <= 1) {
    const chunks: Chapter[] = [];
    const chunkSize = 12;
    for (let index = 0; index < pages.length; index += chunkSize) {
      const group = pages.slice(index, index + chunkSize);
      chunks.push({
        title: chapterTitle(group[0].pageNumber, group[group.length - 1].pageNumber),
        pageNumber: group[0].pageNumber,
        file: "",
        lines: group.flatMap((page) => page.lines),
      });
    }
    return chunks.map((chapter, index) => ({ ...chapter, file: `text/chapter-${String(index + 1).padStart(4, "0")}.xhtml` }));
  }

  return chapters.map((chapter, index) => ({ ...chapter, file: `text/chapter-${String(index + 1).padStart(4, "0")}.xhtml` }));
}

function textChapterXhtml(title: string, chapter: Chapter, bodySize: number, language: string): string {
  const paragraphs = linesToParagraphs(chapter.lines, bodySize)
    .map((paragraph) => `<p>${escapeXml(paragraph)}</p>`)
    .join("\n");
  return `${XML_DECLARATION}
<html xmlns="${XHTML_NS}" xmlns:epub="${EPUB_NS}" xml:lang="${escapeXml(language)}">
<head><meta charset="utf-8" /><title>${escapeXml(title)}</title><link rel="stylesheet" type="text/css" href="../styles/book.css" /></head>
<body>
  <section class="chapter" data-source-page="${chapter.pageNumber}">
    <h1>${escapeXml(chapter.title)}</h1>
    ${paragraphs}
  </section>
</body>
</html>`;
}

function textLinesToHtml(lines: PdfLine[], bodySize: number): string {
  const output: string[] = [];
  let paragraphLines: PdfLine[] = [];
  const flush = () => {
    if (!paragraphLines.length) return;
    output.push(...linesToParagraphs(paragraphLines, bodySize).map((paragraph) => `<p>${escapeXml(paragraph)}</p>`));
    paragraphLines = [];
  };
  for (const line of lines) {
    if (!line.text.trim()) continue;
    if (isChapterHeading(line, bodySize)) {
      flush();
      output.push(`<h2>${escapeXml(line.text.trim())}</h2>`);
    } else {
      paragraphLines.push(line);
    }
  }
  flush();
  return output.join("\n");
}

function reflowPageXhtml(
  title: string,
  pageNumber: number,
  blocks: LayoutBlock[],
  figures: FigureAsset[],
  bodySize: number,
  language: string,
): string {
  let figureIndex = 0;
  const content = blocks.map((block) => {
    if (block.kind === "text") return textLinesToHtml(block.lines, bodySize);
    const figure = figures[figureIndex++];
    if (!figure) return "";
    const caption = figure.caption ? `<figcaption>${escapeXml(figure.caption)}</figcaption>` : "";
    return `<figure><img src="../${figure.file}" alt="第 ${pageNumber} 页插图" />${caption}</figure>`;
  }).join("\n");
  return `${XML_DECLARATION}
<html xmlns="${XHTML_NS}" xmlns:epub="${EPUB_NS}" xml:lang="${escapeXml(language)}">
<head><meta charset="utf-8" /><title>${escapeXml(title)} · 第 ${pageNumber} 页</title><link rel="stylesheet" type="text/css" href="../styles/book.css" /></head>
<body>
  <section class="reflow-page" data-source-page="${pageNumber}">${content}</section>
</body>
</html>`;
}

function imagePageXhtml(title: string, pageNumber: number, width: number, height: number, lines: PdfLine[], language: string, vertical = false): string {
  const paragraphs = lines
    .map((line) => line.text.trim())
    .filter(Boolean)
    .map((line) => `<p>${escapeXml(line)}</p>`)
    .join("\n");
  return `${XML_DECLARATION}
<html xmlns="${XHTML_NS}" xmlns:epub="${EPUB_NS}" xml:lang="${escapeXml(language)}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=${Math.round(width)}, height=${Math.round(height)}, initial-scale=1" />
  <title>${escapeXml(title)} · 第 ${pageNumber} 页</title>
  <link rel="stylesheet" type="text/css" href="../styles/book.css" />
</head>
<body>
  <div class="page">
    <img src="../images/page-${String(pageNumber).padStart(4, "0")}.jpg" alt="第 ${pageNumber} 页" />
    ${paragraphs ? `<div class="ocr-text${vertical ? " vertical-text" : ""}">${paragraphs}</div>` : ""}
  </div>
</body>
</html>`;
}

const TEXT_CSS = `@charset "UTF-8";
:root { color-scheme: light; }
body { margin: 5%; font-family: "Noto Serif SC", "Songti SC", "STSong", Georgia, serif; line-height: 1.9; color: #252820; background: #fffef9; }
h1 { font-size: 1.55em; line-height: 1.35; margin: 1.8em 0 1.2em; font-weight: 600; text-align: center; }
h2 { font-size: 1.2em; line-height: 1.45; margin: 1.4em 0 .8em; font-weight: 600; }
p { margin: 0 0 .85em; text-indent: 2em; orphans: 3; widows: 3; }
.chapter { break-before: page; }
.reflow-page { break-before: page; }
a { color: #2f5d46; }`;

const IMAGE_CSS = `@charset "UTF-8";
html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: #fff; }
.page { position: relative; width: 100%; height: 100%; overflow: hidden; }
.page img { display: block; width: 100%; height: 100%; object-fit: contain; }
.cover { display: flex; align-items: center; justify-content: center; height: 100%; background: #f4f2e9; }
.cover img { width: 100%; height: 100%; object-fit: contain; }
.cover-title { position: absolute; left: 8%; right: 8%; bottom: 8%; text-align: center; font: 600 5vh Georgia, serif; color: #2f5d46; }
.ocr-text { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: normal; border: 0; }
.vertical-text { writing-mode: vertical-rl; text-orientation: upright; }`;

const FIGURE_CSS = `figure { margin: 1.3em auto; text-align: center; break-inside: avoid; }
figure img { display: block; max-width: 100%; max-height: 78vh; margin: 0 auto; }
figcaption { margin-top: .5em; color: #65705f; font-size: .86em; line-height: 1.5; text-indent: 0; }`;

const BOOK_CSS = `${TEXT_CSS}\n${IMAGE_CSS}\n${FIGURE_CSS}`;

function navigationXhtml(entries: TocEntry[], includeCover: boolean, language: string): string {
  const coverItem = includeCover ? '<li><a href="cover.xhtml">封面</a></li>' : "";
  const items = entries
    .map((entry) => `<li><a href="${escapeXml(entry.file)}">${escapeXml(entry.title)}</a></li>`)
    .join("\n");
  return `${XML_DECLARATION}
<html xmlns="${XHTML_NS}" xmlns:epub="${EPUB_NS}" xml:lang="${escapeXml(language)}">
<head><meta charset="utf-8" /><title>目录</title><link rel="stylesheet" type="text/css" href="styles/book.css" /></head>
<body>
  <nav epub:type="toc" id="toc"><h1>目录</h1><ol>${coverItem}${items}</ol></nav>
  ${includeCover ? '<nav epub:type="landmarks" hidden="hidden"><ol><li><a epub:type="cover" href="cover.xhtml">封面</a></li></ol></nav>' : ""}
</body>
</html>`;
}

function ncxDocument(identifier: string, title: string, entries: TocEntry[]): string {
  const points = entries
    .map((entry, index) => `<navPoint id="navpoint-${index + 1}" playOrder="${index + 1}"><navLabel><text>${escapeXml(entry.title)}</text></navLabel><content src="${escapeXml(entry.file)}" /></navPoint>`)
    .join("\n");
  return `${XML_DECLARATION}
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head><meta name="dtb:uid" content="${escapeXml(identifier)}" /><meta name="dtb:depth" content="1" /><meta name="dtb:totalPageCount" content="0" /><meta name="dtb:maxPageNumber" content="0" /></head>
  <docTitle><text>${escapeXml(title)}</text></docTitle>
  <navMap>${points}</navMap>
</ncx>`;
}

function coverXhtml(title: string, author: string, imageFile: string | null, language: string): string {
  const image = imageFile
    ? `<img src="${escapeXml(imageFile)}" alt="封面" />`
    : "";
  const caption = author ? `${escapeXml(title)}<br />${escapeXml(author)}` : escapeXml(title);
  return `${XML_DECLARATION}
<html xmlns="${XHTML_NS}" xmlns:epub="${EPUB_NS}" xml:lang="${escapeXml(language)}">
<head><meta charset="utf-8" /><meta name="viewport" content="width=1200, height=1600, initial-scale=1" /><title>封面</title><link rel="stylesheet" type="text/css" href="styles/book.css" /></head>
<body><section class="cover">${image}${imageFile ? "" : `<h1 class="cover-title">${caption}</h1>`}</section></body>
</html>`;
}

function opfDocument(
  identifier: string,
  title: string,
  author: string,
  language: string,
  modified: string,
  manifest: string,
  spine: string,
  imageMode: boolean,
  includeCover: boolean,
  coverHref: string | null,
  originalFilename: string,
): string {
  const coverManifest = coverHref ? `<item id="cover-image" href="${escapeXml(coverHref)}" media-type="image/jpeg" properties="cover-image" />` : "";
  const coverSpine = includeCover ? '<itemref idref="cover" properties="rendition:layout-pre-paginated" />' : "";
  const fixedLayout = `<meta property="rendition:layout">${imageMode ? "pre-paginated" : "reflowable"}</meta>`;
  const coverMeta = coverHref ? '<meta name="cover" content="cover-image" />' : "";

  return `${XML_DECLARATION}
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book-id" xml:lang="${escapeXml(language)}" prefix="rendition: http://www.idpf.org/vocab/rendition/#">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="book-id">${escapeXml(identifier)}</dc:identifier>
    <dc:title>${escapeXml(title)}</dc:title>
    <dc:creator>${escapeXml(author || "未知作者")}</dc:creator>
    <dc:language>${escapeXml(language)}</dc:language>
    <dc:source>${escapeXml(originalFilename)}</dc:source>
    <meta property="dcterms:modified">${modified}</meta>
    ${fixedLayout}
    ${coverMeta}
  </metadata>
  <manifest>
    ${coverManifest}
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav" />
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml" />
    <item id="css" href="styles/book.css" media-type="text/css" />
    ${includeCover ? '<item id="cover" href="cover.xhtml" media-type="application/xhtml+xml" />' : ""}
    ${manifest}
  </manifest>
  <spine toc="ncx">
    ${coverSpine}
    <itemref idref="nav" linear="no" />
    ${spine}
  </spine>
</package>`;
}

async function addTextBook(
  zip: JSZip,
  doc: PDFDocumentProxy,
  settings: ConversionSettings,
  analysis: PdfAnalysis,
  onProgress: (progress: ConversionProgress) => void,
  signal?: AbortSignal,
  convertScript: ScriptConverter = (text) => text,
): Promise<BookResult> {
  const warnings: string[] = [];
  onProgress({
    stage: "processing",
    percent: settings.layoutAnalysis ? 2 : 8,
    currentPage: 0,
    totalPages: doc.numPages,
    message: settings.layoutAnalysis ? "正在准备版面分析" : "正在提取文字与段落",
  });
  const reportPage = (currentPage: number, totalPages: number) => onProgress({
    stage: "processing",
    percent: 8 + (currentPage / totalPages) * 55,
    currentPage,
    totalPages,
    message: "正在分析文字与章节",
  });
  let pages: PdfTextPage[];
  if (settings.layoutAnalysis) {
    const extracted = await extractLayoutAwareTextPages(doc, reportPage, onProgress, signal);
    pages = extracted.pages;
    warnings.push(...extracted.warnings);
  } else {
    pages = await extractTextPages(doc, reportPage, signal);
  }
  if (settings.removeTrailingInfo && analysis.hasTrailingInfoPage) pages = pages.slice(0, -1);
  pages = pages.map((page) => {
    const normalized = settings.verticalMode === "horizontal" ? horizontalizeVerticalPage(page) : page;
    return {
      ...normalized,
      lines: normalized.lines.map((line) => ({ ...line, text: convertScript(line.text) })),
    };
  });
  const bodySize = bodyFontSize(pages);
  const chapters = splitTextIntoChapters(pages);
  const entries = chapters.map((chapter) => ({ title: chapter.title, page: chapter.pageNumber, file: chapter.file }));

  for (const [index, chapter] of chapters.entries()) {
    throwIfAborted(signal);
    zip.file(`OEBPS/${chapter.file}`, textChapterXhtml(settings.title, chapter, bodySize, settings.language), { compression: "DEFLATE" });
    onProgress({ stage: "processing", percent: 68 + ((index + 1) / chapters.length) * 17, currentPage: chapter.pageNumber, totalPages: pages.length, message: "正在生成 EPUB 章节" });
  }

  const manifest = entries.map((_, index) => `<item id="chapter-${index + 1}" href="text/chapter-${String(index + 1).padStart(4, "0")}.xhtml" media-type="application/xhtml+xml" />`).join("\n");
  const spine = entries.map((_, index) => `<itemref idref="chapter-${index + 1}" />`).join("\n");
  return { entries, manifest, spine, warnings, mode: "reflow", pageCount: pages.length };
}

function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => blob ? resolve(blob) : reject(new Error("图像编码失败")),
      type,
      quality,
    );
  });
}

async function cropFigure(
  canvas: HTMLCanvasElement,
  region: LayoutRegion,
  pageNumber: number,
  index: number,
  caption: string,
): Promise<FigureAsset> {
  const padding = 0.012;
  const left = Math.max(0, region.x - padding);
  const right = Math.min(1, region.x + region.width + padding);
  const top = Math.max(0, 1 - region.y - region.height - padding);
  const bottom = Math.min(1, 1 - region.y + padding);
  const sx = Math.floor(left * canvas.width);
  const sy = Math.floor(top * canvas.height);
  const sw = Math.max(1, Math.ceil((right - left) * canvas.width));
  const sh = Math.max(1, Math.ceil((bottom - top) * canvas.height));
  const crop = document.createElement("canvas");
  crop.width = sw;
  crop.height = sh;
  const context = crop.getContext("2d");
  if (!context) throw new Error("浏览器无法创建插图画布");
  context.drawImage(canvas, sx, sy, sw, sh, 0, 0, sw, sh);
  try {
    const blob = await canvasToBlob(crop, "image/png");
    return {
      file: `images/page-${String(pageNumber).padStart(4, "0")}-figure-${String(index + 1).padStart(2, "0")}.png`,
      blob,
      caption,
    };
  } finally {
    crop.width = 1;
    crop.height = 1;
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

async function withTimeout<T>(promise: Promise<T>, milliseconds: number, message: string): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error(message)), milliseconds);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

async function mergePaddleLines(native: PdfLine[], ocr: PdfLine[]): Promise<PdfLine[]> {
  const { mergeNativeAndOcrLines } = await import("./ocr");
  return mergeNativeAndOcrLines(native, ocr);
}

async function addHybridBook(
  zip: JSZip,
  doc: PDFDocumentProxy,
  settings: ConversionSettings,
  analysis: PdfAnalysis,
  onProgress: (progress: ConversionProgress) => void,
  signal?: AbortSignal,
  convertScript: ScriptConverter = (text) => text,
  onVerticalDetected?: (pageNumber: number) => Promise<"preserve" | "horizontal">,
): Promise<BookResult> {
  const warnings: string[] = [];
  const totalPages = doc.numPages - (settings.removeTrailingInfo && analysis.hasTrailingInfoPage ? 1 : 0);
  if (totalPages <= 0) throw new Error("PDF 中没有可转换的内容");
  const pageEntries: TocEntry[] = [];
  const manifest: string[] = [];
  const spine: string[] = [];
  let detector: Awaited<ReturnType<typeof createLayoutDetector>> | null = null;
  let ocrModule: OcrModule | null = null;
  let ocrEngine: PageOcrEngine | null = null;
  let layoutFailed = false;
  let layoutFallbackAttempted = false;
  let ocrFailed = false;
  let layoutWarningAdded = false;
  let ocrWarningAdded = false;
  let hasReflow = false;
  let hasImage = false;
  let coverImage: BookResult["coverImage"] = null;

  onProgress({ stage: "preparing", percent: 2, currentPage: 0, totalPages, message: "正在准备智能排版" });

  const ensureLayout = async () => {
    if (detector || layoutFailed || !settings.layoutAnalysis) return detector;
    try {
      detector = await createLayoutDetector(onProgress, totalPages, signal);
      return detector;
    } catch (error) {
      throwIfAborted(signal);
      if (isAbortError(error)) throw error;
      if (!layoutFallbackAttempted && "gpu" in navigator) {
        layoutFallbackAttempted = true;
        onProgress({
          stage: "preparing",
          percent: 8,
          currentPage: 0,
          totalPages,
          message: "WebGPU 版面分析启动失败，正在切换 WASM",
        });
        try {
          detector = await createLayoutDetector(onProgress, totalPages, signal, "wasm");
          return detector;
        } catch (fallbackError) {
          throwIfAborted(signal);
          if (isAbortError(fallbackError)) throw fallbackError;
        }
      }
      layoutFailed = true;
      if (!layoutWarningAdded) {
        warnings.push("版面分析未能完成，复杂页面将保留原版，文字页按基础方式重排。");
        layoutWarningAdded = true;
      }
      return null;
    }
  };

  const ensureOcr = async () => {
    if (ocrEngine || ocrFailed || !settings.ocr) return ocrEngine;
    try {
      const module = ocrModule ?? await import("./ocr");
      ocrModule = module;
      ocrEngine = await abortable(withTimeout(
        module.createPaddleOcrEngine(settings, (modelProgress) => {
          const message = modelProgress.cached
            ? "正在使用缓存的飞桨 OCR 模型"
            : modelProgress.totalBytes > 0
              ? `正在下载飞桨 OCR 模型 · ${Math.min(100, Math.round(modelProgress.loadedBytes / modelProgress.totalBytes * 100))}%`
              : "正在下载飞桨 OCR 模型";
          onProgress({ stage: "preparing", percent: 3, currentPage: 0, totalPages, message });
        }, signal),
        OCR_INITIALIZATION_TIMEOUT_MS,
        "飞桨 OCR 初始化超时",
      ), signal);
      onProgress({ stage: "preparing", percent: 15, currentPage: 0, totalPages, message: "飞桨 OCR 引擎已就绪" });
      return ocrEngine;
    } catch (error) {
      throwIfAborted(signal);
      if (isAbortError(error)) throw error;
      try {
        const module = ocrModule ?? await import("./ocr");
        ocrModule = module;
        ocrEngine = await abortable(withTimeout(
          module.createTesseractOcrEngine(settings, (message) => {
            onProgress({ stage: "preparing", percent: 3, currentPage: 0, totalPages, message });
          }, signal),
          OCR_INITIALIZATION_TIMEOUT_MS,
          "兼容 OCR 初始化超时",
        ), signal);
        if (!ocrWarningAdded) {
          warnings.push("飞桨 OCR 加载失败，已改用 Tesseract 兼容识别。");
          ocrWarningAdded = true;
        }
        return ocrEngine;
      } catch (fallbackError) {
        throwIfAborted(signal);
        if (isAbortError(fallbackError)) throw fallbackError;
        ocrFailed = true;
        if (!ocrWarningAdded) {
          warnings.push("OCR 模型加载失败，已保留原始页面图像。请检查网络后重试。");
          ocrWarningAdded = true;
        }
        return null;
      }
    }
  };

  try {
    for (let pageNumber = 1; pageNumber <= totalPages; pageNumber += 1) {
      throwIfAborted(signal);
      const page = await doc.getPage(pageNumber);
      let rendered: Awaited<ReturnType<typeof renderPdfPageCanvas>> | null = null;
      let textPage: PdfTextPage;
      try {
        onProgress({
          stage: "processing",
          percent: 15 + (pageNumber / totalPages) * 70,
          currentPage: pageNumber,
          totalPages,
          message: `正在分析版面 · 第 ${pageNumber} / ${totalPages} 页`,
        });
        [rendered, textPage] = await Promise.all([
          renderPdfPageCanvas(page, { dpi: settings.dpi }),
          extractPageLines(page, pageNumber),
        ]);
        let regions: LayoutRegion[] = [];
        let pageLayoutFailed = false;
        const layoutDetector = await ensureLayout();
        if (layoutDetector) {
          try {
            let layoutPage: Awaited<ReturnType<typeof detectLayoutPage>>;
            try {
              layoutPage = await detectLayoutPage(layoutDetector, page, pageNumber, rendered.canvas, signal, textPage);
            } catch (error) {
              throwIfAborted(signal);
              if (isAbortError(error)) throw error;
              if (layoutFallbackAttempted || layoutDetector.runtime.backend === "wasm") throw error;
              layoutFallbackAttempted = true;
              onProgress({
                stage: "processing",
                percent: 15 + (pageNumber / totalPages) * 70,
                currentPage: pageNumber,
                totalPages,
                message: "WebGPU 版面推理失败，正在切换 WASM 重试",
              });
              await disposeLayoutDetector(layoutDetector);
              detector = null;
              detector = await createLayoutDetector(onProgress, totalPages, signal, "wasm");
              layoutPage = await detectLayoutPage(detector, page, pageNumber, rendered.canvas, signal, textPage);
            }
            textPage = layoutPage.textPage;
            regions = layoutPage.regions;
          } catch (error) {
            throwIfAborted(signal);
            if (isAbortError(error)) throw error;
            pageLayoutFailed = true;
            layoutFailed = true;
            await disposeLayoutDetector(detector);
            detector = null;
            if (!layoutWarningAdded) {
              warnings.push("部分页面版面分析失败，复杂页面将保留原版，文字页按基础方式重排。");
              layoutWarningAdded = true;
            }
          }
        }

        let lines = textPage.lines;
        const nativeLength = meaningfulLength(lines.map((line) => line.text).join("\n"));
        const needsOcr = settings.ocr && (nativeLength < 24 || analysis.kind === "mixed");
        if (needsOcr) {
          const engine = await ensureOcr();
          if (engine) {
            try {
              onProgress({
                stage: "processing",
                percent: 15 + (pageNumber / totalPages) * 70,
                currentPage: pageNumber,
                totalPages,
                message: `正在识别文字 · 第 ${pageNumber} / ${totalPages} 页`,
              });
              const ocrLines = await abortable(withTimeout(
                engine.recognize(rendered.canvas, textPage.width, textPage.height, signal),
                OCR_INFERENCE_TIMEOUT_MS,
                "OCR 识别超时",
              ), signal);
              lines = engine.label === "飞桨 PaddleOCR"
                ? await mergePaddleLines(lines, ocrLines)
                : nativeLength < 24
                  ? ocrLines
                  : lines;
            } catch (error) {
              throwIfAborted(signal);
              if (isAbortError(error)) throw error;
              ocrFailed = true;
              const module = ocrModule ?? await import("./ocr");
              await module.disposeOcrEngine(ocrEngine);
              ocrEngine = null;
              if (!ocrWarningAdded) {
                warnings.push("部分页面 OCR 识别失败，未识别的页面仍保留原始图像或文字层。");
                ocrWarningAdded = true;
              }
            }
          }
        }

        let normalizedPage: PdfTextPage = { ...textPage, lines };
        const verticalDetected = pageHasVerticalText(normalizedPage);
        if (verticalDetected && settings.verticalMode === "ask") {
          if (!onVerticalDetected) {
            settings = { ...settings, verticalMode: "preserve" };
          } else {
            const choice = await abortable(onVerticalDetected(pageNumber), signal);
            settings = { ...settings, verticalMode: choice };
          }
        }
        const preserveVertical = verticalDetected && settings.verticalMode === "preserve";
        if (verticalDetected && settings.verticalMode === "horizontal") normalizedPage = horizontalizeVerticalPage(normalizedPage);
        lines = normalizedPage.lines.map((line) => ({ ...line, text: convertScript(line.text) }));
        normalizedPage = { ...normalizedPage, lines };
        const orderedPage: PdfTextPage = normalizedPage;
        if (regions.length) lines = orderLinesByLayout(orderedPage, regions);
        const hasText = meaningfulLength(lines.map((line) => line.text).join("\n")) > 0;
        let mode: "reflow" | "image" = "image";
        let plan: LayoutPlan | null = null;
        const allowVerticalReflow = verticalDetected && settings.verticalMode === "horizontal";
        if (!preserveVertical && hasText && (settings.mode !== "image" || allowVerticalReflow)) {
          if (settings.layoutAnalysis && !layoutFailed) {
            if ((pageLayoutFailed || !regions.length) && analysis.kind !== "text" && settings.mode !== "reflow") {
              mode = "image";
            } else {
              plan = planPageLayout({ ...normalizedPage, lines }, regions);
              mode = plan.safeToReflow ? "reflow" : "image";
            }
          } else if (settings.mode === "reflow" || analysis.kind === "text") {
            mode = "reflow";
          }
        }
        if (allowVerticalReflow && mode === "image" && !layoutWarningAdded) {
          warnings.push("部分竖版页无法安全重排并保留插图，已保留原版页面与横排文字层。");
          layoutWarningAdded = true;
        }

        let figures: FigureAsset[] = [];
        if (mode === "reflow" && plan) {
          try {
            let figureIndex = 0;
            for (const block of plan.blocks) {
              if (block.kind !== "figure") continue;
              figures.push(await cropFigure(rendered.canvas, block.region, pageNumber, figureIndex, convertScript(block.caption)));
              figureIndex += 1;
            }
          } catch {
            mode = "image";
            figures = [];
            if (!layoutWarningAdded) {
              warnings.push("部分插图无法安全裁剪，相关页面已保留原版。");
              layoutWarningAdded = true;
            }
          }
        }

        const pageFile = `text/page-${String(pageNumber).padStart(4, "0")}.xhtml`;
        if (mode === "image") {
          hasImage = true;
          const imageName = `page-${String(pageNumber).padStart(4, "0")}.jpg`;
          const imageHref = `images/${imageName}`;
          const imageBlob = await canvasToBlob(rendered.canvas, "image/jpeg", settings.quality);
          zip.file(`OEBPS/${imageHref}`, imageBlob, { compression: "STORE" });
          zip.file(`OEBPS/${pageFile}`, imagePageXhtml(settings.title, pageNumber, rendered.width, rendered.height, lines, settings.language, preserveVertical), { compression: "DEFLATE" });
          if (pageNumber === 1 && settings.includeCover) coverImage = { file: imageHref, blob: imageBlob };
          if (!coverImage || coverImage.file !== imageHref) {
            manifest.push(`<item id="page-image-${pageNumber}" href="${imageHref}" media-type="image/jpeg" />`);
          }
          manifest.push(`<item id="page-${pageNumber}" href="${pageFile}" media-type="application/xhtml+xml" />`);
          spine.push(`<itemref idref="page-${pageNumber}" properties="rendition:layout-pre-paginated" />`);
        } else {
          hasReflow = true;
          for (const [index, figure] of figures.entries()) {
            zip.file(`OEBPS/${figure.file}`, figure.blob, { compression: "STORE" });
            manifest.push(`<item id="figure-${pageNumber}-${index + 1}" href="${figure.file}" media-type="image/png" />`);
          }
          const blocks = plan?.blocks ?? [{ kind: "text" as const, readingOrder: 1, lines, title: false }];
          const bodySize = bodyFontSize([normalizedPage]);
          zip.file(`OEBPS/${pageFile}`, reflowPageXhtml(settings.title, pageNumber, blocks, figures, bodySize, settings.language), { compression: "DEFLATE" });
          manifest.push(`<item id="page-${pageNumber}" href="${pageFile}" media-type="application/xhtml+xml" />`);
          spine.push(`<itemref idref="page-${pageNumber}" />`);
        }
        pageEntries.push({ title: `第 ${pageNumber} 页`, page: pageNumber, file: pageFile });
      } finally {
        page.cleanup();
        if (rendered) {
          rendered.canvas.width = 1;
          rendered.canvas.height = 1;
        }
      }
    }
  } finally {
    if (ocrModule) await ocrModule.disposeOcrEngine(ocrEngine);
    await disposeLayoutDetector(detector);
  }

  const sections: TocEntry[] = [];
  for (let index = 0; index < pageEntries.length; index += settings.pagesPerSection) {
    const group = pageEntries.slice(index, index + settings.pagesPerSection);
    sections.push({
      title: chapterTitle(group[0].page, group[group.length - 1].page),
      page: group[0].page,
      file: group[0].file,
    });
  }
  const mode = hasReflow && hasImage ? "mixed" : hasImage ? "image" : "reflow";
  return { entries: sections, manifest: manifest.join("\n"), spine: spine.join("\n"), warnings, mode, pageCount: totalPages, coverImage };
}

export async function convertPdfToEbook(
  file: File,
  settings: ConversionSettings,
  analysis: PdfAnalysis,
  onProgress: (progress: ConversionProgress) => void,
  signal?: AbortSignal,
  onVerticalDetected?: (pageNumber: number) => Promise<"preserve" | "horizontal">,
): Promise<ConversionResult> {
  throwIfAborted(signal);
  onProgress({ stage: "preparing", percent: 1, currentPage: 0, totalPages: analysis.pageCount, message: "正在打开 PDF" });
  const convertScript = await createScriptConverter(settings.scriptMode);
  settings = {
    ...settings,
    title: convertScript(settings.title),
    author: convertScript(settings.author),
    language: convertedLanguage(settings.language, settings.scriptMode),
  };
  const task = await createPdfTask(file);
  const zip = new JSZip();
  const identifier = `urn:uuid:${crypto.randomUUID()}`;
  const modified = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const warnings: string[] = [];
  const useHybrid = settings.mode === "image"
    || analysis.kind !== "text"
    || settings.layoutAnalysis
    || settings.ocr
    || (analysis.hasVerticalText && settings.verticalMode !== "horizontal");

  zip.file("mimetype", "application/epub+zip", { compression: "STORE" });
  zip.file("META-INF/container.xml", `${XML_DECLARATION}
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml" /></rootfiles></container>`);
  zip.file("OEBPS/styles/book.css", BOOK_CSS);

  try {
    const doc = await abortable(task.promise, signal);
    const result = useHybrid
      ? await addHybridBook(zip, doc, settings, analysis, onProgress, signal, convertScript, onVerticalDetected)
      : await addTextBook(zip, doc, settings, analysis, onProgress, signal, convertScript);
    warnings.push(...result.warnings);
    const entries = result.entries;
    if (!entries.length) throw new Error("PDF 中没有可转换的内容");

    if (settings.includeCover) {
      const coverImage = result.coverImage ?? (analysis.coverBlob ? { file: "images/cover.jpg", blob: analysis.coverBlob } : null);
      if (coverImage) zip.file(`OEBPS/${coverImage.file}`, coverImage.blob, { compression: "STORE" });
      zip.file("OEBPS/cover.xhtml", coverXhtml(settings.title, settings.author, coverImage?.file ?? null, settings.language), { compression: "DEFLATE" });
    }
    zip.file("OEBPS/nav.xhtml", navigationXhtml(entries, settings.includeCover, settings.language), { compression: "DEFLATE" });
    zip.file("OEBPS/toc.ncx", ncxDocument(identifier, settings.title, entries), { compression: "DEFLATE" });
    const coverHref = settings.includeCover
      ? result.coverImage?.file ?? (analysis.coverBlob ? "images/cover.jpg" : null)
      : null;
    zip.file("OEBPS/content.opf", opfDocument(identifier, settings.title, settings.author, settings.language, modified, result.manifest, result.spine, result.mode === "image", settings.includeCover, coverHref, file.name), { compression: "DEFLATE" });

    onProgress({ stage: "packaging", percent: 86, currentPage: entries.length, totalPages: entries.length, message: "正在整理电子书内容" });
    const epubBlob = await zip.generateAsync(
      { type: "blob", mimeType: "application/epub+zip", compression: "DEFLATE", compressionOptions: { level: 3 }, streamFiles: false },
      (metadata) => onProgress({ stage: "packaging", percent: 86 + metadata.percent * 0.08, currentPage: entries.length, totalPages: entries.length, message: `正在压缩内容 · ${Math.round(metadata.percent)}%` }),
    );
    const format: EbookFormat = settings.outputFormat;
    const exported = format === "epub"
      ? { blob: epubBlob, warnings: [] }
      : await convertEpubToFormat(epubBlob, format, {
        title: settings.title,
        author: settings.author,
        language: settings.language,
      }, onProgress, signal);
    warnings.push(...exported.warnings);
    onProgress({ stage: "done", percent: 100, currentPage: result.pageCount, totalPages: result.pageCount, message: "转换完成" });
    return {
      blob: exported.blob,
      filename: safeFilename(settings.title, EBOOK_FORMATS[format].extension),
      size: exported.blob.size,
      pageCount: result.pageCount,
      mode: result.mode,
      format,
      chapters: entries,
      warnings,
    };
  } finally {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        task.destroy().catch(() => undefined),
        new Promise<void>((resolve) => {
          timeout = setTimeout(resolve, 1500);
        }),
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }
}
