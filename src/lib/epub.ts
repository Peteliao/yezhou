import JSZip from "jszip";
import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";
import type {
  ConversionMetrics,
  ConversionProgress,
  ConversionResult,
  ConversionSettings,
  ConversionStageTimings,
  EbookFormat,
  PageDiagnostic,
  PdfAnalysis,
  PdfPageProfile,
  TocEntry,
} from "../types";
import {
  abortable,
  applyOutlineHeadings,
  bodyFontSize,
  createPdfTask,
  extractEmbeddedPageImages,
  extractTextPages,
  horizontalizeVerticalPage,
  isChapterHeading,
  linesToParagraphs,
  meaningfulLength,
  pageHasVerticalText,
  profilePdfPage,
  renderPdfPageCanvas,
  throwIfAborted,
  type EmbeddedPageImage,
  type PdfLine,
  type PdfPageAnalysis,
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
import type { OcrRunMetrics, PageOcrEngine } from "./ocr";
import {
  chooseOcrDpi,
  inferHeadingLevel,
  orderLinesGeometrically,
  pageNeedsOcr,
  textQuality,
  textSimilarity,
  withLineGaps,
} from "./algorithms";
import { convertedLanguage, createScriptConverter, type ScriptConverter } from "./script";
import { EBOOK_FORMATS, buildChapterPackageEntries, convertEpubToFormat } from "./ebook-formats";
import { removeQrCodesFromBlob, removeQrCodesFromCanvas } from "./qr-removal";
import { buildNavigationEntries, preparePageHeadings } from "./navigation";

type OcrModule = typeof import("./ocr");

interface Chapter {
  title: string;
  pageNumber: number;
  file: string;
  anchor?: string;
  lines: PdfLine[];
}

interface BookResult {
  entries: TocEntry[];
  manifest: string;
  spine: string;
  warnings: string[];
  metrics: ConversionMetrics;
  mode: "reflow" | "image" | "mixed";
  pageCount: number;
  coverImage?: { file: string; blob: Blob } | null;
}

interface FigureAsset {
  file: string;
  blob: Blob;
  caption: string;
  hash: string;
  mime: "image/png" | "image/jpeg" | "image/webp";
}

const XML_DECLARATION = '<?xml version="1.0" encoding="utf-8"?>';
const EPUB_NS = "http://www.idpf.org/2007/ops";
const XHTML_NS = "http://www.w3.org/1999/xhtml";
const OCR_INFERENCE_TIMEOUT_MS = 60_000;
const OCR_INITIALIZATION_TIMEOUT_MS = 60_000;
const EMPTY_TIMINGS: ConversionStageTimings = {
  parseMs: 0,
  layoutMs: 0,
  ocrMs: 0,
  renderMs: 0,
  packagingMs: 0,
};
const EMPTY_METRICS: ConversionMetrics = {
  ocrPages: 0,
  ocrRegions: 0,
  retriedPages: 0,
  averageOcrConfidence: 0,
  averageOcrMs: 0,
  layoutFallbackPages: 0,
  ocrFallbackPages: 0,
  prefetchedPages: 0,
  pageDiagnostics: [],
  timings: EMPTY_TIMINGS,
};

function createEmptyMetrics(): ConversionMetrics {
  return { ...EMPTY_METRICS, pageDiagnostics: [], timings: { ...EMPTY_TIMINGS } };
}

function releaseCanvas(canvas: HTMLCanvasElement | null): void {
  if (!canvas) return;
  canvas.width = 1;
  canvas.height = 1;
}

interface PrefetchedPage {
  page: PDFPageProxy;
  profiled: PdfPageAnalysis;
  profileMs: number;
}

const OCR_TEXT_LABELS = new Set([
  "abstract", "algorithm", "aside_text", "content", "doc_title", "footnote",
  "paragraph_title", "reference", "reference_content", "table", "formula", "text", "vision_footnote", "figure_title",
]);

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
      if (isChapterHeading(line, fontSize) && inferHeadingLevel(line) <= 1) {
        flush();
        current = { title: line.text.trim(), pageNumber: page.pageNumber, file: "", anchor: line.tocId, lines: [] };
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
  const paragraphs = textLinesToHtml(chapter.lines, bodySize);
  return `${XML_DECLARATION}
<html xmlns="${XHTML_NS}" xmlns:epub="${EPUB_NS}" xml:lang="${escapeXml(language)}">
<head><meta charset="utf-8" /><title>${escapeXml(title)}</title><link rel="stylesheet" type="text/css" href="../styles/book.css" /></head>
<body>
  <section class="chapter" data-source-page="${chapter.pageNumber}">
    <h1${chapter.anchor ? ` id="${escapeXml(chapter.anchor)}"` : ""}>${escapeXml(chapter.title)}</h1>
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
    const heading = line.headingLevel !== undefined ? line.headingLevel > 0 : isChapterHeading(line, bodySize);
    if (heading) {
      flush();
      const level = Math.min(4, Math.max(1, line.headingLevel ?? inferHeadingLevel(line)));
      const id = line.tocId ? ` id="${escapeXml(line.tocId)}"` : "";
      output.push(`<h${level}${id}>${escapeXml(line.text.trim())}</h${level}>`);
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
    if (block.kind === "caption") return `<p class="figure-caption">${escapeXml(block.text)}</p>`;
    const figure = figures[figureIndex++];
    if (!figure) return block.kind === "complex" ? textLinesToHtml(block.lines, bodySize) : "";
    const caption = block.kind === "figure" && figure.caption ? `<figcaption>${escapeXml(figure.caption)}</figcaption>` : "";
    const alt = block.kind === "complex" ? `第 ${pageNumber} 页表格或公式` : `第 ${pageNumber} 页插图`;
    const searchable = block.kind === "complex" && block.lines.length
      ? `<div class="ocr-text">${block.lines.map((line) => `<p>${escapeXml(line.text)}</p>`).join("")}</div>`
      : "";
    return `<figure><img src="../${figure.file}" alt="${escapeXml(alt)}" />${caption}</figure>${searchable}`;
  }).join("\n");
  return `${XML_DECLARATION}
<html xmlns="${XHTML_NS}" xmlns:epub="${EPUB_NS}" xml:lang="${escapeXml(language)}">
<head><meta charset="utf-8" /><title>${escapeXml(title)} · 第 ${pageNumber} 页</title><link rel="stylesheet" type="text/css" href="../styles/book.css" /></head>
<body>
  <section class="reflow-page" data-source-page="${pageNumber}">${content}</section>
</body>
</html>`;
}

function imagePageXhtml(title: string, pageNumber: number, width: number, height: number, lines: PdfLine[], language: string, vertical = false, figures: FigureAsset[] = []): string {
  const paragraphs = lines
    .map((line) => line.text.trim())
    .filter(Boolean)
    .map((line) => `<p>${escapeXml(line)}</p>`)
    .join("\n");
  const gallery = figures.length
    ? `<section class="illustrations">${figures.map((figure, index) => `<figure><img src="../${figure.file}" alt="${escapeXml(figure.caption || `第 ${pageNumber} 页插图 ${index + 1}`)}" />${figure.caption ? `<figcaption>${escapeXml(figure.caption)}</figcaption>` : ""}</figure>`).join("")}</section>`
    : "";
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
  ${gallery}
</body>
</html>`;
}

const TEXT_CSS = `@charset "UTF-8";
:root { color-scheme: light; }
body { margin: 5%; font-family: "Noto Serif SC", "Songti SC", "STSong", Georgia, serif; line-height: 1.9; color: #252820; background: #fffef9; }
h1 { font-size: 1.55em; line-height: 1.35; margin: 1.8em 0 1.2em; font-weight: 600; text-align: center; }
h2 { font-size: 1.2em; line-height: 1.45; margin: 1.4em 0 .8em; font-weight: 600; }
h3 { font-size: 1.08em; line-height: 1.5; margin: 1.2em 0 .6em; font-weight: 600; }
h4 { font-size: 1em; line-height: 1.5; margin: 1em 0 .5em; font-weight: 600; }
p { margin: 0 0 .85em; text-indent: 2em; orphans: 3; widows: 3; }
.chapter { break-before: page; }
.reflow-page { break-before: page; }
nav.toc { line-height: 1.65; }
nav.toc h1 { margin-bottom: 1.4em; }
nav.toc .toc-list { margin: 0; padding-left: 1.6em; }
nav.toc .toc-cover { margin: 0 0 1em; text-indent: 0; }
nav.toc .toc-list ol { margin: .25em 0 .6em; padding-left: 1.4em; }
nav.toc li { margin: .38em 0; padding-left: .15em; break-inside: avoid; }
nav.toc li::marker { color: #65705f; font-variant-numeric: tabular-nums; }
nav.toc a { text-decoration: none; }
nav.toc a:hover { text-decoration: underline; }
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
figcaption { margin-top: .5em; color: #65705f; font-size: .86em; line-height: 1.5; text-indent: 0; }
.figure-caption { text-indent: 0; color: #65705f; font-size: .86em; }`;

const BOOK_CSS = `${TEXT_CSS}\n${IMAGE_CSS}\n${FIGURE_CSS}`;

interface NavigationNode {
  entry: TocEntry;
  children: NavigationNode[];
}

function navigationTree(entries: TocEntry[]): NavigationNode[] {
  const baseLevel = Math.min(...entries.map((entry) => entry.level ?? 1));
  const roots: NavigationNode[] = [];
  const stack: Array<{ level: number; children: NavigationNode[] }> = [{ level: baseLevel - 1, children: roots }];
  for (const entry of entries) {
    const level = Math.max(baseLevel, entry.level ?? baseLevel);
    while (stack.length > 1 && stack[stack.length - 1].level >= level) stack.pop();
    const node: NavigationNode = { entry, children: [] };
    stack[stack.length - 1].children.push(node);
    stack.push({ level, children: node.children });
  }
  return roots;
}

function navigationHref(entry: TocEntry): string {
  return `${entry.file}${entry.anchor ? `#${entry.anchor}` : ""}`;
}

function navigationItems(nodes: NavigationNode[]): string {
  return nodes.map((node) =>
    `<li><a href="${escapeXml(navigationHref(node.entry))}">${escapeXml(node.entry.title)}</a>${node.children.length ? `<ol>${navigationItems(node.children)}</ol>` : ""}</li>`,
  ).join("\n");
}

function navigationXhtml(entries: TocEntry[], includeCover: boolean, language: string): string {
  const coverItem = includeCover ? '<p class="toc-cover"><a href="cover.xhtml">封面</a></p>' : "";
  const items = navigationItems(navigationTree(entries));
  return `${XML_DECLARATION}
<html xmlns="${XHTML_NS}" xmlns:epub="${EPUB_NS}" xml:lang="${escapeXml(language)}">
<head><meta charset="utf-8" /><title>目录</title><link rel="stylesheet" type="text/css" href="styles/book.css" /></head>
<body>
  <nav epub:type="toc" id="toc" class="toc"><h1>目录</h1>${coverItem}<ol class="toc-list">${items}</ol></nav>
  ${includeCover ? '<nav epub:type="landmarks" hidden="hidden"><ol><li><a epub:type="cover" href="cover.xhtml">封面</a></li></ol></nav>' : ""}
</body>
</html>`;
}

function ncxDocument(identifier: string, title: string, entries: TocEntry[]): string {
  let playOrder = 0;
  const render = (nodes: NavigationNode[]): string => nodes.map((node) => {
    playOrder += 1;
    const order = playOrder;
    return `<navPoint id="navpoint-${order}" playOrder="${order}"><navLabel><text>${escapeXml(node.entry.title)}</text></navLabel><content src="${escapeXml(navigationHref(node.entry))}" />${node.children.length ? `<navMap>${render(node.children)}</navMap>` : ""}</navPoint>`;
  }).join("\n");
  const points = render(navigationTree(entries));
  const depth = Math.max(1, ...entries.map((entry) => (entry.level ?? 1) - Math.min(...entries.map((item) => item.level ?? 1)) + 1));
  return `${XML_DECLARATION}
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
<head><meta name="dtb:uid" content="${escapeXml(identifier)}" /><meta name="dtb:depth" content="${depth}" /><meta name="dtb:totalPageCount" content="0" /><meta name="dtb:maxPageNumber" content="0" /></head>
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
  const preparedPages = applyOutlineHeadings(pages, analysis.outline).map((page) => preparePageHeadings(page, bodySize));
  const chapters = splitTextIntoChapters(preparedPages);
  const fallbackEntries = chapters.map((chapter) => ({
    title: chapter.title,
    page: chapter.pageNumber,
    file: chapter.file,
    anchor: chapter.anchor,
  }));
  const entries = buildNavigationEntries(
    preparedPages,
    analysis.outline,
    fallbackEntries,
    new Set(preparedPages.map((page) => page.pageNumber)),
  );

  for (const [index, chapter] of chapters.entries()) {
    throwIfAborted(signal);
    zip.file(`OEBPS/${chapter.file}`, textChapterXhtml(settings.title, chapter, bodySize, settings.language), { compression: "DEFLATE" });
    onProgress({ stage: "processing", percent: 68 + ((index + 1) / chapters.length) * 17, currentPage: chapter.pageNumber, totalPages: pages.length, message: "正在生成 EPUB 章节" });
  }

  const { manifest, spine } = buildChapterPackageEntries(chapters);
  return { entries, manifest, spine, warnings, metrics: createEmptyMetrics(), mode: "reflow", pageCount: pages.length };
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

function intersectionArea(
  left: { x: number; y: number; width: number; height: number },
  right: { x: number; y: number; width: number; height: number },
): number {
  const width = Math.max(0, Math.min(left.x + left.width, right.x + right.width) - Math.max(left.x, right.x));
  const height = Math.max(0, Math.min(left.y + left.height, right.y + right.height) - Math.max(left.y, right.y));
  return width * height;
}

function sampleCanvasPixels(canvas: HTMLCanvasElement, maxSize = 96): Uint8ClampedArray | null {
  if (!canvas.width || !canvas.height) return null;
  const scale = Math.min(1, maxSize / Math.max(canvas.width, canvas.height));
  const sample = document.createElement("canvas");
  sample.width = Math.max(1, Math.round(canvas.width * scale));
  sample.height = Math.max(1, Math.round(canvas.height * scale));
  const context = sample.getContext("2d", { willReadFrequently: true });
  if (!context) return null;
  context.drawImage(canvas, 0, 0, sample.width, sample.height);
  const pixels = context.getImageData(0, 0, sample.width, sample.height).data;
  sample.width = 1;
  sample.height = 1;
  return pixels;
}

function canvasHash(canvas: HTMLCanvasElement): string {
  const data = sampleCanvasPixels(canvas, 64);
  if (!data) return `${canvas.width}x${canvas.height}`;
  let hash = 2166136261;
  for (let offset = 0; offset < data.length; offset += 4) {
    hash ^= data[offset];
    hash = Math.imul(hash, 16777619);
    hash ^= data[offset + 1];
    hash = Math.imul(hash, 16777619);
    hash ^= data[offset + 2];
    hash = Math.imul(hash, 16777619);
    hash ^= data[offset + 3];
    hash = Math.imul(hash, 16777619);
  }
  return `${canvas.width}x${canvas.height}:${(hash >>> 0).toString(16)}`;
}

let webpEncodingSupported: boolean | null = null;

function supportsWebpEncoding(): boolean {
  if (webpEncodingSupported === null) {
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    webpEncodingSupported = canvas.toDataURL("image/webp").startsWith("data:image/webp");
  }
  return webpEncodingSupported;
}

function chooseImageFormat(canvas: HTMLCanvasElement): { mime: FigureAsset["mime"]; extension: string } {
  const data = sampleCanvasPixels(canvas);
  if (!data) return { mime: "image/png", extension: "png" };
  const colors = new Set<number>();
  for (let offset = 0; offset < data.length; offset += 4) {
    if (data[offset + 3] < 250) return { mime: "image/png", extension: "png" };
    colors.add(((data[offset] >> 4) << 8) | ((data[offset + 1] >> 4) << 4) | (data[offset + 2] >> 4));
    if (colors.size > 96) return supportsWebpEncoding()
      ? { mime: "image/webp", extension: "webp" }
      : { mime: "image/jpeg", extension: "jpg" };
  }
  return { mime: "image/png", extension: "png" };
}

function findEmbeddedFigure(images: EmbeddedPageImage[], region: LayoutRegion): EmbeddedPageImage | undefined {
  const target = { x: region.x, y: region.y, width: region.width, height: region.height };
  const targetArea = target.width * target.height;
  let best: { image: EmbeddedPageImage; score: number } | null = null;
  for (const image of images) {
    const imageArea = image.box.width * image.box.height;
    const overlap = intersectionArea(target, image.box);
    const union = targetArea + imageArea - overlap;
    const iou = union > 0 ? overlap / union : 0;
    const contained = imageArea > 0 && overlap / imageArea >= 0.8 && imageArea <= targetArea * 2.5;
    const score = Math.max(iou, contained ? 0.8 : 0);
    if (score >= 0.45 && (!best || score > best.score)) best = { image, score };
  }
  return best?.image;
}

function isAxisAlignedPlacement(image: EmbeddedPageImage): boolean {
  const [a, b, c, d] = image.placement.matrix;
  return Math.abs(b) < 0.000001 && Math.abs(c) < 0.000001 && a > 0 && d < 0;
}

function rectifyEmbeddedImage(image: EmbeddedPageImage): HTMLCanvasElement {
  if (isAxisAlignedPlacement(image)) return image.canvas;
  const [a, b, c, d, e, f] = image.placement.matrix;
  const width = image.canvas.width;
  const height = image.canvas.height;
  const points: Array<[number, number]> = [[e, f], [a + e, b + f], [a + c + e, b + d + f], [c + e, d + f]];
  const left = Math.min(...points.map((point) => point[0]));
  const top = Math.min(...points.map((point) => point[1]));
  const right = Math.max(...points.map((point) => point[0]));
  const bottom = Math.max(...points.map((point) => point[1]));
  const scale = Math.max(width / Math.max(0.000001, Math.hypot(a, b)), height / Math.max(0.000001, Math.hypot(c, d)));
  const rectified = document.createElement("canvas");
  rectified.width = Math.max(1, Math.ceil((right - left) * scale));
  rectified.height = Math.max(1, Math.ceil((bottom - top) * scale));
  const context = rectified.getContext("2d");
  if (!context) throw new Error("浏览器无法校正旋转插图");
  context.setTransform(
    a / width * scale,
    b / width * scale,
    -c / width * scale,
    -d / width * scale,
    (e + c - left) * scale,
    (f + d - top) * scale,
  );
  context.drawImage(image.canvas, 0, 0);
  return rectified;
}

function findFullPageEmbeddedImage(images: EmbeddedPageImage[]): HTMLCanvasElement | undefined {
  const image = images.find((entry) =>
    entry.box.x <= 0.02
    && entry.box.y <= 0.02
    && entry.box.width >= 0.96
    && entry.box.height >= 0.96
    && isAxisAlignedPlacement(entry),
  );
  return image?.canvas;
}

async function cropFigure(
  canvas: HTMLCanvasElement,
  region: LayoutRegion,
  pageNumber: number,
  index: number,
  caption: string,
  original?: EmbeddedPageImage,
): Promise<FigureAsset> {
  const source = original ? rectifyEmbeddedImage(original) : canvas;
  let output = source;
  let temporary: HTMLCanvasElement | null = original && source !== original.canvas ? source : null;
  if (!original) {
    const padding = 0.012;
    const left = Math.max(0, region.x - padding);
    const right = Math.min(1, region.x + region.width + padding);
    const top = Math.max(0, 1 - region.y - region.height - padding);
    const bottom = Math.min(1, 1 - region.y + padding);
    const sx = Math.floor(left * canvas.width);
    const sy = Math.floor(top * canvas.height);
    const sw = Math.max(1, Math.ceil((right - left) * canvas.width));
    const sh = Math.max(1, Math.ceil((bottom - top) * canvas.height));
    temporary = document.createElement("canvas");
    temporary.width = sw;
    temporary.height = sh;
    const context = temporary.getContext("2d");
    if (!context) throw new Error("浏览器无法创建插图画布");
    context.drawImage(canvas, sx, sy, sw, sh, 0, 0, sw, sh);
    output = temporary;
  }
  try {
    const { mime, extension } = chooseImageFormat(output);
    return {
      file: `images/page-${String(pageNumber).padStart(4, "0")}-figure-${String(index + 1).padStart(2, "0")}.${extension}`,
      blob: await canvasToBlob(output, mime, mime === "image/png" ? undefined : 0.9),
      caption,
      hash: original?.hash ?? canvasHash(output),
      mime,
    };
  } finally {
    if (temporary) {
      temporary.width = 1;
      temporary.height = 1;
    }
  }
}

function cropCanvasRegion(canvas: HTMLCanvasElement, region: LayoutRegion): HTMLCanvasElement {
  const padding = 0.006;
  const left = Math.max(0, region.x - padding);
  const right = Math.min(1, region.x + region.width + padding);
  const top = Math.max(0, 1 - region.y - region.height - padding);
  const bottom = Math.min(1, 1 - region.y + padding);
  const crop = document.createElement("canvas");
  crop.width = Math.max(1, Math.round((right - left) * canvas.width));
  crop.height = Math.max(1, Math.round((bottom - top) * canvas.height));
  const context = crop.getContext("2d", { alpha: false });
  if (!context) throw new Error("浏览器无法创建识别区域画布");
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, crop.width, crop.height);
  context.drawImage(
    canvas,
    Math.floor(left * canvas.width),
    Math.floor(top * canvas.height),
    crop.width,
    crop.height,
    0,
    0,
    crop.width,
    crop.height,
  );
  return crop;
}

function offsetOcrLines(lines: PdfLine[], region: LayoutRegion, pageWidth: number, pageHeight: number): PdfLine[] {
  const offsetX = region.x * pageWidth;
  const offsetY = (1 - region.y - region.height) * pageHeight;
  return lines.map((line) => ({
    ...line,
    x: line.x + offsetX,
    y: line.y + offsetY,
    box: line.box ? {
      x: region.x + line.box.x * region.width,
      y: region.y + line.box.y * region.height,
      width: line.box.width * region.width,
      height: line.box.height * region.height,
    } : undefined,
  }));
}

function scaleCanvasForExport(canvas: HTMLCanvasElement, targetWidth: number, targetHeight: number): HTMLCanvasElement {
  if (canvas.width <= targetWidth && canvas.height <= targetHeight) return canvas;
  const scaled = document.createElement("canvas");
  scaled.width = Math.max(1, targetWidth);
  scaled.height = Math.max(1, targetHeight);
  const context = scaled.getContext("2d", { alpha: false });
  if (!context) throw new Error("浏览器无法创建导出画布");
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, scaled.width, scaled.height);
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = "high";
  context.drawImage(canvas, 0, 0, scaled.width, scaled.height);
  return scaled;
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

function isMemoryError(error: unknown): boolean {
  const message = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  return /out of memory|allocation failed|array buffer allocation|wasm memory|memory access out of bounds/i.test(message);
}

function deduplicateOcrLines(lines: PdfLine[]): PdfLine[] {
  const result: PdfLine[] = [];
  for (const line of lines) {
    const duplicate = result.some((existing) => {
      if (!existing.box || !line.box || textSimilarity(existing.text, line.text) < 0.72) return false;
      const width = Math.max(0, Math.min(existing.box.x + existing.box.width, line.box.x + line.box.width) - Math.max(existing.box.x, line.box.x));
      const height = Math.max(0, Math.min(existing.box.y + existing.box.height, line.box.y + line.box.height) - Math.max(existing.box.y, line.box.y));
      const union = existing.box.width * existing.box.height + line.box.width * line.box.height - width * height;
      return union > 0 && width * height / union > 0.45;
    });
    if (!duplicate) result.push(line);
  }
  return result;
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
  const processedPages: PdfTextPage[] = [];
  const reflowPages = new Set<number>();
  const manifest: string[] = [];
  const spine: string[] = [];
  let detector: Awaited<ReturnType<typeof createLayoutDetector>> | null = null;
  let ocrModule: OcrModule | null = null;
  let ocrEngine: PageOcrEngine | null = null;
  let ocrEngineModel: ConversionSettings["ocrModel"] | null = null;
  let layoutFailed = false;
  let layoutFallbackAttempted = false;
  let layoutFailureCount = 0;
  let ocrFailed = false;
  let ocrFailureCount = 0;
  let layoutWarningAdded = false;
  let ocrWarningAdded = false;
  let hasReflow = false;
  let hasImage = false;
  let coverImage: BookResult["coverImage"] = null;
  const metrics = createEmptyMetrics();
  let activePageDiagnostic: PageDiagnostic | null = null;
  const measure = async <T>(stage: keyof ConversionStageTimings, task: () => Promise<T>): Promise<T> => {
    const startedAt = performance.now();
    try {
      return await task();
    } finally {
      const elapsedMs = performance.now() - startedAt;
      metrics.timings[stage] += elapsedMs;
      if (activePageDiagnostic) activePageDiagnostic.timings[stage] += elapsedMs;
    }
  };
  const qrCleanedCanvases = new WeakSet<HTMLCanvasElement>();
  const cleanQrCodes = async (canvas: HTMLCanvasElement | null | undefined) => {
    if (!canvas || !settings.removeQrCodes || qrCleanedCanvases.has(canvas)) return;
    throwIfAborted(signal);
    await measure("renderMs", () => removeQrCodesFromCanvas(canvas));
    throwIfAborted(signal);
    qrCleanedCanvases.add(canvas);
  };
  const ocrRuns: Array<{ confidence: number; elapsedMs: number }> = [];
  const figureAssets = new Map<string, FigureAsset>();
  const figureManifest = new Set<string>();
  const globalBodySize = analysis.estimatedBodyFontSize;
  let layoutProgressFloor = 13;
  const reportLayoutProgress = (progress: ConversionProgress) => onProgress({
    ...progress,
    percent: Math.max(layoutProgressFloor, progress.percent),
  });

  const ensureLayout = async () => {
    if (detector || layoutFailed || !settings.layoutAnalysis) return detector;
    try {
      detector = await createLayoutDetector(reportLayoutProgress, totalPages, signal);
      return detector;
    } catch (error) {
      throwIfAborted(signal);
      if (isAbortError(error)) throw error;
      if (!layoutFallbackAttempted && "gpu" in navigator) {
        layoutFallbackAttempted = true;
        onProgress({
          stage: "preparing",
          percent: 12,
          currentPage: 0,
          totalPages,
          message: "WebGPU 版面分析启动失败，正在切换 WASM",
        });
        try {
          detector = await createLayoutDetector(reportLayoutProgress, totalPages, signal, "wasm");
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

  const ensureOcr = async (model: ConversionSettings["ocrModel"] = ocrEngineModel ?? settings.ocrModel) => {
    if (ocrFailed) return null;
    if (ocrEngine && ocrEngineModel === model) return ocrEngine;
    if (!settings.ocr) return ocrEngine;
    if (ocrEngine && ocrModule) {
      await ocrModule.disposeOcrEngine(ocrEngine);
      ocrEngine = null;
      ocrEngineModel = null;
    }
    try {
      const module: OcrModule = ocrModule ?? await import("./ocr");
      ocrModule = module;
      const modelSettings = { ...settings, ocrModel: model };
      ocrEngine = await abortable(withTimeout(
        module.createPaddleOcrEngine(modelSettings, (modelProgress) => {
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
      ocrEngineModel = model;
      onProgress({ stage: "preparing", percent: 15, currentPage: 0, totalPages, message: "飞桨 OCR 引擎已就绪" });
      return ocrEngine;
    } catch (error) {
      throwIfAborted(signal);
      if (isAbortError(error)) throw error;
      try {
        const module: OcrModule = ocrModule ?? await import("./ocr");
        ocrModule = module;
        ocrEngine = await abortable(withTimeout(
          module.createTesseractOcrEngine(settings, (message) => {
            onProgress({ stage: "preparing", percent: 3, currentPage: 0, totalPages, message });
          }, signal),
          OCR_INITIALIZATION_TIMEOUT_MS,
          "兼容 OCR 初始化超时",
        ), signal);
        ocrEngineModel = model;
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

  const recognizeCanvas = async (
    engine: PageOcrEngine,
    canvas: HTMLCanvasElement,
    pageWidth: number,
    pageHeight: number,
    pageNumber: number,
  ): Promise<PdfLine[]> => {
    const tileSize = 2560;
    const overlap = 192;
    if (Math.max(canvas.width, canvas.height) <= tileSize) {
      return engine.recognize(canvas, pageWidth, pageHeight, signal, pageNumber);
    }
    const columns = Math.max(1, Math.ceil((canvas.width - overlap) / (tileSize - overlap)));
    const rows = Math.max(1, Math.ceil((canvas.height - overlap) / (tileSize - overlap)));
    const tileWidth = Math.ceil((canvas.width + overlap * (columns - 1)) / columns);
    const tileHeight = Math.ceil((canvas.height + overlap * (rows - 1)) / rows);
    const recognized: PdfLine[] = [];
    for (let row = 0; row < rows; row += 1) {
      for (let column = 0; column < columns; column += 1) {
        throwIfAborted(signal);
        const left = Math.min(canvas.width - tileWidth, column * (tileWidth - overlap));
        const top = Math.min(canvas.height - tileHeight, row * (tileHeight - overlap));
        const width = Math.min(tileWidth, canvas.width - left);
        const height = Math.min(tileHeight, canvas.height - top);
        const tile = document.createElement("canvas");
        tile.width = width;
        tile.height = height;
        const context = tile.getContext("2d", { alpha: false });
        if (!context) throw new Error("浏览器无法创建 OCR 分块画布");
        context.fillStyle = "#fff";
        context.fillRect(0, 0, width, height);
        context.drawImage(canvas, left, top, width, height, 0, 0, width, height);
        try {
          const lines = await abortable(withTimeout(
            engine.recognize(tile, pageWidth * width / canvas.width, pageHeight * height / canvas.height, signal, pageNumber),
            OCR_INFERENCE_TIMEOUT_MS,
            "OCR 分块识别超时",
          ), signal);
          const offsetX = pageWidth * left / canvas.width;
          const offsetY = pageHeight * (canvas.height - top - height) / canvas.height;
          recognized.push(...lines.map((line) => ({
            ...line,
            x: line.x + offsetX,
            y: line.y + offsetY,
            box: line.box ? {
              x: line.box.x + left / canvas.width,
              y: line.box.y + top / canvas.height,
              width: line.box.width,
              height: line.box.height,
            } : undefined,
          })));
        } finally {
          tile.width = 1;
          tile.height = 1;
        }
      }
    }
    return recognized;
  };

  const recognizeWithEngine = async (
    engine: PageOcrEngine,
    canvas: HTMLCanvasElement,
    textPage: PdfTextPage,
    regions: LayoutRegion[],
    profile: PdfPageProfile,
    useRegions: boolean,
    selectedRegions?: LayoutRegion[],
  ): Promise<{ lines: PdfLine[]; metrics: OcrRunMetrics; lowConfidenceLines: PdfLine[] }> => {
    const module: OcrModule = ocrModule ?? await import("./ocr");
    ocrModule = module;
    const startedAt = performance.now();
    const overlapsRegion = (line: PdfLine, region: LayoutRegion) => {
      if (!line.box) return false;
      return line.box.x < region.x + region.width && line.box.x + line.box.width > region.x
        && line.box.y < region.y + region.height && line.box.y + line.box.height > region.y;
    };
    const regionCandidates = useRegions
      ? (selectedRegions ?? regions.filter((region) => OCR_TEXT_LABELS.has(region.label) && region.score >= 0.4))
        .filter((region) => {
          if (selectedRegions) return true;
          const routed = profile.regions.filter((entry) => entry.box.x < region.x + region.width && entry.box.x + entry.box.width > region.x && entry.box.y < region.y + region.height && entry.box.y + entry.box.height > region.y);
          if (routed.some((entry) => entry.route === "ocr")) return true;
          const native = textPage.lines.filter((line) => overlapsRegion(line, region));
          return native.length < 24 || native.some((line) => (line.confidence ?? textQuality(line.text, line.source)) < 0.68);
        })
        .sort((a, b) => a.readingOrder - b.readingOrder)
      : [];
    const recognizeRegion = async (region: LayoutRegion): Promise<PdfLine[]> => {
      let crop = cropCanvasRegion(canvas, region);
      try {
        let recognized: PdfLine[];
        try {
          recognized = await abortable(withTimeout(
            recognizeCanvas(engine, crop, region.width * textPage.width, region.height * textPage.height, textPage.pageNumber),
            OCR_INFERENCE_TIMEOUT_MS,
            "OCR 区域识别超时",
          ), signal);
        } catch (error) {
          throwIfAborted(signal);
          if (isAbortError(error) || isMemoryError(error)) throw error;
          const reduced = document.createElement("canvas");
          reduced.width = Math.max(1, Math.round(crop.width * 0.75));
          reduced.height = Math.max(1, Math.round(crop.height * 0.75));
          const context = reduced.getContext("2d");
          if (!context) throw error;
          context.fillStyle = "#fff";
          context.fillRect(0, 0, reduced.width, reduced.height);
          context.drawImage(crop, 0, 0, reduced.width, reduced.height);
          crop.width = 1;
          crop.height = 1;
          crop = reduced;
          metrics.retriedPages += 1;
          recognized = await abortable(withTimeout(
            recognizeCanvas(engine, crop, region.width * textPage.width, region.height * textPage.height, textPage.pageNumber),
            OCR_INFERENCE_TIMEOUT_MS,
            "OCR 区域识别重试超时",
          ), signal);
        }
        metrics.ocrRegions += 1;
        return offsetOcrLines(recognized, region, textPage.width, textPage.height);
      } finally {
        crop.width = 1;
        crop.height = 1;
      }
    };
    let ocrLines: PdfLine[] = [];
    if (regionCandidates.length) {
      for (const region of regionCandidates) {
        throwIfAborted(signal);
        ocrLines.push(...await recognizeRegion(region));
      }
    } else if (!useRegions) {
      ocrLines = await abortable(withTimeout(
        recognizeCanvas(engine, canvas, textPage.width, textPage.height, textPage.pageNumber),
        OCR_INFERENCE_TIMEOUT_MS,
        "OCR 识别超时",
      ), signal);
    }
    ocrLines = deduplicateOcrLines(withLineGaps(orderLinesGeometrically(ocrLines, textPage.width, textPage.height)));
    const nativeLength = meaningfulLength(textPage.lines.map((line) => line.text).join("\n"));
    const lines = nativeLength < 24
      ? ocrLines
      : module.mergeNativeAndOcrLines(textPage.lines, ocrLines, textPage.width, textPage.height);
    const averageConfidence = ocrLines.length
      ? ocrLines.reduce((total, line) => total + (line.confidence ?? 0), 0) / ocrLines.length
      : 0;
    return {
      lines,
      lowConfidenceLines: ocrLines.filter((line) => (line.confidence ?? 0) < 0.72 || textQuality(line.text, "ocr") < 0.7),
      metrics: {
        ...engine.lastMetrics,
        totalMs: performance.now() - startedAt,
        averageConfidence,
        recognizedCount: ocrLines.length,
      },
    };
  };

  const prefetchPage = (targetPageNumber: number): Promise<PrefetchedPage | null> => {
    if (targetPageNumber > totalPages) return Promise.resolve(null);
    const promise = (async (): Promise<PrefetchedPage> => {
      const startedAt = performance.now();
      const nextPage = await doc.getPage(targetPageNumber);
      try {
        const profiled = await profilePdfPage(nextPage, targetPageNumber, signal);
        return { page: nextPage, profiled, profileMs: performance.now() - startedAt };
      } catch (error) {
        nextPage.cleanup();
        throw error;
      }
    })();
    void promise.catch(() => undefined);
    return promise;
  };

  let pendingPage: Promise<PrefetchedPage | null> | null = prefetchPage(1);
  try {
    for (let pageNumber = 1; pageNumber <= totalPages; pageNumber += 1) {
      throwIfAborted(signal);
      let page: PDFPageProxy | null = null;
      const canvases = new Set<HTMLCanvasElement>();
      let ocrCanvas: HTMLCanvasElement | null = null;
      let exportCanvas: HTMLCanvasElement | null = null;
      let embeddedImages: EmbeddedPageImage[] = [];
      const diagnostic: PageDiagnostic = {
        pageNumber,
        route: "native",
        needsOcr: false,
        layoutAnalyzed: false,
        mode: "image",
        nativeLength: 0,
        nativeQuality: 0,
        ocrConfidence: 0,
        lowConfidenceLines: 0,
        prefetched: pageNumber > 1,
        flags: [],
        timings: { ...EMPTY_TIMINGS },
      };
      activePageDiagnostic = diagnostic;
      try {
        layoutProgressFloor = 13 + (pageNumber - 1) / totalPages * 70;
        onProgress({
          stage: "processing",
          percent: 13 + (pageNumber - 1) / totalPages * 70,
          currentPage: pageNumber,
          totalPages,
          message: `正在分析页面 · 第 ${pageNumber} / ${totalPages} 页`,
        });
        const currentPromise = pendingPage;
        pendingPage = null;
        let current: PrefetchedPage | null;
        try {
          current = await currentPromise;
        } catch (error) {
          if (!signal?.aborted) pendingPage = prefetchPage(pageNumber + 1);
          throw error;
        }
        if (!current) {
          pendingPage = prefetchPage(pageNumber + 1);
          throw new Error("无法读取当前 PDF 页面");
        }
        page = current.page;
        metrics.timings.parseMs += current.profileMs;
        diagnostic.timings.parseMs += current.profileMs;
        if (diagnostic.prefetched) metrics.prefetchedPages += 1;
        pendingPage = prefetchPage(pageNumber + 1);
        const pdfPage = page;
        const profiled = current.profiled;
        let textPage = applyOutlineHeadings([profiled.textPage], analysis.outline)[0];
        const profile = profiled.profile;
        diagnostic.route = profile.route;
        diagnostic.nativeLength = profile.nativeLength;
        diagnostic.nativeQuality = profile.nativeQuality;
        if (profile.nativeLength >= 24 && profile.nativeQuality < 0.68) diagnostic.flags.push("native-low-quality");
        if (profile.glyphAnomalyRate >= 0.01 || profile.repeatedCharRatio >= 0.02) diagnostic.flags.push("native-glyph-anomalies");
        const needsOcr = settings.ocr && pageNeedsOcr(profile.route, profile.nativeLength, profile.nativeQuality);
        diagnostic.needsOcr = needsOcr;
        const ocrDpi = needsOcr
          ? chooseOcrDpi(profile.sourceDpi ?? analysis.recommendedOcrDpi, globalBodySize, 0)
          : settings.dpi;
        let regions: LayoutRegion[] = profile.regions.filter((region) => region.route === "ocr").map((region) => ({
          label: "text",
          readingOrder: region.id,
          score: 1,
          ...region.box,
        }));
        let pageLayoutFailed = false;
        const fullPageScan = profile.route === "ocr" && profile.imageAreaRatio >= 0.65;
        if (fullPageScan || profile.figures.length || (settings.layoutAnalysis && profile.route !== "native")) {
          try {
            embeddedImages = await extractEmbeddedPageImages(pdfPage, signal, undefined, profiled.operatorList, profiled.imageObjects);
          } catch (error) {
            throwIfAborted(signal);
            if (!isAbortError(error)) embeddedImages = [];
          }
        }
        const allowLayout = settings.layoutAnalysis && settings.mode !== "image"
          && (profile.route !== "native" || profile.figures.length > 0);
        if (needsOcr) {
          const rendered = await measure("renderMs", () => renderPdfPageCanvas(pdfPage, { dpi: ocrDpi }));
          ocrCanvas = rendered.canvas;
          canvases.add(ocrCanvas);
          if (fullPageScan) {
            const module: OcrModule = ocrModule ?? await import("./ocr");
            ocrModule = module;
            const corrected = await module.deskewCanvas(ocrCanvas);
            if (corrected !== ocrCanvas) {
              ocrCanvas.width = 1;
              ocrCanvas.height = 1;
              canvases.delete(ocrCanvas);
              ocrCanvas = corrected;
              canvases.add(corrected);
            }
          }
          await cleanQrCodes(ocrCanvas);
        }
        let layoutCanvas = ocrCanvas;
        if (allowLayout && !layoutCanvas) {
          const rendered = await measure("renderMs", () => renderPdfPageCanvas(pdfPage, { targetWidth: 1000 }));
          layoutCanvas = rendered.canvas;
          canvases.add(layoutCanvas);
          await cleanQrCodes(layoutCanvas);
        }
        const layoutDetector = allowLayout ? await measure("layoutMs", () => ensureLayout()) : null;
        if (layoutDetector && layoutCanvas) {
          try {
            let layoutPage: Awaited<ReturnType<typeof detectLayoutPage>>;
            try {
              layoutPage = await measure("layoutMs", () => detectLayoutPage(layoutDetector, pdfPage, pageNumber, layoutCanvas ?? undefined, signal, textPage));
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
              const fallbackDetector = await createLayoutDetector(reportLayoutProgress, totalPages, signal, "wasm");
              detector = fallbackDetector;
              layoutPage = await measure("layoutMs", () => detectLayoutPage(fallbackDetector, pdfPage, pageNumber, layoutCanvas ?? undefined, signal, textPage));
            }
            diagnostic.layoutAnalyzed = true;
            textPage = layoutPage.textPage;
            regions = layoutPage.regions;
            layoutFailureCount = 0;
          } catch (error) {
            throwIfAborted(signal);
            if (isAbortError(error)) throw error;
            pageLayoutFailed = true;
            diagnostic.flags.push("layout-fallback");
            metrics.layoutFallbackPages += 1;
            layoutFailureCount += 1;
            if (layoutFailureCount >= 3) {
              layoutFailed = true;
              await disposeLayoutDetector(detector);
              detector = null;
            }
            if (!layoutWarningAdded) {
              warnings.push("部分页面版面分析失败，复杂页面将保留原版，文字页按基础方式重排。");
              layoutWarningAdded = true;
            }
          }
        }
        if (layoutCanvas !== ocrCanvas) {
          releaseCanvas(layoutCanvas);
          if (layoutCanvas) canvases.delete(layoutCanvas);
          layoutCanvas = null;
        }

        let lines = textPage.lines;
        if (needsOcr && ocrCanvas) {
          const ocrStartedAt = performance.now();
          let engine = await ensureOcr();
          if (engine) {
            try {
              onProgress({
                stage: "processing",
                percent: 15 + (pageNumber / totalPages) * 70,
                currentPage: pageNumber,
                totalPages,
                message: `正在识别文字 · 第 ${pageNumber} / ${totalPages} 页`,
              });
              const useRegions = !fullPageScan && regions.some((region) => OCR_TEXT_LABELS.has(region.label));
              let activeCanvas = ocrCanvas;
              let run = await recognizeWithEngine(engine, activeCanvas, textPage, regions, profile, useRegions);
              const module: OcrModule = ocrModule ?? await import("./ocr");
              ocrModule = module;
              let cer = module.estimateOcrCer(textPage.lines, run.lines.filter((line) => line.source === "ocr"));
              if (cer > 0.25 && ocrDpi < 210 && !useRegions) {
                const higher = await measure("renderMs", () => renderPdfPageCanvas(pdfPage, { dpi: Math.min(210, ocrDpi + 30) }));
                activeCanvas = higher.canvas;
                canvases.add(activeCanvas);
                await cleanQrCodes(activeCanvas);
                metrics.retriedPages += 1;
                const retried = await recognizeWithEngine(engine, activeCanvas, textPage, regions, profile, useRegions);
                const retriedCer = module.estimateOcrCer(textPage.lines, retried.lines.filter((line) => line.source === "ocr"));
                if (retriedCer < cer || (retried.metrics.averageConfidence ?? 0) > (run.metrics.averageConfidence ?? 0)) {
                  run = retried;
                  cer = retriedCer;
                }
              }
              lines = run.lines;
              const lowConfidence = run.lowConfidenceLines;
              if (ocrEngineModel === "tiny" && engine.label === "飞桨 PaddleOCR" && lowConfidence.length) {
                const { getPaddleModelCacheInfo } = await import("./models");
                const mobileCache = await getPaddleModelCacheInfo("mobile").catch(() => null);
                if (mobileCache?.complete) {
                  const selectedRegions = useRegions
                    ? regions.filter((region) => lowConfidence.some((line) => line.box
                      && line.box.x < region.x + region.width && line.box.x + line.box.width > region.x
                      && line.box.y < region.y + region.height && line.box.y + line.box.height > region.y))
                    : undefined;
                  if (!useRegions || selectedRegions?.length) {
                    onProgress({
                      stage: "processing",
                      percent: 15 + (pageNumber / totalPages) * 70,
                      currentPage: pageNumber,
                      totalPages,
                      message: `轻量模型置信度偏低，正在用标准模型复核低置信区域 · 第 ${pageNumber} / ${totalPages} 页`,
                    });
                    await module.disposeOcrEngine(engine);
                    ocrEngine = null;
                    ocrEngineModel = null;
                    const mobileEngine = await ensureOcr("mobile");
                    if (mobileEngine) {
                      const mobileRun = await recognizeWithEngine(mobileEngine, activeCanvas, textPage, regions, profile, useRegions, selectedRegions);
                      lines = module.mergeNativeAndOcrLines(run.lines, mobileRun.lines, textPage.width, textPage.height);
                      run = {
                        ...run,
                        lines,
                        metrics: {
                          ...mobileRun.metrics,
                          totalMs: run.metrics.totalMs + mobileRun.metrics.totalMs,
                          averageConfidence: Math.max(run.metrics.averageConfidence ?? 0, mobileRun.metrics.averageConfidence ?? 0),
                        },
                      };
                    }
                  }
                }
              }
              metrics.ocrPages += 1;
              diagnostic.ocrConfidence = run.metrics.averageConfidence ?? 0;
              diagnostic.lowConfidenceLines = run.lowConfidenceLines.length;
              if (diagnostic.lowConfidenceLines > 0) diagnostic.flags.push("ocr-low-confidence");
              ocrRuns.push({ confidence: run.metrics.averageConfidence ?? 0, elapsedMs: run.metrics.totalMs });
              ocrFailureCount = 0;
            } catch (error) {
              throwIfAborted(signal);
              if (isAbortError(error) || isMemoryError(error)) {
                if (isMemoryError(error)) {
                  ocrFailed = true;
                  await ocrModule?.disposeOcrEngine(ocrEngine);
                  ocrEngine = null;
                  ocrEngineModel = null;
                }
                throw error;
              }
              metrics.retriedPages += 1;
              try {
                if (ocrModule && ocrEngine) {
                  await ocrModule.disposeOcrEngine(ocrEngine);
                  ocrEngine = null;
                  ocrEngineModel = null;
                }
                engine = await ensureOcr();
                if (!engine) throw error;
                const retry = await measure("renderMs", () => renderPdfPageCanvas(pdfPage, { dpi: Math.max(120, ocrDpi - 30) }));
                canvases.add(retry.canvas);
                await cleanQrCodes(retry.canvas);
                const useRegions = !fullPageScan && regions.some((region) => OCR_TEXT_LABELS.has(region.label));
                const retried = await recognizeWithEngine(engine, retry.canvas, textPage, regions, profile, useRegions);
                lines = retried.lines;
                diagnostic.ocrConfidence = retried.metrics.averageConfidence ?? 0;
                diagnostic.lowConfidenceLines = retried.lowConfidenceLines.length;
                if (diagnostic.lowConfidenceLines > 0) diagnostic.flags.push("ocr-low-confidence");
                metrics.ocrPages += 1;
                ocrRuns.push({ confidence: retried.metrics.averageConfidence ?? 0, elapsedMs: retried.metrics.totalMs });
                ocrFailureCount = 0;
              } catch (retryError) {
                throwIfAborted(signal);
                if (isAbortError(retryError) || isMemoryError(retryError)) throw retryError;
                metrics.ocrFallbackPages += 1;
                diagnostic.flags.push("ocr-fallback");
                ocrFailureCount += 1;
                if (ocrFailureCount >= 3 || isMemoryError(error)) {
                  ocrFailed = true;
                  await ocrModule?.disposeOcrEngine(ocrEngine);
                  ocrEngine = null;
                  ocrEngineModel = null;
                }
                if (!ocrWarningAdded) {
                  warnings.push("部分页面 OCR 识别失败，未识别的页面仍保留原始图像或文字层。");
                  ocrWarningAdded = true;
                }
              }
            }
          } else {
            metrics.ocrFallbackPages += 1;
            diagnostic.flags.push("ocr-fallback");
          }
          const ocrElapsedMs = performance.now() - ocrStartedAt;
          metrics.timings.ocrMs += ocrElapsedMs;
          diagnostic.timings.ocrMs += ocrElapsedMs;
        }
        if (ocrCanvas) {
          releaseCanvas(ocrCanvas);
          canvases.delete(ocrCanvas);
          ocrCanvas = null;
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
        lines = regions.length
          ? orderLinesByLayout(orderedPage, regions)
          : withLineGaps(orderLinesGeometrically(lines, normalizedPage.width, normalizedPage.height));
        normalizedPage = { ...normalizedPage, lines };
        normalizedPage = applyOutlineHeadings([normalizedPage], analysis.outline)[0];
        const preparedPage = preparePageHeadings(normalizedPage, globalBodySize);
        lines = preparedPage.lines;
        normalizedPage = preparedPage;
        const hasText = meaningfulLength(lines.map((line) => line.text).join("\n")) > 0;
        let mode: "reflow" | "image" = "image";
        let plan: LayoutPlan | null = null;
        const allowVerticalReflow = verticalDetected && settings.verticalMode === "horizontal";
        if (!preserveVertical && hasText && (settings.mode !== "image" || allowVerticalReflow)) {
          if (settings.layoutAnalysis && !layoutFailed) {
            if (pageLayoutFailed || !regions.length) {
              mode = settings.mode === "reflow" || profile.route === "native" ? "reflow" : "image";
            } else {
              plan = planPageLayout(normalizedPage, regions);
              mode = plan.safeToReflow ? "reflow" : "image";
            }
          } else {
            mode = settings.mode === "reflow" || profile.route === "native" ? "reflow" : "image";
          }
        }
        if (allowVerticalReflow && mode === "image" && !layoutWarningAdded) {
          warnings.push("部分竖版页无法安全重排并保留插图，已保留原版页面与横排文字层。");
          layoutWarningAdded = true;
        }
        diagnostic.mode = mode;
        if (!hasText) diagnostic.flags.push("empty-text");
        processedPages.push(normalizedPage);

        let figures: FigureAsset[] = [];
        const hasFigureBlocks = plan?.blocks.some((block) => block.kind !== "text" && block.kind !== "caption") ?? false;
        if (!exportCanvas && (mode === "image" || hasFigureBlocks || profile.figures.length)) {
          const targetWidth = Math.max(1, Math.round(normalizedPage.width * settings.dpi / 72));
          const targetHeight = Math.max(1, Math.round(normalizedPage.height * settings.dpi / 72));
          const pageOriginal = fullPageScan ? findFullPageEmbeddedImage(embeddedImages) : undefined;
          if (pageOriginal) {
            exportCanvas = pageOriginal;
          } else {
            const rendered = await measure("renderMs", () => renderPdfPageCanvas(pdfPage, { dpi: settings.dpi }));
            canvases.add(rendered.canvas);
            exportCanvas = scaleCanvasForExport(rendered.canvas, targetWidth, targetHeight);
            canvases.add(exportCanvas);
          }
          await cleanQrCodes(exportCanvas);
        }
        const collectFigure = async (block: Exclude<LayoutBlock, { kind: "text" | "caption" }>) => {
          if (!exportCanvas) throw new Error("插图导出画布不可用");
          const original = findEmbeddedFigure(embeddedImages, block.region);
          if (original) await cleanQrCodes(original.canvas);
          let figure = await cropFigure(exportCanvas, block.region, pageNumber, figures.length, block.kind === "figure" ? convertScript(block.caption) : "", original);
          const duplicate = figureAssets.get(figure.hash);
          if (duplicate) {
            figure = { ...duplicate, caption: figure.caption || duplicate.caption };
          } else {
            figureAssets.set(figure.hash, figure);
          }
          figures.push(figure);
        };
        const collectIndependentFigures = async () => {
          for (const figureRegion of profile.figures) {
            const region = { ...figureRegion.box, label: "figure", readingOrder: figureRegion.box.y, score: 1 };
            if (plan?.blocks.some((block) => block.kind !== "text" && block.kind !== "caption"
              && intersectionArea(block.region, region) / Math.max(0.000001, block.region.width * block.region.height) >= 0.45)) continue;
            await collectFigure({ kind: "figure", readingOrder: figures.length, region, caption: "" });
          }
        };
        const releaseEmbeddedImages = () => {
          for (const image of new Set(embeddedImages.map((entry) => entry.canvas))) releaseCanvas(image);
          embeddedImages = [];
        };
        if (mode === "reflow" && plan) {
          try {
            for (const block of plan.blocks) {
              if (block.kind !== "text" && block.kind !== "caption") await collectFigure(block);
            }
          } catch {
            mode = "image";
            figures = [];
            if (!layoutWarningAdded) {
              warnings.push("部分插图或复杂内容无法安全裁剪，相关页面已保留原版。");
              layoutWarningAdded = true;
            }
          }
        }
        if (mode === "image" && profile.figures.length) {
          try {
            await collectIndependentFigures();
          } catch {
            figures = [];
          }
        }
        if (mode === "reflow") {
          releaseCanvas(exportCanvas);
          if (exportCanvas) canvases.delete(exportCanvas);
          exportCanvas = null;
          releaseEmbeddedImages();
        }
        for (const figure of figures) {
          if (figureManifest.has(figure.file)) continue;
          figureManifest.add(figure.file);
          zip.file(`OEBPS/${figure.file}`, figure.blob, { compression: "STORE" });
          manifest.push(`<item id="figure-${figureManifest.size}" href="${figure.file}" media-type="${figure.mime}" />`);
        }

        const pageFile = `text/page-${String(pageNumber).padStart(4, "0")}.xhtml`;
        if (mode === "image") {
          if (!exportCanvas) throw new Error("页面导出画布不可用");
          const imageName = `page-${String(pageNumber).padStart(4, "0")}.jpg`;
          const imageHref = `images/${imageName}`;
          const exportWidth = exportCanvas.width;
          const exportHeight = exportCanvas.height;
          const imageBlob = await canvasToBlob(exportCanvas, "image/jpeg", settings.quality);
          releaseCanvas(exportCanvas);
          canvases.delete(exportCanvas);
          exportCanvas = null;
          releaseEmbeddedImages();
          hasImage = true;
          zip.file(`OEBPS/${imageHref}`, imageBlob, { compression: "STORE" });
          zip.file(`OEBPS/${pageFile}`, imagePageXhtml(settings.title, pageNumber, exportWidth, exportHeight, lines, settings.language, preserveVertical, figures), { compression: "DEFLATE" });
          if (pageNumber === 1 && settings.includeCover) coverImage = { file: imageHref, blob: imageBlob };
          if (!coverImage || coverImage.file !== imageHref) {
            manifest.push(`<item id="page-image-${pageNumber}" href="${imageHref}" media-type="image/jpeg" />`);
          }
          manifest.push(`<item id="page-${pageNumber}" href="${pageFile}" media-type="application/xhtml+xml" />`);
          spine.push(`<itemref idref="page-${pageNumber}" properties="rendition:layout-pre-paginated" />`);
        } else {
          hasReflow = true;
          const blocks = plan?.blocks ?? [{ kind: "text" as const, readingOrder: 1, lines, title: false }];
          zip.file(`OEBPS/${pageFile}`, reflowPageXhtml(settings.title, pageNumber, blocks, figures, globalBodySize, settings.language), { compression: "DEFLATE" });
          manifest.push(`<item id="page-${pageNumber}" href="${pageFile}" media-type="application/xhtml+xml" />`);
          spine.push(`<itemref idref="page-${pageNumber}" />`);
        }
        pageEntries.push({ title: `第 ${pageNumber} 页`, page: pageNumber, file: pageFile });
        if (mode === "reflow") reflowPages.add(pageNumber);
      } catch (error) {
        throwIfAborted(signal);
        if (isAbortError(error) || isMemoryError(error)) throw error;
        diagnostic.flags.push("page-error");
        warnings.push(`第 ${pageNumber} 页处理失败，已用空白占位页隔离该错误。`);
        const pageFile = `text/page-${String(pageNumber).padStart(4, "0")}.xhtml`;
        zip.file(`OEBPS/${pageFile}`, `${XML_DECLARATION}
<html xmlns="${XHTML_NS}" xmlns:epub="${EPUB_NS}" xml:lang="${escapeXml(settings.language)}"><head><meta charset="utf-8" /><title>${escapeXml(settings.title)} · 第 ${pageNumber} 页</title><link rel="stylesheet" type="text/css" href="../styles/book.css" /></head><body><section class="reflow-page" data-source-page="${pageNumber}"><p>此页在处理时遇到错误，已跳过。</p></section></body></html>`, { compression: "DEFLATE" });
        manifest.push(`<item id="page-${pageNumber}" href="${pageFile}" media-type="application/xhtml+xml" />`);
        spine.push(`<itemref idref="page-${pageNumber}" />`);
        pageEntries.push({ title: `第 ${pageNumber} 页`, page: pageNumber, file: pageFile });
        hasReflow = true;
      } finally {
        onProgress({
          stage: "processing",
          percent: 13 + pageNumber / totalPages * 70,
          currentPage: pageNumber,
          totalPages,
          message: `正在整理页面 · 第 ${pageNumber} / ${totalPages} 页`,
        });
        for (const image of new Set(embeddedImages.map((entry) => entry.canvas))) {
          image.width = 1;
          image.height = 1;
        }
        page?.cleanup();
        for (const canvas of canvases) releaseCanvas(canvas);
        metrics.pageDiagnostics.push(diagnostic);
        activePageDiagnostic = null;
      }
    }
  } finally {
    activePageDiagnostic = null;
    const pending = pendingPage;
    pendingPage = null;
    if (pending) {
      try {
        const prefetched = await pending;
        prefetched?.page.cleanup();
      } catch {
        void 0;
      }
    }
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
  metrics.averageOcrConfidence = ocrRuns.length
    ? ocrRuns.reduce((total, run) => total + run.confidence, 0) / ocrRuns.length
    : 0;
  metrics.averageOcrMs = ocrRuns.length
    ? ocrRuns.reduce((total, run) => total + run.elapsedMs, 0) / ocrRuns.length
    : 0;
  const entries = buildNavigationEntries(processedPages, analysis.outline, sections, reflowPages);
  const mode = hasReflow && hasImage ? "mixed" : hasImage ? "image" : "reflow";
  return { entries, manifest: manifest.join("\n"), spine: spine.join("\n"), warnings, metrics, mode, pageCount: totalPages, coverImage };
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
    || analysis.hasIllustrations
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
      let coverImage = result.coverImage ?? (analysis.coverBlob ? { file: "images/cover.jpg", blob: analysis.coverBlob } : null);
      if (coverImage && settings.removeQrCodes) {
        throwIfAborted(signal);
        coverImage = { ...coverImage, blob: await removeQrCodesFromBlob(coverImage.blob) };
        throwIfAborted(signal);
      }
      if (coverImage) zip.file(`OEBPS/${coverImage.file}`, coverImage.blob, { compression: "STORE" });
      zip.file("OEBPS/cover.xhtml", coverXhtml(settings.title, settings.author, coverImage?.file ?? null, settings.language), { compression: "DEFLATE" });
    }
    zip.file("OEBPS/nav.xhtml", navigationXhtml(entries, settings.includeCover, settings.language), { compression: "DEFLATE" });
    zip.file("OEBPS/toc.ncx", ncxDocument(identifier, settings.title, entries), { compression: "DEFLATE" });
    const coverHref = settings.includeCover
      ? result.coverImage?.file ?? (analysis.coverBlob ? "images/cover.jpg" : null)
      : null;
    zip.file("OEBPS/content.opf", opfDocument(identifier, settings.title, settings.author, settings.language, modified, result.manifest, result.spine, result.mode === "image", settings.includeCover, coverHref, file.name), { compression: "DEFLATE" });

    const packagingStartedAt = performance.now();
    onProgress({ stage: "packaging", percent: 86, currentPage: entries.length, totalPages: entries.length, message: "正在整理电子书内容" });
    const epubBlob = await zip.generateAsync(
      { type: "blob", mimeType: "application/epub+zip", compression: "DEFLATE", compressionOptions: { level: 3 }, streamFiles: true },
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
    result.metrics.timings.packagingMs += performance.now() - packagingStartedAt;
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
      metrics: result.metrics,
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
