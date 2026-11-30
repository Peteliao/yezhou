import assert from "node:assert/strict";
import test from "node:test";
import {
  chooseOcrDpi,
  classifyTextOrientation,
  estimateEffectiveDpi,
  hungarianAssignment,
  inspectTextQuality,
  intersectionOverUnion,
  isHeadingLine,
  isVerticalOcrBox,
  linesToParagraphs,
  matchFiguresToCaptions,
  mergeNativeAndOcrLines,
  minimumAreaRectangle,
  nativeLinesFromItems,
  orderLinesGeometrically,
  pageNeedsOcr,
  routePage,
  rotateNormalizedBox,
  textItemGeometry,
  textQuality,
  type AlgorithmLine,
  type NativeTextItem,
} from "./algorithms";

function item(text: string, x: number, y: number, width = 40, hasEOL = false): NativeTextItem {
  return {
    text,
    x,
    y,
    width,
    height: 12,
    transform: [12, 0, 0, 12, x, y],
    dir: "ltr",
    hasEOL,
    fontName: "Serif",
  };
}

function line(text: string, x: number, y: number, width = 0.4, extra: Partial<AlgorithmLine> = {}): AlgorithmLine {
  return {
    text,
    x,
    y,
    width,
    fontSize: 12,
    box: { x, y, width, height: 0.02 },
    pageNumber: 1,
    ...extra,
  };
}

test("native line reconstruction does not merge separated columns on the same baseline", () => {
  const lines = nativeLinesFromItems([
    item("left column", 20, 700, 90),
    item("right column", 320, 700, 90),
    item("next line", 20, 680, 90, true),
  ], 500, 800, 1);
  assert.equal(lines.length, 3);
  assert.equal(lines[0].text, "left column");
  assert.equal(lines[1].text, "right column");
});

test("native line reconstruction preserves an explicit break inside a baseline", () => {
  const lines = nativeLinesFromItems([
    item("甲", 20, 700, 12),
    item("乙", 34, 700, 12, true),
    item("丙", 48, 700, 12),
  ], 500, 800, 1);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].text, "甲乙");
  assert.equal(lines[1].text, "丙");
});

test("vertical native boxes use the full rotated text extent", () => {
  const vertical = item("竖排文字", 420, 740, 12);
  vertical.transform = [0, -12, 12, 0, 420, 740];
  vertical.dir = "ttb";
  vertical.height = 48;
  const [result] = nativeLinesFromItems([vertical], 500, 800, 2);
  assert.equal(result.writingMode, "vertical");
  assert.ok(Math.abs(result.box!.y - 0.075) < 0.0001);
  assert.ok(Math.abs(result.box!.x - 0.816) < 0.0001);
  assert.ok(Math.abs(result.box!.width - 0.024) < 0.0001);
  assert.ok(Math.abs(result.box!.height - 0.06) < 0.0001);
  assert.equal(result.pageNumber, 2);
});

test("XY-cut reads the left column before the right column", () => {
  const input = [
    line("right one", 0.55, 0.1),
    line("left one", 0.05, 0.1),
    line("right two", 0.55, 0.2),
    line("left two", 0.05, 0.2),
  ];
  assert.deepEqual(orderLinesGeometrically(input).map((entry) => entry.text), ["left one", "left two", "right one", "right two"]);
});

test("rotated boxes stay normalized and explicit reading order is preserved", () => {
  const box = { x: 0.1, y: 0.2, width: 0.3, height: 0.05 };
  const assertBox = (actual: typeof box, expected: typeof box) => {
    for (const key of ["x", "y", "width", "height"] as const) {
      assert.ok(Math.abs(actual[key] - expected[key]) < 0.000001, `${key}: ${actual[key]} != ${expected[key]}`);
    }
  };
  assertBox(rotateNormalizedBox(box, 90), { x: 0.75, y: 0.1, width: 0.05, height: 0.3 });
  assertBox(rotateNormalizedBox(box, 180), { x: 0.6, y: 0.2, width: 0.3, height: 0.05 });
  assertBox(rotateNormalizedBox(box, 270), { x: 0.2, y: 0.6, width: 0.05, height: 0.3 });
  const input = [
    line("first", 0.7, 0.1, 0.2, { readingOrder: 0 }),
    line("second", 0.1, 0.7, 0.2, { readingOrder: 1 }),
  ];
  assert.deepEqual(orderLinesGeometrically(input).map((entry) => entry.text), ["first", "second"]);
});

