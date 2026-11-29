import JSZip from "jszip";
import type { ConversionProgress, EbookFormat } from "../types";

export const EBOOK_FORMATS: Record<EbookFormat, { label: string; extension: string; mimeType: string }> = {
  epub: { label: "EPUB 3", extension: ".epub", mimeType: "application/epub+zip" },
  fb2: { label: "FB2", extension: ".fb2", mimeType: "application/x-fictionbook+xml" },
  html: { label: "HTML", extension: ".html", mimeType: "text/html;charset=utf-8" },
  txt: { label: "TXT", extension: ".txt", mimeType: "text/plain;charset=utf-8" },
  mobi: { label: "MOBI", extension: ".mobi", mimeType: "application/x-mobipocket-ebook" },
  azw3: { label: "AZW3", extension: ".azw3", mimeType: "application/vnd.amazon.ebook" },
};

export interface EbookMetadata {
  title: string;
  author: string;
  language: string;
}

export interface EbookExportResult {
  blob: Blob;
  filename: string;
  mimeType: string;
  warnings: string[];
}

export function buildChapterPackageEntries(chapters: Array<{ file: string }>): { manifest: string; spine: string } {
  return {
    manifest: chapters.map((chapter, index) => `<item id="chapter-${index + 1}" href="${escapeXml(chapter.file)}" media-type="application/xhtml+xml" />`).join("\n"),
    spine: chapters.map((_, index) => `<itemref idref="chapter-${index + 1}" />`).join("\n"),
  };
}

interface ManifestItem {
  id: string;
  href: string;
  mediaType: string;
  properties: string;
}

interface EpubDocument {
  path: string;
  title: string;
  body: Element;
}

interface EpubImage {
  id: string;
  blob: Blob;
  mimeType: string;
}

interface ParsedEpub {
  metadata: EbookMetadata;
  documents: EpubDocument[];
  images: EpubImage[];
  css: string;
}

function cleanXml(value: string): string {
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
}

