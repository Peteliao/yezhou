import assert from "node:assert/strict";
import test from "node:test";
import { buildNavigationEntries, preparePageHeadings } from "./navigation";
import type { PdfLine, PdfTextPage } from "./pdf";
import type { PdfOutlineEntry } from "../types";

function line(text: string, x: number, y: number, options: Partial<PdfLine> = {}): PdfLine {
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
    ...options,
  };
}

function page(pageNumber: number, lines: PdfLine[]): PdfTextPage {
  return { pageNumber, width: 600, height: 800, lines };
}

const fallback = [
  { title: "第 1–20 页", page: 1, file: "text/page-0001.xhtml" },
  { title: "第 21–40 页", page: 21, file: "text/page-0021.xhtml" },
];

test("printed contents rebuild a hierarchical navigation without PDF bookmarks", () => {
  const contents = page(3, [
    line("目录", 0.4, 0.08),
    line("第一章 树林", 0.1, 0.2),
    line("1", 0.82, 0.2),
    line("第一节 雾", 0.18, 0.26),
    line("2", 0.82, 0.26),
    line("第二章 河谷", 0.1, 0.32),
    line("10", 0.82, 0.32),
  ]);
  const pages = [
    contents,
    page(8, [line("第一章 树林", 0.3, 0.15, { fontSize: 22 }), line("正文内容", 0.1, 0.3)]),
    page(9, [line("第一节 雾", 0.2, 0.15, { fontSize: 16 }), line("正文内容", 0.1, 0.3)]),
    page(27, [line("第二章 河谷", 0.3, 0.15, { fontSize: 22 }), line("正文内容", 0.1, 0.3)]),
  ].map((entry) => preparePageHeadings(entry, 12));

  const entries = buildNavigationEntries(pages, [], fallback, new Set([8, 9, 27]));
  assert.deepEqual(entries.map((entry) => [entry.title, entry.page, entry.level]), [
    ["第一章 树林", 8, 1],
    ["第一节 雾", 9, 2],
    ["第二章 河谷", 27, 1],
  ]);
  assert.equal(entries[0].file, "text/page-0001.xhtml");
  assert.equal(entries[2].file, "text/page-0021.xhtml");
  assert.ok(entries.every((entry) => entry.anchor?.startsWith("heading-")));
});

test("Chinese numbered chapters nest under parts even when OCR indentation is flat", () => {
  const pages = [
    page(14, [
      line("目录", 0.4, 0.08),
      line("第一部分", 0.45, 0.18),
      line("1", 0.85, 0.18),
      line("一、流浪者的丛林", 0.45, 0.24),
      line("22", 0.85, 0.24),
      line("二、穿过大桥", 0.45, 0.3),
      line("28", 0.85, 0.3),
      line("第二部分", 0.45, 0.36),
      line("167", 0.85, 0.36),
      line("三、会说话的树", 0.45, 0.42),
      line("170", 0.85, 0.42),
    ]),
    page(36, [line("第一部分", 0.4, 0.12, { fontSize: 22 }), line("一、流浪者的丛林", 0.4, 0.2, { fontSize: 20 })]),
    page(42, [line("二、穿过大桥", 0.4, 0.2, { fontSize: 20 })]),
    page(184, [line("第二部分", 0.4, 0.12, { fontSize: 22 }), line("三、会说话的树", 0.4, 0.2, { fontSize: 20 })]),
  ].map((entry) => preparePageHeadings(entry, 12));
  const entries = buildNavigationEntries(pages, [], fallback, new Set([36, 42, 184]));
  assert.deepEqual(entries.map((entry) => [entry.title, entry.level]), [
    ["第一部分", 1],
    ["一、流浪者的丛林", 2],
    ["二、穿过大桥", 2],
    ["第二部分", 1],
    ["三、会说话的树", 2],
  ]);
});