test("OCR fusion preserves valid native text and accepts a confident repair", () => {
  const native = [
    line("正确原生文字内容需要完整保留不能被识别结果覆盖", 0.1, 0.2, 0.3, { source: "native" }),
    line("乱码\uFFFD文本需要被高置信度识别结果修复", 0.1, 0.4, 0.3, { source: "native" }),
  ];
  const ocr = [
    line("正确原生文字内容需要完整保留不能被识别结果覆盖", 0.1, 0.2, 0.3, { source: "ocr", confidence: 0.99 }),
    line("乱码修复文本需要被高置信度识别结果修复", 0.1, 0.4, 0.3, { source: "ocr", confidence: 0.98 }),
    line("图片内文字", 0.1, 0.6, 0.3, { source: "ocr", confidence: 0.97 }),
  ];
  const merged = mergeNativeAndOcrLines(native, ocr);
  assert.equal(merged[0].text, "正确原生文字内容需要完整保留不能被识别结果覆盖");
  assert.equal(merged[0].source, "native");
  assert.equal(merged[1].text, "乱码修复文本需要被高置信度识别结果修复");
  assert.equal(merged[2].text, "图片内文字");
});

test("OCR quadrilateral orientation recognizes vertical CJK without aspect heuristics alone", () => {
  assert.equal(isVerticalOcrBox([[10, 10], [10, 90], [22, 90], [22, 10]], "竖排文字"), true);
  assert.equal(isVerticalOcrBox([[10, 10], [90, 10], [90, 22], [10, 22]], "横排文字"), false);
});

test("page routing skips OCR for native pages and adapts resolution to source scans", () => {
  assert.equal(routePage({ nativeLength: 500, nativeQuality: 0.95, hasImage: false, imageAreaRatio: 0 }), "native");
  assert.equal(routePage({ nativeLength: 0, nativeQuality: 0, hasImage: true, imageAreaRatio: 0.9 }), "ocr");
  const mixed = routePage({ nativeLength: 500, nativeQuality: 0.95, hasImage: true, imageAreaRatio: 0.03 });
  assert.equal(mixed, "native");
  assert.equal(pageNeedsOcr(mixed, 500, 0.95), false);
  const lowQualityText = routePage({ nativeLength: 500, nativeQuality: 0.76, hasImage: false, imageAreaRatio: 0 });
  assert.equal(lowQualityText, "native");
  assert.equal(pageNeedsOcr(lowQualityText, 500, 0.76), false);
  assert.equal(estimateEffectiveDpi(1736, 2669, 595, 915), 210);
  assert.equal(chooseOcrDpi(210, 12), 210);
  assert.equal(chooseOcrDpi(null, 12), 180);
});

test("cross-page paragraphs continue only when the previous page lacks an ending", () => {
  const first = line("上一页未完的句子", 0.1, 0.8, 0.7, { pageNumber: 1 });
  const second = line("下一页继续完成。", 0.1, 0.1, 0.7, { pageNumber: 2 });
  assert.deepEqual(linesToParagraphs([first, second], 12), ["上一页未完的句子下一页继续完成。"]);
  const third = line("新段落首行。", 0.15, 0.2, 0.7, { pageNumber: 2 });
  assert.deepEqual(linesToParagraphs([first, { ...second, pageNumber: 1 }, third], 12), ["上一页未完的句子下一页继续完成。", "新段落首行。"]);
  const englishFirst = line("The previous page is complete.", 0.1, 0.8, 0.7, { pageNumber: 1 });
  const englishSecond = line("A new paragraph starts here.", 0.1, 0.1, 0.7, { pageNumber: 2 });
  assert.deepEqual(linesToParagraphs([englishFirst, englishSecond], 12), ["The previous page is complete.", "A new paragraph starts here."]);
});

test("heading detection rejects ordinary bold body sentences", () => {
  assert.equal(isHeadingLine(line("第一章 测试", 0.1, 0.2, 0.5, { fontSize: 18 }), 12), true);
  assert.equal(isHeadingLine(line("这是一段加粗的正文而不是标题", 0.1, 0.2, 0.7, { bold: true }), 12), false);
  assert.equal(isHeadingLine(line("短标题", 0.3, 0.2, 0.4, { bold: true, centered: true, fontSize: 13 }), 12), true);
  assert.ok(textQuality("乱码\uFFFD文本") < textQuality("正常文本"));
});