function escapeXml(value: string): string {
  return cleanXml(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function escapeHtml(value: string): string {
  return cleanXml(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function localName(element: Element): string {
  return element.localName.toLowerCase();
}

function descendants(element: Element, name: string): Element[] {
  return Array.from(element.getElementsByTagName("*")).filter((entry) => localName(entry) === name);
}

function firstDescendant(element: Element, name: string): Element | null {
  return descendants(element, name)[0] ?? null;
}

function childText(element: Element | null, name: string): string {
  if (!element) return "";
  const child = Array.from(element.children).find((entry) => localName(entry) === name);
  return child?.textContent?.trim() ?? "";
}

function parseXml(source: string, label: string): Document {
  const document = new DOMParser().parseFromString(source, "application/xml");
  if (document.querySelector("parsererror")) throw new Error(`${label} 不是有效的 XML 文档`);
  return document;
}

function directoryPath(path: string): string {
  const index = path.lastIndexOf("/");
  return index < 0 ? "" : path.slice(0, index + 1);
}

function decodePath(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

function resolvePath(baseFile: string, href: string): string {
  const cleanHref = decodePath(href.split("#")[0].split("?")[0].trim());
  if (!cleanHref || /^[a-z][a-z\d+.-]*:/i.test(cleanHref) || cleanHref.startsWith("//")) return "";
  const parts = `${directoryPath(baseFile)}${cleanHref}`.split("/");
  const resolved: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") resolved.pop();
    else resolved.push(part);
  }
  return resolved.join("/");
}

function normalizedText(value: string | null | undefined): string {
  return cleanXml(value ?? "").replace(/\s+/g, " ").trim();
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result;
      if (typeof result !== "string") {
        reject(new Error("图片编码失败"));
        return;
      }
      resolve(result.slice(result.indexOf(",") + 1));
    };
    reader.onerror = () => reject(new Error("图片读取失败"));
    reader.readAsDataURL(blob);
  });
}

function mimeFromPath(path: string): string {
  const extension = path.split(".").pop()?.toLowerCase();
  if (extension === "png") return "image/png";
  if (extension === "gif") return "image/gif";
  if (extension === "svg") return "image/svg+xml";
  if (extension === "webp") return "image/webp";
  return "image/jpeg";
}

function documentTitle(body: Element, fallback: string): string {
  const heading = Array.from(body.querySelectorAll("h1,h2,h3,h4,h5,h6"))[0];
  return normalizedText(heading?.textContent) || fallback;
}

async function parseEpub(blob: Blob, signal?: AbortSignal): Promise<ParsedEpub> {
  const zip = await JSZip.loadAsync(blob);
  const containerFile = zip.file("META-INF/container.xml");
  if (!containerFile) throw new Error("EPUB 缺少容器描述文件");
  const container = parseXml(await containerFile.async("string"), "EPUB 容器");
  const rootfile = firstDescendant(container.documentElement, "rootfile");
  const opfPath = rootfile?.getAttribute("full-path")?.trim();
  if (!opfPath) throw new Error("EPUB 缺少内容文档路径");
  const opfFile = zip.file(opfPath);
  if (!opfFile) throw new Error("EPUB 缺少内容文档");
  const opf = parseXml(await opfFile.async("string"), "EPUB 内容文档");
  const metadataElement = firstDescendant(opf.documentElement, "metadata");
  const metadata: EbookMetadata = {
    title: childText(metadataElement, "title") || "未命名书籍",
    author: childText(metadataElement, "creator") || "",
    language: childText(metadataElement, "language") || "zh-CN",
  };

  const manifestElement = firstDescendant(opf.documentElement, "manifest");
  const manifest = new Map<string, ManifestItem>();
  if (manifestElement) {
    for (const item of Array.from(manifestElement.children)) {
      if (localName(item) !== "item") continue;
      const id = item.getAttribute("id") ?? "";
      const href = item.getAttribute("href") ?? "";
      if (!id || !href) continue;
      manifest.set(id, {
        id,
        href,
        mediaType: item.getAttribute("media-type") ?? "",
        properties: item.getAttribute("properties") ?? "",
      });
    }
  }

  const documents: EpubDocument[] = [];
  const spineElement = firstDescendant(opf.documentElement, "spine");
  if (spineElement) {
    for (const itemref of Array.from(spineElement.children)) {
      if (signal?.aborted) throw new DOMException("转换已取消", "AbortError");
      if (localName(itemref) !== "itemref") continue;
      const item = manifest.get(itemref.getAttribute("idref") ?? "");
      if (!item || !item.mediaType.includes("xhtml") || item.properties.split(/\s+/).includes("nav")) continue;
      const path = resolvePath(opfPath, item.href);
      const file = path ? zip.file(path) : null;
      if (!file) continue;
      const xhtml = parseXml(await file.async("string"), "EPUB 章节");
      const body = xhtml.querySelector("body");
      if (!body) continue;
      const fallback = item.id === "cover" ? "封面" : `第 ${documents.length + 1} 页`;
      documents.push({ path, title: documentTitle(body, fallback), body });
    }
  }
  if (!documents.length) throw new Error("EPUB 中没有可导出的正文");

  const images: EpubImage[] = [];
  const imageByPath = new Map<string, EpubImage>();
  for (const document of documents) {
    for (const image of Array.from(document.body.querySelectorAll("img"))) {
      if (signal?.aborted) throw new DOMException("转换已取消", "AbortError");
      const source = image.getAttribute("src") ?? image.getAttributeNS("http://www.w3.org/1999/xlink", "href") ?? "";
      if (!source || source.startsWith("data:")) continue;
      const path = resolvePath(document.path, source);
      if (!path) continue;
      const existing = imageByPath.get(path);
      if (existing) {
        image.setAttribute("data-ebook-image", existing.id);
        continue;
      }
      const file = zip.file(path);
      if (!file) continue;
      const entry: EpubImage = {
        id: `image-${images.length + 1}`,
        blob: await file.async("blob"),
        mimeType: mimeFromPath(path),
      };
      image.setAttribute("data-ebook-image", entry.id);
      images.push(entry);
      imageByPath.set(path, entry);
    }
  }

  const cssItem = [...manifest.values()].find((item) => item.mediaType === "text/css");
  const cssPath = cssItem ? resolvePath(opfPath, cssItem.href) : "";
  const cssFile = cssPath ? zip.file(cssPath) : null;
  const css = cssFile ? await cssFile.async("string") : "";
  return { metadata, documents, images, css };
}

function fb2Section(document: EpubDocument, documentIndex: number, imagesByNode: Map<Element, EpubImage>): string {
  let skippedHeading = false;
  let openSection = false;
  const renderInline = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) return escapeXml(node.textContent ?? "");
    if (node.nodeType !== Node.ELEMENT_NODE) return "";
    const element = node as Element;
    const tag = localName(element);
    if (tag === "br") return "<empty-line/>";
    const content = Array.from(element.childNodes).map(renderInline).join("");
    if (tag === "strong" || tag === "b") return `<strong>${content}</strong>`;
    if (tag === "em" || tag === "i") return `<emphasis>${content}</emphasis>`;
    if (tag === "sub") return `<sub>${content}</sub>`;
    if (tag === "sup") return `<sup>${content}</sup>`;
    return content;
  };
  const render = (container: Node): string => {
    const output: string[] = [];
    for (const child of Array.from(container.childNodes)) {
      if (child.nodeType === Node.TEXT_NODE) {
        const text = normalizedText(child.textContent);
        if (text) output.push(`<p>${escapeXml(text)}</p>`);
        continue;
      }
      if (child.nodeType !== Node.ELEMENT_NODE) continue;
      const element = child as Element;
      const tag = localName(element);
      if (tag === "script" || tag === "style" || tag === "br" || tag === "hr") continue;
      const image = imagesByNode.get(element);
      if (image) {
        output.push(`<p><a href="#${image.id}"><img src="#${image.id}" alt="${escapeXml(normalizedText(element.getAttribute("alt")))}" /></a></p>`);
        continue;
      }
      const text = normalizedText(element.textContent);
      if (tag === "img") continue;
      if (/^h[1-6]$/.test(tag) && text) {
        if (!skippedHeading && text === document.title) {
          skippedHeading = true;
          continue;
        }
        if (openSection) output.push("</section>");
        output.push(`<section><title><p>${renderInline(element)}</p></title>`);
        openSection = true;
        continue;
      }
      if (tag === "p" || tag === "figcaption" || tag === "li") {
        const inline = renderInline(element);
        if (normalizedText(inline.replace(/<[^>]+>/g, ""))) output.push(`<p>${inline}</p>`);
        continue;
      }
      const nested = render(element);
      if (nested) output.push(nested);
      else if (text) output.push(`<p>${renderInline(element)}</p>`);
    }
    return output.join("\n");
  };
  const content = render(document.body);
  return `<section id="document-${documentIndex + 1}">\n<title><p>${escapeXml(document.title)}</p></title>\n${content}\n${openSection ? "</section>" : ""}\n</section>`;
}

