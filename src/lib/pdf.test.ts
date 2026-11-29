import assert from "node:assert/strict";
import test from "node:test";
import { applyOutlineHeadings, linesToParagraphs, polygonUnionArea, type PdfTextPage } from "./pdf";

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