test("text quality exposes glyph anomalies and abnormal repetition without rewriting text", () => {
  const normal = inspectTextQuality("这是一段正常的原生文本，包含标点和数字 123。");
  const broken = inspectTextQuality(`乱码${"\uFFFD".repeat(20)}文本`);
  const repeated = inspectTextQuality("啊".repeat(200));
  const indented = inspectTextQuality(`${" ".repeat(40)}正常段落文本`);
  assert.ok(normal.score >= 0.95);
  assert.equal(indented.repeatedCharRatio, 0);
  assert.equal(normal.glyphAnomalyRate, 0);
  assert.equal(inspectTextQuality("").printableRatio, 0);
  assert.ok(broken.glyphAnomalyRate > 0.5);
  assert.ok(broken.printableRatio < 0.5);
  assert.ok(repeated.repeatedCharRatio > 0.95);
  assert.ok(repeated.score < normal.score);
  assert.equal(routePage({ nativeLength: 200, nativeQuality: repeated.score, hasImage: false, imageAreaRatio: 0 }), "mixed");
  assert.equal(pageNeedsOcr("mixed", 200, repeated.score), true);
});

test("figure captions are assigned one-to-one", () => {
  const figures = [
    { x: 0.1, y: 0.1, width: 0.2, height: 0.2, readingOrder: 1 },
    { x: 0.6, y: 0.1, width: 0.2, height: 0.2, readingOrder: 2 },
  ];
  const captions = [
    { x: 0.65, y: 0.32, width: 0.2, height: 0.03, readingOrder: 2, text: "图 2" },
    { x: 0.15, y: 0.32, width: 0.2, height: 0.03, readingOrder: 1, text: "图 1" },
  ];
  const matches = matchFiguresToCaptions(figures, captions);
  assert.equal(matches.get(0), 1);
  assert.equal(matches.get(1), 0);
});

test("full text matrices preserve shear and normalized page coordinates", () => {
  const transformed = item("倾斜文字", 100, 200, 60);
  transformed.transform = [12, 2, 4, 12, 100, 200];
  const geometry = textItemGeometry(transformed, 500, 800);
  assert.ok(geometry.corners.some(([x, y]) => x > 100 && y < 200));
  assert.ok(geometry.box.x >= 0 && geometry.box.x + geometry.box.width <= 1.000001);
  assert.ok(geometry.box.y >= 0 && geometry.box.y + geometry.box.height <= 1.000001);
});

test("minimum-area rectangles recover skew and preserve baseline orientation", () => {
  const rectangle = minimumAreaRectangle([[10, 12], [92, 4], [100, 20], [18, 28]]);
  assert.ok(Math.abs(rectangle.box.width - 90) < 0.01);
  assert.ok(Math.abs(rectangle.box.height - 25.244549) < 0.01);
  assert.ok(rectangle.box.width > rectangle.box.height);
  for (const [x, y] of rectangle.corners) {
    assert.ok(x >= rectangle.box.x - 0.000001 && x <= rectangle.box.x + rectangle.box.width + 0.000001);
    assert.ok(y >= rectangle.box.y - 0.000001 && y <= rectangle.box.y + rectangle.box.height + 0.000001);
  }
});

test("Hungarian matching minimizes total cost rather than greedily taking the first row", () => {
  const assignment = hungarianAssignment([[1, 2], [1.1, 100]]);
  assert.deepEqual(assignment, [[0, 1], [1, 0]]);
  assert.equal(intersectionOverUnion(
    { x: 0, y: 0, width: 0.5, height: 0.5 },
    { x: 0.25, y: 0, width: 0.5, height: 0.5 },
  ), 1 / 3);
});

test("routing keeps vector diagrams complex and avoids OCR for clean native text", () => {
  assert.equal(routePage({ nativeLength: 20, nativeQuality: 0.96, hasImage: false, imageAreaRatio: 0, textAreaRatio: 0.05, vectorAreaRatio: 0.65 }), "complex");
  assert.equal(pageNeedsOcr("complex", 20, 0.96), false);
  assert.equal(routePage({ nativeLength: 500, nativeQuality: 0.96, hasImage: true, imageAreaRatio: 0.08, textAreaRatio: 0.5 }), "native");
  assert.equal(routePage({ nativeLength: 500, nativeQuality: 0.96, hasImage: true, imageAreaRatio: 0.5, textImageOverlapRatio: 0.22 }), "mixed");
});