async function exportFb2(epub: ParsedEpub, signal?: AbortSignal): Promise<EbookExportResult> {
  const imagesByNode = new Map<Element, EpubImage>();
  const imagesById = new Map(epub.images.map((image) => [image.id, image]));
  for (const document of epub.documents) {
    for (const image of Array.from(document.body.querySelectorAll("img"))) {
      const entry = imagesById.get(image.getAttribute("data-ebook-image") ?? "");
      if (entry) imagesByNode.set(image, entry);
    }
  }

  const binaries: string[] = [];
  const usedImages = new Set<string>();
  for (const image of imagesByNode.values()) {
    if (usedImages.has(image.id)) continue;
    if (signal?.aborted) throw new DOMException("转换已取消", "AbortError");
    usedImages.add(image.id);
    binaries.push(`<binary id="${image.id}" content-type="${image.mimeType}">${await blobToBase64(image.blob)}</binary>`);
  }

  const date = new Date().toISOString().slice(0, 10);
  const author = epub.metadata.author
    ? `<author><first-name>${escapeXml(epub.metadata.author)}</first-name></author>`
    : "";
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" xmlns:l="http://www.w3.org/1999/xlink">
<description><title-info><genre>other</genre>${author}<book-title>${escapeXml(epub.metadata.title)}</book-title><lang>${escapeXml(epub.metadata.language)}</lang><date value="${date}">${date}</date></title-info><document-info><program-used>页舟</program-used><date value="${date}">${date}</date></document-info></description>
<body>${epub.documents.map((document, index) => fb2Section(document, index, imagesByNode)).join("\n")}</body>
${binaries.join("\n")}
</FictionBook>`;
  return {
    blob: new Blob([xml], { type: EBOOK_FORMATS.fb2.mimeType }),
    filename: "",
    mimeType: EBOOK_FORMATS.fb2.mimeType,
    warnings: ["FB2 不支持 EPUB 的固定版面元数据，页面将按正文顺序重排。"],
  };
}

function exportTxt(epub: ParsedEpub): EbookExportResult {
  const output: string[] = [epub.metadata.title];
  if (epub.metadata.author) output.push(epub.metadata.author);
  output.push("");
  for (const document of epub.documents) {
    output.push(document.title);
    const blocks = Array.from(document.body.querySelectorAll("h1,h2,h3,h4,h5,h6,p,figcaption,li"));
    let textLength = 0;
    let skippedHeading = false;
    for (const block of blocks) {
      const text = normalizedText(block.textContent);
      if (!text) continue;
      if (!skippedHeading && /^h[1-6]$/.test(localName(block)) && text === document.title) {
        skippedHeading = true;
        continue;
      }
      output.push(text);
      textLength += text.length;
    }
    if (!textLength) output.push("[本页为图片或固定版面，TXT 无法保留图像]");
    output.push("");
  }
  const blob = new Blob([output.join("\n")], { type: EBOOK_FORMATS.txt.mimeType });
  return {
    blob,
    filename: "",
    mimeType: EBOOK_FORMATS.txt.mimeType,
    warnings: ["TXT 仅保留可提取文字，不包含图片、字体和版式。"],
  };
}

async function exportHtml(epub: ParsedEpub, signal?: AbortSignal): Promise<EbookExportResult> {
  const imageData = new Map<string, string>();
  const sourceToData = new Map<string, string>();
  for (const document of epub.documents) {
    for (const image of Array.from(document.body.querySelectorAll("img"))) {
      const source = image.getAttribute("src") ?? "";
      if (!source || source.startsWith("data:")) continue;
      const path = resolvePath(document.path, source);
      const entry = epub.images.find((candidate) => candidate.id === image.getAttribute("data-ebook-image"));
      if (!entry || imageData.has(entry.id)) continue;
      if (signal?.aborted) throw new DOMException("转换已取消", "AbortError");
      const base64 = await blobToBase64(entry.blob);
      const dataUrl = `data:${entry.mimeType};base64,${base64}`;
      imageData.set(entry.id, dataUrl);
      sourceToData.set(path, dataUrl);
    }
  }

  const shell = document.implementation.createHTMLDocument(epub.metadata.title);
  const main = shell.createElement("main");
  const tocEntries: Array<{ id: string; title: string; level: number }> = [];
  for (const [index, document] of epub.documents.entries()) {
    const section = shell.createElement("section");
    section.className = "source-page";
    section.id = `document-${index + 1}`;
    tocEntries.push({ id: section.id, title: document.title, level: 1 });
    for (const child of Array.from(document.body.childNodes)) {
      section.appendChild(shell.importNode(child, true));
    }
    let skippedTitle = false;
    for (const heading of Array.from(section.querySelectorAll("h1,h2,h3,h4,h5,h6"))) {
      const title = normalizedText(heading.textContent);
      if (!title) continue;
      if (!skippedTitle && title === document.title) {
        skippedTitle = true;
        continue;
      }
      const id = `heading-${tocEntries.length + 1}`;
      heading.id = id;
      tocEntries.push({ id, title, level: Math.min(6, Number(localName(heading).slice(1)) || 2) });
    }
    for (const image of Array.from(section.querySelectorAll("img"))) {
      const source = image.getAttribute("src") ?? "";
      if (source.startsWith("data:")) continue;
      const path = resolvePath(document.path, source);
      const dataUrl = sourceToData.get(path);
      if (dataUrl) image.setAttribute("src", dataUrl);
    }
    main.appendChild(section);
  }

  const toc = tocEntries.map((entry) =>
    `<li class="toc-level-${entry.level}"><a href="#${entry.id}">${escapeHtml(entry.title)}</a></li>`,
  ).join("");
  const html = `<!doctype html>
<html lang="${escapeHtml(epub.metadata.language)}"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><title>${escapeHtml(epub.metadata.title)}</title><style>${epub.css}\nbody{max-width:72rem;margin:0 auto;padding:2rem;background:#fffef9;color:#252820}.source-page{break-after:page;margin-bottom:3rem}.source-page .page{height:auto}.source-page .page img{height:auto;max-width:100%}.source-page img{max-width:100%;height:auto}.source-page .cover{min-height:60vh}.book-header{text-align:center;margin-bottom:2rem}.book-header nav{text-align:left;max-width:42rem;margin:2rem auto}.toc{columns:2;line-height:1.8}.toc-level-2{padding-left:1rem}.toc-level-3,.toc-level-4,.toc-level-5,.toc-level-6{padding-left:2rem}.ocr-text{color:transparent;user-select:text}</style></head><body><header class="book-header"><h1>${escapeHtml(epub.metadata.title)}</h1>${epub.metadata.author ? `<p>${escapeHtml(epub.metadata.author)}</p>` : ""}<nav aria-label="目录"><ol class="toc">${toc}</ol></nav></header>${main.innerHTML}</body></html>`;
  return {
    blob: new Blob([html], { type: EBOOK_FORMATS.html.mimeType }),
    filename: "",
    mimeType: EBOOK_FORMATS.html.mimeType,
    warnings: ["HTML 为单文件导出，图片已内嵌，可在浏览器或支持 HTML 的阅读器中打开。"],
  };
}

export async function convertEpubToFormat(
  epubBlob: Blob,
  format: EbookFormat,
  metadata: EbookMetadata,
  onProgress?: (progress: ConversionProgress) => void,
  signal?: AbortSignal,
): Promise<EbookExportResult> {
  if (format === "epub") {
    return { blob: epubBlob, filename: "", mimeType: EBOOK_FORMATS.epub.mimeType, warnings: [] };
  }
  if (format === "mobi" || format === "azw3") throw new Error("MOBI/AZW3 导出器尚未配置");
  if (signal?.aborted) throw new DOMException("转换已取消", "AbortError");
  onProgress?.({ stage: "packaging", percent: 95, currentPage: 0, totalPages: 0, message: `正在读取 EPUB 内容并导出 ${EBOOK_FORMATS[format].label}` });
  const epub = await parseEpub(epubBlob, signal);
  epub.metadata = metadata;
  onProgress?.({ stage: "packaging", percent: 97, currentPage: 0, totalPages: 0, message: `正在生成 ${EBOOK_FORMATS[format].label} 文件` });
  const result = format === "fb2"
    ? await exportFb2(epub, signal)
    : format === "html"
      ? await exportHtml(epub, signal)
      : exportTxt(epub);
  if (signal?.aborted) throw new DOMException("转换已取消", "AbortError");
  return result;
}
