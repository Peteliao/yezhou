import assert from "node:assert/strict";
import test from "node:test";
import JSZip from "jszip";
import { convertPdfToEbook } from "./epub";
import type { ConversionSettings, PdfAnalysis } from "../types";

function textAt(text: string, x: number, y: number, size: number): string {
  return `BT /F1 ${size} Tf 1 0 0 1 ${x} ${y} Tm (${text}) Tj ET`;
}

function createPdf(): Uint8Array<ArrayBuffer> {
  const contents = [
    [
      textAt("CONTENTS", 240, 760, 20),
      textAt("Chapter 1 Woods........2", 72, 700, 14),
      textAt("Section 1 River........2", 100, 680, 12),
      textAt("Chapter 2 Valley........3", 72, 660, 14),
    ].join("\n"),
    [
      textAt("Chapter 1 Woods", 220, 730, 24),
      textAt("Section 1 River", 72, 690, 16),
      textAt("The river runs through the forest.", 72, 660, 12),
    ].join("\n"),
    [
      textAt("Chapter 2 Valley", 220, 730, 24),
      textAt("The valley is quiet at dawn.", 72, 700, 12),
    ].join("\n"),
  ];
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 5 0 R 7 0 R] /Count 3 >>",
  ];
  for (const content of contents) {
    const pageId = objects.length + 1;
    const contentId = pageId + 1;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 9 0 R >> >> /Contents ${contentId} 0 R >>`);
    objects.push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  }
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(pdf);
}

const settings: ConversionSettings = {
  title: "Fixture",
  author: "Test",
  language: "en",
  mode: "auto",
  dpi: 180,
  quality: 0.9,
  layoutAnalysis: false,
  ocr: false,
  ocrLanguage: "en",
  ocrModel: "tiny",
  pagesPerSection: 20,
  includeCover: false,
  removeTrailingInfo: false,
  removeQrCodes: false,
  verticalMode: "ask",
  scriptMode: "keep",
  outputFormat: "epub",
};

const analysis: PdfAnalysis = {
  title: "Fixture",
  author: "Test",
  pageCount: 3,
  fileSize: 0,
  kind: "text",
  textCoverage: 1,
  imageCoverage: 0,
  detectedLanguage: "en",
  hasVerticalText: false,
  hasTrailingInfoPage: false,
  hasIllustrations: false,
  recommendedOcrDpi: 180,
  estimatedBodyFontSize: 12,
  pageProfiles: [],
  outline: [],
  coverBlob: null,
};

test("converted EPUB uses printed chapter hierarchy with resolvable heading anchors", async () => {
  const previousDocument = globalThis.document;
  Object.defineProperty(globalThis, "document", { configurable: true, value: { baseURI: import.meta.url } });
  try {
    const result = await convertPdfToEbook(new File([createPdf()], "fixture.pdf", { type: "application/pdf" }), settings, analysis, () => {});
    assert.equal(result.mode, "reflow");
    assert.deepEqual(result.chapters.map((entry) => [entry.title, entry.level]), [
      ["Chapter 1 Woods", 1],
      ["Section 1 River", 2],
      ["Chapter 2 Valley", 1],
    ]);

    const zip = await JSZip.loadAsync(await result.blob.arrayBuffer());
    assert.equal(zip.file("OEBPS/images/page-0002.jpg"), null);
    const nav = await zip.file("OEBPS/nav.xhtml")!.async("string");
    assert.match(nav, /<ol>[\s\S]*Section 1 River[\s\S]*<\/ol>/);
    for (const entry of result.chapters) {
      const href = `${entry.file}${entry.anchor ? `#${entry.anchor}` : ""}`;
      assert.ok(nav.includes(`href="${href}"`), `navigation link missing: ${href}`);
      const xhtml = await zip.file(`OEBPS/${entry.file}`)!.async("string");
      assert.ok(xhtml.includes(`id="${entry.anchor}"`), `heading anchor missing for ${entry.title}: ${entry.anchor}`);
    }
  } finally {
    if (previousDocument) Object.defineProperty(globalThis, "document", { configurable: true, value: previousDocument });
    else Reflect.deleteProperty(globalThis, "document");
  }
});