test("OCR resolution adapts to source scans, character size and estimated error", () => {
  assert.equal(chooseOcrDpi(200, 12), 210);
  assert.equal(chooseOcrDpi(175, 12), 180);
  assert.equal(chooseOcrDpi(140, 12), 150);
  assert.equal(chooseOcrDpi(null, 24), 150);
  assert.equal(chooseOcrDpi(null, 7), 210);
  assert.equal(chooseOcrDpi(200, 12, 0.3), 210);
  assert.equal(chooseOcrDpi(140, 12, 0.3), 180);
});

test("vertical CJK columns read right-to-left and upside-down text is classified", () => {
  const columns = [
    line("左列下", 0.1, 0.2, 0.05, { writingMode: "vertical" }),
    line("左列上", 0.1, 0.1, 0.05, { writingMode: "vertical" }),
    line("右列下", 0.7, 0.2, 0.05, { writingMode: "vertical" }),
    line("右列上", 0.7, 0.1, 0.05, { writingMode: "vertical" }),
  ];
  assert.deepEqual(orderLinesGeometrically(columns).map((entry) => entry.text), ["右列上", "右列下", "左列上", "左列下"]);
  assert.equal(classifyTextOrientation(180, "English text"), 180);
  assert.equal(classifyTextOrientation(270, "竖排文字"), 270);
});

test("caption numbering takes priority when geometry points to a different figure", () => {
  const figures = [
    { x: 0.1, y: 0.1, width: 0.2, height: 0.2, readingOrder: 1, label: "图 2-1" },
    { x: 0.6, y: 0.1, width: 0.2, height: 0.2, readingOrder: 2, label: "图 2-2" },
  ];
  const captions = [
    { x: 0.65, y: 0.32, width: 0.2, height: 0.03, readingOrder: 1, text: "图 2-1" },
    { x: 0.15, y: 0.32, width: 0.2, height: 0.03, readingOrder: 2, text: "图 2-2" },
  ];
  assert.deepEqual([...matchFiguresToCaptions(figures, captions)], [[0, 0], [1, 1]]);
});

test("text geometry applies translation and shear to all four corners", () => {
  const transformed = item("剪切", 100, 100, 50);
  transformed.height = 10;
  transformed.transform = [10, 0, 5, 10, 100, 100];
  const geometry = textItemGeometry(transformed, 1000, 1000);
  assert.deepEqual(geometry.corners, [[95.52786404500043, 91.05572809000084], [145.52786404500043, 91.05572809000084], [150, 100], [100, 100]]);
  assert.ok(Math.abs(geometry.x - 95.52786404500043) < 0.000001);
  assert.ok(Math.abs(geometry.y - 91.05572809000084) < 0.000001);
  assert.ok(Math.abs(geometry.width - 54.47213595499957) < 0.000001);
  assert.ok(Math.abs(geometry.height - 8.94427190999916) < 0.000001);
  assert.equal(geometry.angle, 0);
  assert.ok(Math.abs(geometry.box.x - 0.09552786404500043) < 0.000001);
  assert.ok(Math.abs(geometry.box.y - 0.9) < 0.000001);
  assert.ok(Math.abs(geometry.box.width - 0.05447213595499957) < 0.000001);
  assert.ok(Math.abs(geometry.box.height - 0.00894427190999916) < 0.000001);
});

test("text geometry clips normalized boxes to the page without moving the far edge", () => {
  const transformed = item("边缘", -10, 10, 20);
  transformed.transform = [10, 0, 0, 10, -10, 10];
  const geometry = textItemGeometry(transformed, 100, 100);
  assert.ok(Math.abs(geometry.box.x - 0) < 0.000001);
  assert.ok(Math.abs(geometry.box.width - 0.1) < 0.000001);
  assert.ok(Math.abs(geometry.box.y - 0.9) < 0.000001);
  assert.ok(Math.abs(geometry.box.height - 0.1) < 0.000001);
});