test("multi-page scanned contents match split and spaced chapter headings", () => {
  const pages = [
    page(14, [
      line("第一部分", 0.44, 0.18, { fontSize: 20 }),
      line("一群乌鸦", 0.21, 0.24),
      line("1", 0.85, 0.24),
      line("越过大桥", 0.21, 0.3),
      line("26", 0.85, 0.3),
    ]),
    page(15, [
      line("第二部分", 0.44, 0.18, { fontSize: 20 }),
      line("抓住一只麻雀; 如同一只笼中鸟", 0.21, 0.24),
      line("回家; 父亲的坦白", 0.21, 0.3),
    ]),
    page(16, [line("正文开始", 0.2, 0.2), line("1", 0.85, 0.9)]),
    page(17, [
      line("第一部分", 0.4, 0.08, { fontSize: 22 }),
      line("第 一 章", 0.3, 0.13, { fontSize: 18 }),
      line("一群乌鸦", 0.3, 0.17, { fontSize: 18 }),
      line("正文内容", 0.2, 0.3),
    ]),
    page(177, [
      line("第二部分", 0.4, 0.08, { fontSize: 22 }),
      line("第 十 三 章", 0.3, 0.13, { fontSize: 18 }),
      line("抓住一只麻雀;", 0.3, 0.17, { fontSize: 18 }),
      line("如同一只笼中鸟", 0.3, 0.21, { fontSize: 18 }),
      line("正文内容", 0.2, 0.35),
    ]),
    page(258, [
      line("第 十 八 章", 0.3, 0.13, { fontSize: 18 }),
      line("回家;", 0.3, 0.17, { fontSize: 18 }),
      line("父亲的坦白", 0.3, 0.21, { fontSize: 18 }),
      line("正文内容", 0.2, 0.35),
    ]),
  ].map((entry) => preparePageHeadings(entry, 12));

  const entries = buildNavigationEntries(pages, [], fallback, new Set([17, 177, 258]));
  assert.deepEqual(entries.map((entry) => [entry.title, entry.page, entry.level]), [
    ["第一部分", 17, 1],
    ["一群乌鸦", 17, 2],
    ["第二部分", 177, 1],
    ["抓住一只麻雀; 如同一只笼中鸟", 177, 2],
    ["回家; 父亲的坦白", 258, 2],
  ]);
  assert.equal(entries[1].anchor, "heading-17-3");
  assert.equal(entries[3].anchor, "heading-177-3");
});

test("attached contents page numbers are recognized", () => {
  const pages = [
    page(2, [line("CONTENTS", 0.4, 0.08), line("Chapter 1  Woods........1", 0.1, 0.2), line("Chapter 2  River........10", 0.1, 0.26)]),
    page(5, [line("Chapter 1  Woods", 0.3, 0.15, { fontSize: 20 })]),
    page(14, [line("Chapter 2  River", 0.3, 0.15, { fontSize: 20 })]),
  ].map((entry) => preparePageHeadings(entry, 12));
  const entries = buildNavigationEntries(pages, [], fallback, new Set([5, 14]));
  assert.deepEqual(entries.map((entry) => entry.title), ["Chapter 1  Woods", "Chapter 2  River"]);
});

test("PDF bookmarks remain authoritative and image pages link to the page file", () => {
  const outline: PdfOutlineEntry[] = [
    { title: "第一章 树林", page: 8, level: 1 },
    { title: "第二章 河谷", page: 17, level: 1 },
  ];
  const pages = [
    page(8, [line("第一章 树林", 0.3, 0.15, { fontSize: 22 })]),
    page(17, [line("第二章 河谷", 0.3, 0.15, { fontSize: 22 })]),
  ].map((entry) => preparePageHeadings(entry, 12));
  const entries = buildNavigationEntries(pages, outline, fallback, new Set([8]));
  assert.deepEqual(entries.map((entry) => entry.page), [8, 17]);
  assert.equal(entries[0].anchor, "heading-8-1");
  assert.equal(entries[1].anchor, undefined);
});

test("books without bookmarks or printed contents fall back to page groups", () => {
  const pages = [page(1, [line("普通正文", 0.1, 0.2)])];
  assert.deepEqual(buildNavigationEntries(pages, [], fallback, new Set([1])), fallback);
});
