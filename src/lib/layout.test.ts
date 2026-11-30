import assert from "node:assert/strict";
import test from "node:test";
import { orderLinesByLayout, planPageLayout, type LayoutRegion } from "./layout";
import type { PdfLine, PdfTextPage } from "./pdf";

function line(text: string, x: number, y: number): PdfLine {
  return {
    text,
    x: x * 600,
    y: (1 - y) * 800,
    width: 180,
    fontSize: 12,
    fontFamily: "Serif",
    bold: false,
    gapAfter: 0,
    box: { x, y, width: 0.3, height: 0.02 },
    pageNumber: 1,
  };
}

function region(label: string, readingOrder: number, x: number, y: number, width: number, height: number): LayoutRegion {
  return { label, readingOrder, score: 0.95, x, y, width, height };
}

test("large tables remain complex blocks with searchable text", () => {
  const page: PdfTextPage = {
    pageNumber: 1,
    width: 600,
    height: 800,
    lines: [line("表头项目", 0.2, 0.3), line("单元格内容", 0.2, 0.4)],
  };
  const plan = planPageLayout(page, [region("table", 1, 0.1, 0.2, 0.8, 0.6)]);
  assert.equal(plan.safeToReflow, true);
  const table = plan.blocks.find((block) => block.kind === "complex");
  assert.ok(table && table.kind === "complex");
  assert.deepEqual(table.lines.map((entry) => entry.text), ["表头项目", "单元格内容"]);
});

test("unmatched captions are retained as independent blocks", () => {
  const page: PdfTextPage = {
    pageNumber: 1,
    width: 600,
    height: 800,
    lines: [line("图 3 独立说明", 0.1, 0.7)],
  };
  const plan = planPageLayout(page, [region("figure_title", 2, 0.1, 0.65, 0.3, 0.08)]);
  assert.equal(plan.safeToReflow, true);
  assert.ok(plan.blocks.some((block) => block.kind === "caption" && block.text === "图 3 独立说明"));
});

test("full-page scan text remains reflowable and layout titles retain their hierarchy", () => {
  const page: PdfTextPage = {
    pageNumber: 42,
    width: 600,
    height: 800,
    lines: [line("第 一 章", 0.3, 0.1), line("一群乌鸦", 0.3, 0.16), line("普鲁推着自行车向前走。", 0.15, 0.3)],
  };
  const regions = [
    region("doc_title", 1, 0.2, 0.08, 0.6, 0.12),
    region("text", 2, 0.1, 0.24, 0.8, 0.4),
  ];
  const ordered = orderLinesByLayout(page, regions);
  assert.deepEqual(ordered.slice(0, 2).map((entry) => entry.headingLevel), [1, 1]);
  const plan = planPageLayout({ ...page, lines: ordered }, regions);
  assert.equal(plan.safeToReflow, true);
  assert.deepEqual(plan.blocks.map((block) => block.kind), ["text", "text"]);
  assert.ok(plan.blocks.every((block) => block.kind === "text"));
});

test("scanned illustration pages separate figures from searchable text", () => {
  const page: PdfTextPage = {
    pageNumber: 6,
    width: 600,
    height: 800,
    lines: [line("普鲁推着自行车向前走。", 0.15, 0.75), line("图 1 森林入口", 0.3, 0.12)],
  };
  const plan = planPageLayout(page, [
    region("text", 1, 0.1, 0.68, 0.8, 0.16),
    region("image", 2, 0.1, 0.2, 0.8, 0.44),
    region("figure_title", 3, 0.25, 0.12, 0.5, 0.06),
  ]);
  assert.equal(plan.safeToReflow, true);
  assert.ok(plan.blocks.some((block) => block.kind === "figure"));
  assert.ok(plan.blocks.some((block) => block.kind === "text" && block.lines.some((entry) => entry.text.includes("普鲁"))));
});

test("obvious model column inversions are corrected by geometry", () => {
  const page: PdfTextPage = {
    pageNumber: 1,
    width: 600,
    height: 800,
    lines: [line("左栏", 0.05, 0.2), line("右栏", 0.55, 0.2)],
  };
  const plan = planPageLayout(page, [
    region("text", 1, 0.5, 0.1, 0.4, 0.3),
    region("text", 2, 0.05, 0.1, 0.4, 0.3),
  ]);
  assert.deepEqual(plan.blocks.filter((block) => block.kind === "text").map((block) => block.lines[0].text), ["左栏", "右栏"]);
});