test("native reconstruction merges continuous rotated baselines but rejects angle changes", () => {
  const radians = 20 * Math.PI / 180;
  const transform: NativeTextItem["transform"] = [
    10 * Math.cos(radians), 10 * Math.sin(radians),
    -10 * Math.sin(radians), 10 * Math.cos(radians),
    100, 200,
  ];
  const first = item("甲", 100, 200, 30);
  const second = item("乙", 100 + 31 * Math.cos(radians), 200 + 31 * Math.sin(radians), 30);
  first.transform = transform;
  second.transform = [...transform.slice(0, 4), second.x, second.y] as NativeTextItem["transform"];
  const [merged] = nativeLinesFromItems([first, second], 500, 800);
  assert.equal(merged.text, "甲乙");
  assert.ok(Math.abs(merged.angle! - 20) < 0.000001);
  assert.ok(merged.width > 30);

  const angled = item("丙", 133, 200, 30);
  angled.transform = [10, 2, -2, 10, 133, 200];
  assert.equal(nativeLinesFromItems([first, angled], 500, 800).length, 2);
});

test("native vertical columns are grouped right-to-left with true combined tops", () => {
  const verticalItem = (text: string, x: number, y: number): NativeTextItem => {
    const result = item(text, x, y, 12);
    result.height = 24;
    result.transform = [0, -12, 12, 0, x, y];
    result.dir = "ttb";
    return result;
  };
  const lines = nativeLinesFromItems([
    verticalItem("左一", 220, 720),
    verticalItem("右二", 420, 690),
    verticalItem("右一", 420, 720),
    verticalItem("左二", 220, 690),
  ], 500, 800);
  assert.deepEqual(lines.map((entry) => entry.text), ["右一右二", "左一左二"]);
  assert.deepEqual(lines.map((entry) => entry.verticalColumn), [0, 1]);
  assert.ok(Math.abs(lines[0].box!.y - 0.1) < 0.000001);
  assert.ok(Math.abs(lines[0].box!.height - 0.0675) < 0.000001);
  assert.ok(Math.abs(lines[1].box!.y - 0.1) < 0.000001);
});

test("minimum rectangle direction handles rotated quadrilaterals and cardinal classes", () => {
  const rectangleAt = (angle: number): Array<[number, number]> => {
    const radians = angle * Math.PI / 180;
    const ux = Math.cos(radians);
    const uy = Math.sin(radians);
    return [[0, 0], [100 * ux, 100 * uy], [100 * ux - 10 * uy, 100 * uy + 10 * ux], [-10 * uy, 10 * ux]];
  };
  const horizontal = minimumAreaRectangle(rectangleAt(20));
  const vertical = minimumAreaRectangle(rectangleAt(80));
  assert.ok(Math.abs(horizontal.angle - 20) < 0.000001);
  assert.ok(Math.abs(vertical.angle - 80) < 0.000001);
  assert.equal(classifyTextOrientation(horizontal.angle, "横排文字"), 0);
  assert.equal(classifyTextOrientation(vertical.angle, "竖排文字"), 90);
  assert.equal(isVerticalOcrBox(rectangleAt(80), "竖排文字"), true);
  assert.equal(isVerticalOcrBox(rectangleAt(20), "横排文字"), false);
  assert.equal(classifyTextOrientation(0, "text"), 0);
  assert.equal(classifyTextOrientation(90, "text"), 90);
});

test("Hungarian assignment supports tall, empty and forbidden-cost matrices", () => {
  assert.deepEqual(hungarianAssignment([[4], [1], [3]]), [[1, 0]]);
  assert.deepEqual(hungarianAssignment([]), []);
  assert.deepEqual(hungarianAssignment([[]]), []);
  assert.deepEqual(hungarianAssignment([[1, Number.POSITIVE_INFINITY], [Number.POSITIVE_INFINITY, 2]]), [[0, 0], [1, 1]]);
});

test("OCR fusion uses a global assignment when text preferences conflict", () => {
  const native = [
    line("abc", 0.1, 0.1, 0.3, { source: "fallback" }),
    line("abd", 0.1, 0.1, 0.3, { source: "fallback" }),
  ];
  const ocr = [
    line("abd", 0.1, 0.1, 0.3, { source: "ocr", confidence: 0.98 }),
    line("abx", 0.1, 0.1, 0.3, { source: "ocr", confidence: 0.98 }),
  ];
  assert.deepEqual(mergeNativeAndOcrLines(native, ocr).map((entry) => entry.text), ["abx", "abd"]);
});

