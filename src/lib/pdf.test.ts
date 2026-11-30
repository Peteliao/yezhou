import assert from "node:assert/strict";
import test from "node:test";
import { OPS } from "pdfjs-dist/legacy/build/pdf.mjs";
import type { PDFPageProxy } from "pdfjs-dist";
import {
  applyOutlineHeadings,
  inspectPageImages,
  linesToParagraphs,
  polygonUnionArea,
  selectAnalysisPages,
  summarizePdfProfiles,
  type PdfTextPage,
} from "./pdf";
import type { PdfPageProfile } from "../types";

function page(pageNumber: number, text: string): PdfTextPage {
  return {
    pageNumber,
    width: 600,
    height: 800,
    lines: [{
      text,
      x: 60,
      y: 700,
      width: 300,
      fontSize: 12,
      fontFamily: "Serif",
      bold: false,
      gapAfter: 0,
      box: { x: 0.1, y: 0.1, width: 0.5, height: 0.02 },
    }],
  };
}

test("outline headings preserve hierarchy even when typography looks like body text", () => {
  const pages = [page(1, "上篇"), page(2, "第一节"), page(3, "正文")];
  const outlined = applyOutlineHeadings(pages, [
    { title: "上篇", page: 1, level: 1 },
    { title: "第一节", page: 2, level: 2 },
  ]);
  assert.equal(outlined[0].lines[0].headingLevel, 1);
  assert.equal(outlined[1].lines[0].headingLevel, 2);
  assert.deepEqual(linesToParagraphs(outlined.flatMap((entry) => entry.lines), 12), ["上篇", "第一节", "正文"]);
});

test("foreground polygon union counts overlaps only once", () => {
  assert.equal(polygonUnionArea([
    [[0, 0], [0.5, 0], [0.5, 0.5], [0, 0.5]],
    [[0.25, 0.25], [0.75, 0.25], [0.75, 0.75], [0.25, 0.75]],
  ]), 0.4375);
});

test("long PDF analysis uses a bounded stratified sample with both endpoints", () => {
  assert.deepEqual(selectAnalysisPages(6), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(selectAnalysisPages(0), []);
  const selected = selectAnalysisPages(454);
  assert.equal(selected.length, 12);
  assert.equal(selected[0], 1);
  assert.equal(selected.at(-1), 454);
  assert.equal(new Set(selected).size, selected.length);
  assert.ok(selected.every((pageNumber, index) => index === 0 || pageNumber > selected[index - 1]));
  assert.ok(selected[1] > 1 && selected.at(-2)! < 454);
});

test("unresolved PDF image objects time out without blocking page analysis", { timeout: 5_000 }, async () => {
  const page = {
    getOperatorList: async () => ({ fnArray: [OPS.paintImageXObject], argsArray: [["img_p0_0"]] }),
    getTextContent: async () => ({ items: [], styles: {} }),
    getViewport: () => ({ width: 600, height: 800, transform: [1, 0, 0, 1, 0, 0] }),
    objs: { get: () => undefined },
  } as unknown as PDFPageProxy;
  const startedAt = performance.now();
  const result = await inspectPageImages(page, 0);
  assert.equal(result.hasImage, true);
  assert.equal(result.sourceDpi, null);
  assert.ok(performance.now() - startedAt < 4_000);
});

test("page inspection reuses operator lists and decoded image objects", async () => {
  const operators = { fnArray: [OPS.paintImageXObject], argsArray: [["img_p0_0"]] };
  let operatorCalls = 0;
  let objectCalls = 0;
  const page = {
    getOperatorList: async () => {
      operatorCalls += 1;
      return operators;
    },
    getTextContent: async () => ({ items: [], styles: {} }),
    getViewport: () => ({ width: 600, height: 800, transform: [1, 0, 0, 1, 0, 0] }),
    objs: {
      get: (_id: string, onResolve: (object: unknown) => void) => {
        objectCalls += 1;
        onResolve({ width: 1200, height: 1600, kind: 1, data: new Uint8Array() });
      },
    },
  } as unknown as PDFPageProxy;
  const imageObjects = new Map();
  const first = await inspectPageImages(page, 0, undefined, undefined, undefined, operators, imageObjects);
  const second = await inspectPageImages(page, 0, undefined, undefined, undefined, operators, imageObjects);
  assert.equal(operatorCalls, 0);
  assert.equal(objectCalls, 1);
  assert.deepEqual(first, second);
});

test("sparse analysis profiles summarize sampled pages instead of empty slots", () => {
  const profile = (pageNumber: number, nativeLength: number, hasImage: boolean): PdfPageProfile => ({
    pageNumber,
    route: nativeLength >= 24 ? "native" : "ocr",
    nativeLength,
    nativeQuality: nativeLength ? 0.96 : 0,
    printableRatio: nativeLength ? 1 : 0,
    glyphAnomalyRate: 0,
    repeatedCharRatio: 0,
    hasImage,
    imageAreaRatio: hasImage ? 1 : 0,
    textAreaRatio: hasImage ? 0 : 0.3,
    vectorAreaRatio: 0,
    textImageOverlapRatio: 0,
    replacementRatio: 0,
    sourceDpi: hasImage ? 210 : null,
    hasVerticalText: false,
    figures: [],
    regions: [],
  });
  const profiles: PdfPageProfile[] = [];
  profiles[0] = profile(1, 500, false);
  profiles[453] = profile(454, 0, true);
  const summary = summarizePdfProfiles(profiles);
  assert.equal(profiles.length, 454);
  assert.equal(summary.textCoverage, 0.5);
  assert.equal(summary.imageCoverage, 0.5);
  assert.equal(summary.kind, "mixed");
});