test("OCR fusion rejects distant replacements and deduplicates repeated OCR text", () => {
  const native = [line("短原生", 0.1, 0.1, 0.2, { source: "native", confidence: 0.3 })];
  const distant = line("垃圾框文字", 0.8, 0.8, 0.2, { source: "ocr", confidence: 0.99 });
  const unmatched = mergeNativeAndOcrLines(native, [distant]);
  assert.equal(unmatched[0].text, "短原生");
  assert.equal(unmatched[0].source, "native");
  assert.equal(unmatched[1].text, "垃圾框文字");

  const validNative = [line("重复原生文字", 0.2, 0.2, 0.3, { source: "native" })];
  const duplicates = [
    line("重复原生文字", 0.2, 0.2, 0.3, { source: "ocr", confidence: 0.99 }),
    line("重复原生文字", 0.2, 0.2, 0.3, { source: "ocr", confidence: 0.9 }),
  ];
  const deduplicated = mergeNativeAndOcrLines(validNative, duplicates);
  assert.equal(deduplicated.length, 1);
  assert.equal(deduplicated[0].text, "重复原生文字");
  assert.equal(deduplicated[0].source, "native");
  assert.equal(mergeNativeAndOcrLines(native, []).length, 1);
});

test("OCR DPI thresholds and displayed page dimensions are honored", () => {
  assert.equal(chooseOcrDpi(154, 12), 150);
  assert.equal(chooseOcrDpi(155, 12), 180);
  assert.equal(chooseOcrDpi(194, 12), 180);
  assert.equal(chooseOcrDpi(195, 12), 210);
  assert.equal(chooseOcrDpi(200, 24, 0.05), 150);
  assert.equal(chooseOcrDpi(175, 12, 0.25), 210);
  assert.equal(chooseOcrDpi(140, 24, 0.25), 180);
  assert.equal(estimateEffectiveDpi(1000, 2000, 600, 1200, 400, 800), 180);
  assert.equal(estimateEffectiveDpi(1200, 2400, 600, 1200, Number.POSITIVE_INFINITY, 1200), 144);
  assert.equal(estimateEffectiveDpi(1200, 2400, 0, 1200), null);
});

test("routing uses quality, replacement, scan and vector-area signals", () => {
  assert.equal(routePage({ nativeLength: 300, nativeQuality: 0.5, hasImage: false, imageAreaRatio: 0 }), "mixed");
  assert.equal(routePage({ nativeLength: 300, nativeQuality: 0.95, hasImage: false, imageAreaRatio: 0, replacementRatio: 0.4 }), "mixed");
  assert.equal(routePage({ nativeLength: 5, nativeQuality: 0.4, hasImage: true, imageAreaRatio: 0.9 }), "ocr");
  assert.equal(routePage({ nativeLength: 0, nativeQuality: 0, hasImage: false, imageAreaRatio: 0, vectorAreaRatio: 0.7 }), "complex");
  assert.equal(routePage({ nativeLength: 60, nativeQuality: 0.9, hasImage: true, imageAreaRatio: 0.08, textAreaRatio: 0.3 }), "native");
  assert.equal(pageNeedsOcr("complex", 0, 0), false);
});

test("explicit reading order yields to trusted row, column and multi-column geometry", () => {
  const sameRow = [
    line("right", 0.7, 0.1, 0.2, { readingOrder: 0 }),
    line("left", 0.1, 0.1, 0.2, { readingOrder: 1 }),
  ];
  assert.deepEqual(orderLinesGeometrically(sameRow).map((entry) => entry.text), ["left", "right"]);
  const sameColumn = [
    line("bottom", 0.1, 0.7, 0.2, { readingOrder: 0 }),
    line("top", 0.1, 0.1, 0.2, { readingOrder: 1 }),
  ];
  assert.deepEqual(orderLinesGeometrically(sameColumn).map((entry) => entry.text), ["top", "bottom"]);
  const interleaved = [
    line("right one", 0.7, 0.1, 0.2, { readingOrder: 0 }),
    line("left one", 0.1, 0.1, 0.2, { readingOrder: 1 }),
    line("right two", 0.7, 0.3, 0.2, { readingOrder: 2 }),
    line("left two", 0.1, 0.3, 0.2, { readingOrder: 3 }),
  ];
  assert.deepEqual(orderLinesGeometrically(interleaved).map((entry) => entry.text), ["left one", "left two", "right one", "right two"]);
});

test("vertical geometric ordering reads each column top-to-bottom", () => {
  const lines = [
    line("右下列", 0.7, 0.3, 0.05, { writingMode: "vertical" }),
    line("左上", 0.1, 0.1, 0.05, { writingMode: "vertical" }),
    line("右上", 0.7, 0.1, 0.05, { writingMode: "vertical" }),
  ];
  assert.deepEqual(orderLinesGeometrically(lines).map((entry) => entry.text), ["右上", "右下列", "左上"]);
});

test("heading levels split paragraphs and cross-page position checks prevent false joins", () => {
  const heading = line("二级标题", 0.1, 0.1, 0.3, { headingLevel: 2 });
  assert.equal(isHeadingLine(heading, 12), true);
  assert.deepEqual(linesToParagraphs([
    heading,
    line("正文第一行", 0.1, 0.2, 0.5),
    line("正文第二行", 0.1, 0.24, 0.5),
  ], 12), ["二级标题", "正文第一行正文第二行"]);
  const middle = line("上一页中部未结束", 0.1, 0.4, 0.5, { pageNumber: 1 });
  const top = line("下一页顶部继续", 0.1, 0.1, 0.5, { pageNumber: 2 });
  assert.deepEqual(linesToParagraphs([middle, top], 12), ["上一页中部未结束", "下一页顶部继续"]);
  const bottom = line("上一页底部未结束", 0.1, 0.9, 0.5, { pageNumber: 1 });
  const nextMiddle = line("下一页中部另起", 0.1, 0.4, 0.5, { pageNumber: 2 });
  assert.deepEqual(linesToParagraphs([bottom, nextMiddle], 12), ["上一页底部未结束", "下一页中部另起"]);
});

test("Figure labels parse English letter subfigures and retain one-to-one semantics", () => {
  const figures = [
    { x: 0.1, y: 0.1, width: 0.2, height: 0.2, readingOrder: 1, label: "Figure 2(a)" },
    { x: 0.6, y: 0.1, width: 0.2, height: 0.2, readingOrder: 2, label: "Figure 2(b)" },
  ];
  const captions = [
    { x: 0.15, y: 0.32, width: 0.2, height: 0.03, readingOrder: 2, text: "Figure 2(b)" },
    { x: 0.65, y: 0.32, width: 0.2, height: 0.03, readingOrder: 1, text: "Figure 2(a)" },
  ];
  assert.deepEqual([...matchFiguresToCaptions(figures, captions)], [[0, 1], [1, 0]]);
});

test("native merging compares each chunk with the immediately preceding baseline", () => {
  const atAngle = (text: string, angle: number, x: number, y: number): NativeTextItem => {
    const radians = angle * Math.PI / 180;
    const result = item(text, x, y, 30);
    result.transform = [10 * Math.cos(radians), 10 * Math.sin(radians), -10 * Math.sin(radians), 10 * Math.cos(radians), x, y];
    return result;
  };
  const middleRadians = 4 * Math.PI / 180;
  const lines = nativeLinesFromItems([
    atAngle("甲", 0, 100, 200),
    atAngle("乙", 4, 131, 200),
    atAngle("丙", 8, 100 + 62 * Math.cos(middleRadians), 200 + 62 * Math.sin(middleRadians)),
  ], 500, 800);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].text, "甲乙丙");
});

test("degenerate minimum rectangles preserve line direction", () => {
  const vertical = minimumAreaRectangle([[10, 10], [10, 50]]);
  const horizontal = minimumAreaRectangle([[10, 10], [50, 10]]);
  assert.equal(vertical.angle, 90);
  assert.equal(vertical.box.width, 40);
  assert.equal(vertical.box.height, 0);
  assert.equal(horizontal.angle, 0);
  assert.equal(isVerticalOcrBox([[10, 10], [10, 50]], "竖排"), true);
  assert.equal(isVerticalOcrBox([[10, 10], [50, 10]], "横排"), false);
});
