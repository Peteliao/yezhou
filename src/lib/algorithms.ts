export interface NormalizedBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface TextItemGeometry {
  x: number;
  y: number;
  width: number;
  height: number;
  angle: number;
  corners: Array<[number, number]>;
  box: NormalizedBox;
}

export interface MinimumAreaRectangle {
  box: NormalizedBox;
  angle: number;
  corners: Array<[number, number]>;
}

export interface AlgorithmLine {
  text: string;
  x: number;
  y: number;
  width: number;
  fontSize: number;
  fontFamily?: string;
  bold?: boolean;
  centered?: boolean;
  gapAfter?: number;
  layoutTitle?: boolean;
  source?: "native" | "ocr" | "fallback";
  confidence?: number;
  writingMode?: "horizontal" | "vertical";
  verticalColumn?: number;
  readingOrder?: number;
  box?: NormalizedBox;
  pageNumber?: number;
  angle?: number;
  headingLevel?: number;
}

export interface NativeTextItem {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  transform: [number, number, number, number, number, number];
  dir: string;
  hasEOL: boolean;
  fontName: string;
}

export interface NativeLine extends AlgorithmLine {
  rawHeight: number;
  hasEOL: boolean;
}

export interface PageRoutingInput {
  nativeLength: number;
  nativeQuality: number;
  hasImage: boolean;
  imageAreaRatio: number;
  textAreaRatio?: number;
  vectorAreaRatio?: number;
  textImageOverlapRatio?: number;
  replacementRatio?: number;
}

export type PageRoute = "native" | "ocr" | "mixed" | "complex";
export type TextOrientation = 0 | 90 | 180 | 270;

export interface FigureRegion {
  x: number;
  y: number;
  width: number;
  height: number;
  readingOrder: number;
  number?: number | string;
  label?: string;
}

export interface CaptionRegion extends FigureRegion {
  text: string;
}

interface NativeLineGeometry {
  geometry: TextItemGeometry;
  start: [number, number];
  end: [number, number];
  unit: [number, number];
  fontSize: number;
  angle: number;
}

const nativeLineGeometries = new WeakMap<NativeLine, NativeLineGeometry>();
const clamp = (value: number, min = 0, max = 1) => Math.min(max, Math.max(min, value));
const finiteOr = (value: number | undefined, fallback: number) => Number.isFinite(value) ? value! : fallback;
const normalizeAngle = (angle: number) => ((angle % 360) + 360) % 360;

export function meaningfulLength(text: string): number {
  return text.replace(/[\s\u0000\u00ad]/g, "").length;
}

export function appendText(previous: string, next: string): string {
  if (!previous) return next;
  if (/\s$/.test(previous) || /^\s/.test(next)) return previous + next;
  if (/[\u3400-\u9fff\u3040-\u30ff가-힣]$/.test(previous)) return previous + next;
  if (/[A-Za-z0-9,.;:!?]$/.test(previous) && /^[A-Za-z0-9]/.test(next)) return `${previous} ${next}`;
  return previous + next;
}

export function classifyTextOrientation(angle: number, _text: string): TextOrientation {
  const normalized = normalizeAngle(finiteOr(angle, 0));
  return (Math.round(normalized / 90) * 90 % 360) as TextOrientation;
}

export function isVerticalTextItem(item: { dir: string; transform: ArrayLike<number> }): boolean {
  const { 0: a, 1: b, 2: c, 3: d } = item.transform;
  // dir identifies vertical writing even when the whole page is rotated. The
  // matrix fallback only accepts a near-vertical advance, so arbitrary text
  // rotation is not mistaken for a change of writing mode.
  return item.dir === "ttb" || (Math.abs(b) > Math.abs(a) * 2 && Math.abs(c) < Math.abs(d) * 1.25);
}

function makeBox(
  x: number,
  y: number,
  width: number,
  height: number,
  pageWidth: number,
  pageHeight: number,
): NormalizedBox {
  const safeWidth = Math.max(0.000001, pageWidth);
  const safeHeight = Math.max(0.000001, pageHeight);
  const left = clamp(x / safeWidth);
  const right = clamp((x + width) / safeWidth);
  const top = clamp(1 - (y + height) / safeHeight);
  const bottom = clamp(1 - y / safeHeight);
  return {
    x: left,
    y: top,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
  };
}

function axisAlignedGeometry(
  corners: Array<[number, number]>,
  angle: number,
  pageWidth: number,
  pageHeight: number,
): TextItemGeometry {
  const xs = corners.map((point) => point[0]);
  const ys = corners.map((point) => point[1]);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  const width = Math.max(...xs) - x;
  const height = Math.max(...ys) - y;
  return { x, y, width, height, angle, corners, box: makeBox(x, y, width, height, pageWidth, pageHeight) };
}

export function textItemGeometry(item: NativeTextItem, pageWidth: number, pageHeight: number): TextItemGeometry {
  const [a, b, c, d, e, f] = item.transform;
  const vertical = isVerticalTextItem(item);
  // PDF.js reports width/height in page units, while the matrix maps glyph
  // units. Normalize each local extent before applying all six coefficients.
  const advanceScale = Math.hypot(item.transform[0], item.transform[1]);
  const thicknessScale = Math.hypot(item.transform[2], item.transform[3]);
  const advance = advanceScale > 0 ? Math.max(0, vertical ? item.height : item.width) / advanceScale : 0;
  const thickness = thicknessScale > 0 ? Math.max(0, vertical ? item.width : item.height) / thicknessScale : 0;
  const local: Array<[number, number]> = [
    [0, -thickness],
    [advance, -thickness],
    [advance, 0],
    [0, 0],
  ];
  const corners = local.map(([x, y]): [number, number] => [
    a * x + c * y + e,
    b * x + d * y + f,
  ]);
  return axisAlignedGeometry(corners, normalizeAngle(Math.atan2(b, a) * 180 / Math.PI), pageWidth, pageHeight);
}

function nativeLineGeometry(item: NativeTextItem, pageWidth: number, pageHeight: number): NativeLineGeometry {
  const geometry = textItemGeometry(item, pageWidth, pageHeight);
  const vertical = isVerticalTextItem(item);
  const length = Math.hypot(item.transform[0], item.transform[1]);
  const unit: [number, number] = length > 0
    ? [item.transform[0] / length, item.transform[1] / length]
    : [1, 0];
  return {
    geometry,
    start: geometry.corners[3],
    end: geometry.corners[2],
    unit,
    fontSize: Math.max(1, vertical ? length : Math.hypot(item.transform[2], item.transform[3])),
    angle: geometry.angle,
  };
}

function combineItemGeometry(first: TextItemGeometry, second: TextItemGeometry, pageWidth: number, pageHeight: number): TextItemGeometry {
  return axisAlignedGeometry([...first.corners, ...second.corners], first.angle, pageWidth, pageHeight);
}

function angleDifference(first: number, second: number): number {
  const difference = Math.abs(normalizeAngle(first) - normalizeAngle(second)) % 180;
  return Math.min(difference, 180 - difference);
}

function fallbackNativeLineGeometry(current: NativeLine): NativeLineGeometry {
  const angle = normalizeAngle(finiteOr(current.angle, 0)) * Math.PI / 180;
  const unit: [number, number] = [Math.cos(angle), Math.sin(angle)];
  const center: [number, number] = [current.x + current.width / 2, current.y + current.rawHeight / 2];
  const half = current.width / 2;
  return {
    geometry: axisAlignedGeometry([
      [current.x, current.y],
      [current.x + current.width, current.y],
      [current.x + current.width, current.y + current.rawHeight],
      [current.x, current.y + current.rawHeight],
    ], current.angle ?? 0, 1, 1),
    start: [center[0] - unit[0] * half, center[1] - unit[1] * half],
    end: [center[0] + unit[0] * half, center[1] + unit[1] * half],
    unit,
    fontSize: Math.max(1, current.fontSize),
    angle: current.angle ?? 0,
  };
}

export function canMergeNativeLine(current: NativeLine, item: NativeTextItem, pageWidth = 1, pageHeight = 1): boolean {
  if (current.hasEOL || current.writingMode === "vertical" || isVerticalTextItem(item)) return false;
  const previous = nativeLineGeometries.get(current) ?? fallbackNativeLineGeometry(current);
  const next = nativeLineGeometry(item, pageWidth, pageHeight);
  if (angleDifference(previous.angle, next.angle) > 6) return false;
  const dx = next.start[0] - previous.end[0];
  const dy = next.start[1] - previous.end[1];
  const along = dx * previous.unit[0] + dy * previous.unit[1];
  const across = Math.abs(dx * -previous.unit[1] + dy * previous.unit[0]);
  const projectedLength = (next.end[0] - next.start[0]) * previous.unit[0]
    + (next.end[1] - next.start[1]) * previous.unit[1];
  const maxGap = Math.max(previous.fontSize * 1.8, Math.hypot(item.width, item.height) * 0.5);
  return across <= Math.max(1.5, previous.fontSize * 0.45)
    && along >= -previous.fontSize * 0.35
    && along <= maxGap
    && projectedLength > 0;
}

export function rotateNormalizedBox(box: NormalizedBox, rotation: number): NormalizedBox {
  const normalized = normalizeAngle(rotation);
  if (normalized === 90) {
    return { x: 1 - box.y - box.height, y: box.x, width: box.height, height: box.width };
  }
  if (normalized === 180) {
    return { x: 1 - box.x - box.width, y: box.y, width: box.width, height: box.height };
  }
  if (normalized === 270) {
    return { x: box.y, y: 1 - box.x - box.width, width: box.height, height: box.width };
  }
  return { ...box };
}

export function nativeLinesFromItems(
  items: NativeTextItem[],
  pageWidth: number,
  pageHeight: number,
  pageNumber?: number,
): NativeLine[] {
  const horizontal: NativeLine[] = [];
  const verticalItems: Array<{ item: NativeTextItem; geometry: NativeLineGeometry }> = [];
  let current: NativeLine | null = null;
  let currentGeometry: NativeLineGeometry | null = null;

  for (const item of items) {
    const text = item.text.replace(/[\u0000]/g, "").trimEnd();
    if (!text.trim()) continue;
    const geometry = nativeLineGeometry(item, pageWidth, pageHeight);
    const vertical = isVerticalTextItem(item);
    const bold = /bold|black|heavy|semibold/i.test(item.fontName);
    if (vertical) {
      verticalItems.push({ item, geometry });
      current = null;
      currentGeometry = null;
      continue;
    }

    if (current && currentGeometry && canMergeNativeLine(current, item, pageWidth, pageHeight)) {
      const previousGeometry: NativeLineGeometry = currentGeometry;
      const mergedGeometry: NativeLineGeometry = {
        ...previousGeometry,
        geometry: combineItemGeometry(previousGeometry.geometry, geometry.geometry, pageWidth, pageHeight),
        end: geometry.end,
        unit: geometry.unit,
        angle: geometry.angle,
      };
      current.text = appendText(current.text, text.trimStart());
      currentGeometry = mergedGeometry;
      nativeLineGeometries.set(current, mergedGeometry);
      current.x = mergedGeometry.geometry.x;
      current.y = mergedGeometry.geometry.y;
      current.width = mergedGeometry.geometry.width;
      current.rawHeight = mergedGeometry.geometry.height;
      current.box = mergedGeometry.geometry.box;
      current.fontSize = Math.max(current.fontSize, geometry.fontSize);
      current.bold ||= bold;
      current.hasEOL ||= item.hasEOL;
      current.centered = Math.abs(current.x + current.width / 2 - pageWidth / 2) <= pageWidth * 0.08;
      continue;
    }

    const rawHeight = geometry.geometry.height;
    current = {
      text: text.trimStart(),
      x: geometry.geometry.x,
      y: geometry.geometry.y,
      width: geometry.geometry.width,
      fontSize: geometry.fontSize,
      fontFamily: item.fontName,
      bold,
      centered: Math.abs(geometry.geometry.x + geometry.geometry.width / 2 - pageWidth / 2) <= pageWidth * 0.08
        && geometry.geometry.width < pageWidth * 0.8,
      rawHeight,
      hasEOL: item.hasEOL,
      source: "native",
      writingMode: "horizontal",
      box: geometry.geometry.box,
      pageNumber,
      angle: geometry.angle,
    };
    currentGeometry = geometry;
    nativeLineGeometries.set(current, geometry);
    horizontal.push(current);
  }

  const columns: Array<Array<{ item: NativeTextItem; geometry: NativeLineGeometry }>> = [];
  const orderedVertical = [...verticalItems].sort((first, second) =>
    second.geometry.geometry.x + second.geometry.geometry.width / 2
      - first.geometry.geometry.x - first.geometry.geometry.width / 2
    || second.geometry.geometry.y - first.geometry.geometry.y);
  for (const entry of orderedVertical) {
    const center = entry.geometry.geometry.x + entry.geometry.geometry.width / 2;
    const column = columns.find((entries) => {
      const first = entries[0].geometry;
      const firstCenter = first.geometry.x + first.geometry.width / 2;
      return Math.abs(firstCenter - center) <= Math.max(2, first.fontSize * 0.6);
    });
    if (column) column.push(entry);
    else columns.push([entry]);
  }

  const vertical: NativeLine[] = columns.map((column, columnIndex) => {
    const downward = Math.sin(column[0].geometry.angle * Math.PI / 180) < 0;
    column.sort((first, second) => downward
      ? second.geometry.geometry.y - first.geometry.geometry.y || first.geometry.geometry.x - second.geometry.geometry.x
      : first.geometry.geometry.y - second.geometry.geometry.y || second.geometry.geometry.x - first.geometry.geometry.x);
    const combined = column.map((entry) => entry.geometry.geometry).reduce((first, second) =>
      combineItemGeometry(first, second, pageWidth, pageHeight));
    const text = column.map((entry) => entry.item.text).join("");
    return {
      text,
      x: combined.x,
      y: combined.y,
      width: combined.width,
      fontSize: Math.max(...column.map((entry) => entry.geometry.fontSize)),
      fontFamily: column[0].item.fontName,
      bold: column.some((entry) => /bold|black|heavy|semibold/i.test(entry.item.fontName)),
      rawHeight: combined.height,
      hasEOL: true,
      source: "native",
      writingMode: "vertical",
      verticalColumn: columnIndex,
      box: combined.box,
      pageNumber,
      angle: classifyTextOrientation(combined.angle, text),
    };
  });

  return [...horizontal, ...vertical];
}

export function lineBounds(line: AlgorithmLine, pageWidth = 1, pageHeight = 1): NormalizedBox {
  if (line.box) {
    const x = clamp(line.box.x);
    const y = clamp(line.box.y);
    return {
      x,
      y,
      width: Math.max(0, clamp(line.box.x + line.box.width) - x),
      height: Math.max(0, clamp(line.box.y + line.box.height) - y),
    };
  }
  const width = Math.max(line.width, line.fontSize * 0.5);
  const height = Math.max(line.fontSize * 1.1, line.fontSize);
  const x = clamp(line.x / pageWidth);
  const y = clamp(1 - (line.y + height) / pageHeight);
  return {
    x,
    y,
    width: Math.max(0, clamp((line.x + width) / pageWidth) - x),
    height: Math.max(0, clamp(1 - line.y / pageHeight) - y),
  };
}

export function intersectionOverUnion(first: NormalizedBox, second: NormalizedBox): number {
  const width = Math.max(0, Math.min(first.x + first.width, second.x + second.width) - Math.max(first.x, second.x));
  const height = Math.max(0, Math.min(first.y + first.height, second.y + second.height) - Math.max(first.y, second.y));
  const intersection = width * height;
  const union = first.width * first.height + second.width * second.height - intersection;
  return union > 0 ? clamp(intersection / union) : 0;
}

export function hungarianAssignment(costs: number[][]): Array<[number, number]> {
  const rowCount = costs.length;
  const columnCount = rowCount ? costs[0].length : 0;
  if (!rowCount || !columnCount) return [];
  const transposed = rowCount > columnCount;
  const n = Math.min(rowCount, columnCount);
  const m = Math.max(rowCount, columnCount);
  let scale = 1;
  for (const row of costs) {
    for (const cost of row) {
      if (Number.isFinite(cost)) scale = Math.max(scale, Math.abs(cost));
    }
  }
  const forbiddenCost = scale * (n + m + 1) * 4;
  const forbidden = Number.isFinite(forbiddenCost) ? forbiddenCost : Number.MAX_VALUE;
  const value = (row: number, column: number) => {
    const cost = transposed ? costs[column]?.[row] : costs[row]?.[column];
    return Number.isFinite(cost) ? cost! : forbidden;
  };
  const u = Array<number>(n + 1).fill(0);
  const v = Array<number>(m + 1).fill(0);
  const p = Array<number>(m + 1).fill(0);
  const way = Array<number>(m + 1).fill(0);

  for (let row = 1; row <= n; row += 1) {
    p[0] = row;
    let column0 = 0;
    const minValue = Array<number>(m + 1).fill(Number.POSITIVE_INFINITY);
    const used = Array<boolean>(m + 1).fill(false);
    do {
      used[column0] = true;
      const row0 = p[column0];
      let delta = Number.POSITIVE_INFINITY;
      let column1 = 0;
      for (let column = 1; column <= m; column += 1) {
        if (used[column]) continue;
        const current = value(row0 - 1, column - 1) - u[row0] - v[column];
        if (current < minValue[column]) {
          minValue[column] = current;
          way[column] = column0;
        }
        if (minValue[column] < delta) {
          delta = minValue[column];
          column1 = column;
        }
      }
      for (let column = 0; column <= m; column += 1) {
        if (used[column]) {
          u[p[column]] += delta;
          v[column] -= delta;
        } else {
          minValue[column] -= delta;
        }
      }
      column0 = column1;
    } while (p[column0] !== 0);
    do {
      const column1 = way[column0];
      p[column0] = p[column1];
      column0 = column1;
    } while (column0 !== 0);
  }

  const assignment: Array<[number, number]> = [];
  for (let column = 1; column <= m; column += 1) {
    if (!p[column]) continue;
    const row = p[column] - 1;
    assignment.push(transposed ? [column - 1, row] : [row, column - 1]);
  }
  return assignment.sort((first, second) => first[0] - second[0]);
}

function centerDistance(first: NormalizedBox, second: NormalizedBox): number {
  return Math.hypot(
    first.x + first.width / 2 - second.x - second.width / 2,
    first.y + first.height / 2 - second.y - second.height / 2,
  );
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function verticalCut<T extends AlgorithmLine>(lines: T[], pageWidth: number, pageHeight: number): [T[], T[]] | null {
  const bounds = lines.map((line) => lineBounds(line, pageWidth, pageHeight));
  const intervals = bounds
    .map((box) => ({ left: box.x, right: box.x + box.width, index: box.x + box.width / 2 }))
    .sort((a, b) => a.left - b.left);
  const merged: Array<{ left: number; right: number }> = [];
  for (const interval of intervals) {
    const previous = merged[merged.length - 1];
    if (previous && interval.left <= previous.right + 0.006) previous.right = Math.max(previous.right, interval.right);
    else merged.push({ left: interval.left, right: interval.right });
  }
  let best: { gap: number; position: number } | null = null;
  const minGap = Math.max(0.012, median(bounds.map((box) => box.height)) * 0.85);
  for (let index = 1; index < merged.length; index += 1) {
    const gap = merged[index].left - merged[index - 1].right;
    if (gap >= minGap && (!best || gap > best.gap)) best = { gap, position: (merged[index].left + merged[index - 1].right) / 2 };
  }
  if (!best) return null;
  const left = lines.filter((line) => {
    const box = lineBounds(line, pageWidth, pageHeight);
    return box.x + box.width / 2 <= best.position;
  });
  const right = lines.filter((line) => !left.includes(line));
  return left.length && right.length && Math.max(left.length, right.length) < lines.length ? [left, right] : null;
}

function horizontalCut<T extends AlgorithmLine>(lines: T[], pageWidth: number, pageHeight: number): [T[], T[]] | null {
  const bounds = lines.map((line) => lineBounds(line, pageWidth, pageHeight));
  const sorted = bounds.sort((a, b) => a.y - b.y);
  let best: { gap: number; position: number } | null = null;
  const minGap = Math.max(0.006, median(bounds.map((box) => box.height)) * 0.4);
  for (let index = 1; index < sorted.length; index += 1) {
    const previousBottom = Math.max(...sorted.slice(0, index).map((box) => box.y + box.height));
    const gap = sorted[index].y - previousBottom;
    if (gap >= minGap && (!best || gap > best.gap)) best = { gap, position: (sorted[index].y + previousBottom) / 2 };
  }
  if (!best) return null;
  const top = lines.filter((line) => {
    const box = lineBounds(line, pageWidth, pageHeight);
    return box.y + box.height / 2 <= best.position;
  });
  const bottom = lines.filter((line) => !top.includes(line));
  return top.length && bottom.length && Math.max(top.length, bottom.length) < lines.length ? [top, bottom] : null;
}

function xyCut<T extends AlgorithmLine>(lines: T[], pageWidth: number, pageHeight: number, depth = 0): T[] {
  if (lines.length <= 1 || depth >= 8) return lines;
  const columns = verticalCut(lines, pageWidth, pageHeight);
  if (columns) return [...xyCut(columns[0], pageWidth, pageHeight, depth + 1), ...xyCut(columns[1], pageWidth, pageHeight, depth + 1)];
  const rows = horizontalCut(lines, pageWidth, pageHeight);
  if (rows) return [...xyCut(rows[0], pageWidth, pageHeight, depth + 1), ...xyCut(rows[1], pageWidth, pageHeight, depth + 1)];
  return [...lines].sort((a, b) => {
    const first = lineBounds(a, pageWidth, pageHeight);
    const second = lineBounds(b, pageWidth, pageHeight);
    return first.y - second.y || first.x - second.x;
  });
}

function groupVerticalColumns<T extends AlgorithmLine>(lines: T[]): T[][] {
  const columns: T[][] = [];
  const entries = lines.map((line) => {
    const box = lineBounds(line);
    return { line, center: box.x + box.width / 2, top: box.y, width: box.width };
  }).sort((a, b) => b.center - a.center || b.top - a.top);
  for (const entry of entries) {
    const column = columns.find((items) => {
      const first = lineBounds(items[0]);
      return Math.abs(first.x + first.width / 2 - entry.center) <= Math.max(0.012, Math.min(first.width, entry.width) * 0.75);
    });
    if (column) column.push(entry.line);
    else columns.push([entry.line]);
  }
  return columns.map((column, index) => column.map((line) => ({ ...line, verticalColumn: index } as T)).sort((a, b) => {
    const first = lineBounds(a);
    const second = lineBounds(b);
    return first.y - second.y || first.x - second.x;
  }));
}

function constrainedExplicitOrder<T extends AlgorithmLine>(lines: T[], pageWidth: number, pageHeight: number): T[] {
  const explicit = [...lines].sort((a, b) => a.readingOrder! - b.readingOrder!);
  const columns = verticalCut(explicit, pageWidth, pageHeight);
  // Multiple lines in each column are strong evidence that an interleaved
  // explicit order is wrong. Sparse/diagonal explicit layouts remain intact.
  if (columns && columns[0].length >= 2 && columns[1].length >= 2) return xyCut(explicit, pageWidth, pageHeight);

  const edges = Array.from({ length: explicit.length }, () => new Set<number>());
  const indegree = Array<number>(explicit.length).fill(0);
  const addEdge = (from: number, to: number) => {
    if (from === to || edges[from].has(to)) return;
    edges[from].add(to);
    indegree[to] += 1;
  };
  const bounds = explicit.map((line) => lineBounds(line, pageWidth, pageHeight));
  for (let first = 0; first < explicit.length; first += 1) {
    for (let second = first + 1; second < explicit.length; second += 1) {
      const a = bounds[first];
      const b = bounds[second];
      const verticalOverlap = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
      const horizontalOverlap = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
      if (verticalOverlap >= Math.min(a.height, b.height) * 0.65 && a.x !== b.x) {
        addEdge(a.x < b.x ? first : second, a.x < b.x ? second : first);
      }
      if (horizontalOverlap >= Math.min(a.width, b.width) * 0.65 && a.y !== b.y) {
        addEdge(a.y < b.y ? first : second, a.y < b.y ? second : first);
      }
    }
  }
  const remaining = new Set(explicit.map((_, index) => index));
  const ordered: T[] = [];
  while (remaining.size) {
    const next = [...remaining].sort((a, b) => explicit[a].readingOrder! - explicit[b].readingOrder!)[0];
    if (indegree[next] > 0) return xyCut(explicit, pageWidth, pageHeight);
    remaining.delete(next);
    ordered.push(explicit[next]);
    for (const target of edges[next]) indegree[target] -= 1;
  }
  return ordered;
}

export function orderLinesGeometrically<T extends AlgorithmLine>(lines: T[], pageWidth = 1, pageHeight = 1): T[] {
  if (lines.length <= 1) return [...lines];
  const vertical = lines.filter((line) => line.writingMode === "vertical" || line.verticalColumn !== undefined);
  if (vertical.length >= Math.max(2, lines.length * 0.45)) {
    const horizontal = lines.filter((line) => !vertical.includes(line));
    const verticalTop = Math.max(...vertical.map((line) => line.y));
    const leading = horizontal.filter((line) => line.y >= verticalTop - line.fontSize);
    const trailing = horizontal.filter((line) => line.y < verticalTop - line.fontSize);
    return [
      ...xyCut(leading, pageWidth, pageHeight),
      ...groupVerticalColumns(vertical).flat(),
      ...xyCut(trailing, pageWidth, pageHeight),
    ];
  }
  if (lines.every((line) => line.readingOrder !== undefined)) {
    return constrainedExplicitOrder(lines, pageWidth, pageHeight);
  }
  return xyCut(lines, pageWidth, pageHeight);
}

export function withLineGaps<T extends AlgorithmLine>(lines: T[]): T[] {
  return lines.map((line, index) => {
    const next = lines[index + 1];
    return {
      ...line,
      gapAfter: next && line.pageNumber === next.pageNumber
        ? Math.max(0, line.y - next.y - line.fontSize)
        : 0,
    };
  });
}

function normalizedText(text: string): string {
  return text.replace(/\s/g, "").toLocaleLowerCase();
}

export function textSimilarity(first: string, second: string): number {
  const a = normalizedText(first);
  const b = normalizedText(second);
  if (!a && !b) return 1;
  if (!a || !b) return 0;
  const previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let row = 1; row <= a.length; row += 1) {
    const current = [row];
    for (let column = 1; column <= b.length; column += 1) {
      current[column] = Math.min(
        current[column - 1] + 1,
        previous[column] + 1,
        previous[column - 1] + (a[row - 1] === b[column - 1] ? 0 : 1),
      );
    }
    previous.splice(0, previous.length, ...current);
  }
  return 1 - previous[b.length] / Math.max(a.length, b.length);
}

export interface TextQualityReport {
  score: number;
  printableRatio: number;
  glyphAnomalyRate: number;
  repeatedCharRatio: number;
  whitespaceRatio: number;
}

export function inspectTextQuality(text: string, source: AlgorithmLine["source"] = "native"): TextQualityReport {
  let length = 0;
  let invalid = 0;
  let spaces = 0;
  let repeated = 0;
  let runLength = 0;
  let previous = "";
  for (const character of text) {
    length += 1;
    const codePoint = character.codePointAt(0)!;
    if (codePoint <= 0x08 || codePoint === 0x0b || codePoint === 0x0c
      || (codePoint >= 0x0e && codePoint <= 0x1f) || (codePoint >= 0x7f && codePoint <= 0x9f)
      || codePoint === 0xfffd || (codePoint >= 0xe000 && codePoint <= 0xf8ff)
      || (codePoint >= 0xf0000 && codePoint <= 0xffffd) || (codePoint >= 0x100000 && codePoint <= 0x10fffd)) {
      invalid += 1;
    }
    if (/\s/u.test(character)) {
      spaces += 1;
      if (runLength >= 4) repeated += runLength;
      previous = "";
      runLength = 0;
    } else if (character === previous) {
      runLength += 1;
    } else {
      if (runLength >= 4) repeated += runLength;
      previous = character;
      runLength = 1;
    }
  }
  if (runLength >= 4) repeated += runLength;
  const divisor = Math.max(1, length);
  const glyphAnomalyRate = invalid / divisor;
  const repeatedCharRatio = repeated / divisor;
  const whitespaceRatio = spaces / divisor;
  const isolated = text.match(/(^|\s)[^\w\u3400-\u9fff\u3040-\u30ff가-힣](\s|$)/g)?.length ?? 0;
  const score = !meaningfulLength(text)
    ? 0
    : source === "fallback"
      ? 0.45
      : clamp(
        0.96 - glyphAnomalyRate * 2.5 - repeatedCharRatio * 0.35
        - Math.max(0, whitespaceRatio - 0.25) * 0.3 - isolated * 0.008,
        0.2,
        0.99,
      );
  return {
    score,
    printableRatio: length ? 1 - glyphAnomalyRate : 0,
    glyphAnomalyRate,
    repeatedCharRatio,
    whitespaceRatio,
  };
}

export function textQuality(text: string, source: AlgorithmLine["source"] = "native"): number {
  return inspectTextQuality(text, source).score;
}

function chooseMergedLine(native: AlgorithmLine, ocr: AlgorithmLine, similarity: number): AlgorithmLine {
  const nativeQuality = Math.min(textQuality(native.text, native.source), clamp(native.confidence ?? 0.96));
  const ocrQuality = Math.min(textQuality(ocr.text, "ocr"), ocr.confidence ?? 0.78);
  if (ocrQuality > nativeQuality + 0.1 && (similarity >= 0.25 || nativeQuality < 0.7)) {
    return { ...ocr, pageNumber: ocr.pageNumber ?? native.pageNumber, confidence: Math.max(ocr.confidence ?? 0.78, similarity) };
  }
  return { ...native, confidence: Math.max(native.confidence ?? 0.96, similarity) };
}

function deduplicateMergedLines(lines: AlgorithmLine[], pageWidth: number, pageHeight: number): AlgorithmLine[] {
  const result: AlgorithmLine[] = [];
  for (const line of lines) {
    if (!meaningfulLength(line.text)) continue;
    const box = lineBounds(line, pageWidth, pageHeight);
    const duplicate = result.findIndex((existing) => {
      if (line.pageNumber !== undefined && existing.pageNumber !== undefined && line.pageNumber !== existing.pageNumber) return false;
      const existingBox = lineBounds(existing, pageWidth, pageHeight);
      return textSimilarity(existing.text, line.text) >= 0.94
        && (intersectionOverUnion(existingBox, box) >= 0.35 || centerDistance(existingBox, box) <= 0.02);
    });
    if (duplicate < 0) {
      result.push(line);
      continue;
    }
    const existing = result[duplicate];
    if (existing.source === "native" && line.source !== "native") continue;
    if (existing.source !== "native" && line.source === "native") {
      result[duplicate] = line;
      continue;
    }
    const existingQuality = textQuality(existing.text, existing.source) * (existing.confidence ?? 1);
    const lineQuality = textQuality(line.text, line.source) * (line.confidence ?? 1);
    if (lineQuality > existingQuality) result[duplicate] = line;
  }
  return result;
}

export function mergeNativeAndOcrLines(native: AlgorithmLine[], ocr: AlgorithmLine[], pageWidth = 1, pageHeight = 1): AlgorithmLine[] {
  const usableOcr = ocr.filter((line) => meaningfulLength(line.text) > 0 && textQuality(line.text, "ocr") >= 0.25 && (line.confidence ?? 0.75) >= 0.15);
  if (!native.length) return orderLinesGeometrically(deduplicateMergedLines(usableOcr, pageWidth, pageHeight), pageWidth, pageHeight);
  if (!usableOcr.length) return orderLinesGeometrically(deduplicateMergedLines(native, pageWidth, pageHeight), pageWidth, pageHeight);

  const costs = native.map((nativeLine) => {
    const nativeBox = lineBounds(nativeLine, pageWidth, pageHeight);
    const nativeQuality = Math.min(textQuality(nativeLine.text, nativeLine.source), clamp(nativeLine.confidence ?? 0.96));
    return usableOcr.map((ocrLine) => {
      const ocrBox = lineBounds(ocrLine, pageWidth, pageHeight);
      const overlap = intersectionOverUnion(nativeBox, ocrBox);
      const similarity = textSimilarity(nativeLine.text, ocrLine.text);
      const plausible = overlap >= 0.12 || (overlap >= 0.03 && centerDistance(nativeBox, ocrBox) <= 0.035 && similarity >= 0.45);
      if (!plausible) return Number.POSITIVE_INFINITY;
      const editDistance = 1 - similarity;
      const ocrConfidence = clamp(ocrLine.confidence ?? 0.75);
      return (1 - overlap) * 0.5 + editDistance * 0.25 + (1 - nativeQuality) * 0.15 + (1 - ocrConfidence) * 0.1;
    });
  });
  const replacements = new Map<number, AlgorithmLine>();
  const matchedOcr = new Set<number>();
  for (const [nativeIndex, ocrIndex] of hungarianAssignment(costs)) {
    if (!Number.isFinite(costs[nativeIndex][ocrIndex])) continue;
    matchedOcr.add(ocrIndex);
    replacements.set(nativeIndex, chooseMergedLine(native[nativeIndex], usableOcr[ocrIndex], textSimilarity(native[nativeIndex].text, usableOcr[ocrIndex].text)));
  }
  const merged = native.map((line, index) => replacements.get(index) ?? line);
  merged.push(...usableOcr.filter((_, index) => !matchedOcr.has(index)));
  return orderLinesGeometrically(deduplicateMergedLines(merged, pageWidth, pageHeight), pageWidth, pageHeight);
}

function convexHull(poly: Array<[number, number]>): Array<[number, number]> {
  const points = poly
    .filter((point) => Number.isFinite(point[0]) && Number.isFinite(point[1]))
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const unique = points.filter((point, index) => index === 0
    || point[0] !== points[index - 1][0] || point[1] !== points[index - 1][1]);
  if (unique.length <= 2) return unique;
  const cross = (origin: [number, number], a: [number, number], b: [number, number]) =>
    (a[0] - origin[0]) * (b[1] - origin[1]) - (a[1] - origin[1]) * (b[0] - origin[0]);
  const lower: Array<[number, number]> = [];
  for (const point of unique) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], point) <= 0) lower.pop();
    lower.push(point);
  }
  const upper: Array<[number, number]> = [];
  for (const point of [...unique].reverse()) {
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], point) <= 0) upper.pop();
    upper.push(point);
  }
  lower.pop();
  upper.pop();
  return [...lower, ...upper];
}

export function minimumAreaRectangle(poly: Array<[number, number]>): MinimumAreaRectangle {
  const hull = convexHull(poly);
  if (hull.length < 3) {
    const xs = hull.map((point) => point[0]);
    const ys = hull.map((point) => point[1]);
    const x = xs.length ? Math.min(...xs) : 0;
    const y = ys.length ? Math.min(...ys) : 0;
    const width = xs.length ? Math.max(...xs) - x : 0;
    const height = ys.length ? Math.max(...ys) - y : 0;
    if (hull.length === 2) {
      const angle = normalizeAngle(Math.atan2(hull[1][1] - hull[0][1], hull[1][0] - hull[0][0]) * 180 / Math.PI);
      const length = Math.hypot(hull[1][0] - hull[0][0], hull[1][1] - hull[0][1]);
      return {
        box: { x: hull[0][0], y: hull[0][1], width: length, height: 0 },
        angle,
        corners: [hull[0], hull[1], hull[1], hull[0]],
      };
    }
    return { box: { x, y, width, height }, angle: 0, corners: [[x, y], [x + width, y], [x + width, y + height], [x, y + height]] };
  }

  let best: MinimumAreaRectangle | null = null;
  let bestArea = Number.POSITIVE_INFINITY;
  let bestWidth = 0;
  let bestHeight = 0;
  for (let index = 0; index < hull.length; index += 1) {
    const first = hull[index];
    const second = hull[(index + 1) % hull.length];
    const edgeLength = Math.hypot(second[0] - first[0], second[1] - first[1]);
    if (edgeLength <= 0) continue;
    const angle = normalizeAngle(Math.atan2(second[1] - first[1], second[0] - first[0]) * 180 / Math.PI);
    const radians = angle * Math.PI / 180;
    const ux = Math.cos(radians);
    const uy = Math.sin(radians);
    const vx = -uy;
    const vy = ux;
    const projections = hull.map((point) => ({
      u: point[0] * ux + point[1] * uy,
      v: point[0] * vx + point[1] * vy,
    }));
    const minU = Math.min(...projections.map((point) => point.u));
    const maxU = Math.max(...projections.map((point) => point.u));
    const minV = Math.min(...projections.map((point) => point.v));
    const maxV = Math.max(...projections.map((point) => point.v));
    const width = maxU - minU;
    const height = maxV - minV;
    const area = width * height;
    // Prefer the long edge as the text baseline when rectangle orientations
    // tie (notably for tall CJK OCR boxes).
    if (!best || area < bestArea - 0.000001
      || (Math.abs(area - bestArea) <= 0.000001 && width > height && bestWidth <= bestHeight)) {
      const origin: [number, number] = [minU * ux + minV * vx, minU * uy + minV * vy];
      const corners: Array<[number, number]> = [
        origin,
        [origin[0] + width * ux, origin[1] + width * uy],
        [origin[0] + width * ux + height * vx, origin[1] + width * uy + height * vy],
        [origin[0] + height * vx, origin[1] + height * vy],
      ];
      const xs = corners.map((point) => point[0]);
      const ys = corners.map((point) => point[1]);
      const x = Math.min(...xs);
      const y = Math.min(...ys);
      best = {
        box: { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y },
        angle,
        corners,
      };
      bestArea = area;
      bestWidth = width;
      bestHeight = height;
    }
  }
  return best ?? { box: { x: 0, y: 0, width: 0, height: 0 }, angle: 0, corners: [] };
}

export function polygonAngle(poly: Array<[number, number]>): number {
  const rectangle = minimumAreaRectangle(poly);
  return rectangle.angle;
}

export function isVerticalOcrBox(poly: Array<[number, number]>, text: string): boolean {
  if (meaningfulLength(text) < 2) return false;
  const rectangle = minimumAreaRectangle(poly);
  const orientation = classifyTextOrientation(rectangle.angle, text);
  return orientation === 90 || orientation === 270;
}

export function routePage(input: PageRoutingInput): PageRoute {
  const nativeLength = Math.max(0, finiteOr(input.nativeLength, 0));
  const nativeQuality = clamp(finiteOr(input.nativeQuality, 0));
  const imageAreaRatio = clamp(finiteOr(input.imageAreaRatio, 0));
  const textAreaRatio = clamp(finiteOr(input.textAreaRatio, 0));
  const vectorAreaRatio = clamp(finiteOr(input.vectorAreaRatio, 0));
  const textImageOverlapRatio = clamp(finiteOr(input.textImageOverlapRatio, 0));
  const replacementRatio = clamp(finiteOr(input.replacementRatio, 0));
  if (nativeLength < 24 && imageAreaRatio >= 0.45) return "ocr";
  if ((nativeLength > 0 && nativeQuality < 0.68) || textImageOverlapRatio >= 0.18 || replacementRatio >= 0.3) return "mixed";
  if (vectorAreaRatio >= 0.35 && (nativeLength < 120 || textAreaRatio < 0.12)) return "complex";
  if (nativeLength < 24 && input.hasImage) return "mixed";
  if (input.hasImage && !(nativeLength >= 24 && nativeQuality >= 0.82 && imageAreaRatio <= 0.12)) return "mixed";
  return "native";
}

export function pageNeedsOcr(route: PageRoute, nativeLength: number, nativeQuality: number): boolean {
  if (route === "complex") return false;
  return route === "ocr" || route === "mixed" || nativeLength < 24 || nativeQuality < 0.68;
}

export function chooseOcrDpi(sourceDpi: number | null, characterHeight = 12, estimatedCer = 0): 150 | 180 | 210 {
  let dpi: 150 | 180 | 210;
  if (sourceDpi === null || !Number.isFinite(sourceDpi) || sourceDpi <= 0) {
    dpi = characterHeight >= 20 ? 150 : characterHeight > 0 && characterHeight <= 8 ? 210 : 180;
  } else {
    dpi = sourceDpi < 155 || (characterHeight >= 20 && estimatedCer < 0.1) ? 150 : sourceDpi < 195 ? 180 : 210;
  }
  if (estimatedCer >= 0.25 && dpi < 210) dpi = dpi === 150 ? 180 : 210;
  return dpi;
}

export function estimateEffectiveDpi(
  imageWidth: number,
  imageHeight: number,
  pageWidth: number,
  pageHeight: number,
  displayWidth?: number,
  displayHeight?: number,
): number | null {
  const actualWidth = displayWidth !== undefined && Number.isFinite(displayWidth) && displayWidth > 0 ? displayWidth : pageWidth;
  const actualHeight = displayHeight !== undefined && Number.isFinite(displayHeight) && displayHeight > 0 ? displayHeight : pageHeight;
  if (![imageWidth, imageHeight, actualWidth, actualHeight].every((value) => Number.isFinite(value) && value > 0)) return null;
  return Math.round(Math.min(imageWidth / (actualWidth / 72), imageHeight / (actualHeight / 72)));
}

export function inferHeadingLevel(line: AlgorithmLine): number {
  if ((line.headingLevel ?? 0) > 0) return line.headingLevel!;
  const text = line.text.trim();
  if (/^(第\s*[0-9零〇一二三四五六七八九十百千万两\s]+\s*[章卷部篇集回]|[一二三四五六七八九十百千万两]+[、.．]\s*\S|chapter\s+([0-9]+|[ivxlcdm]+|one|two|three|four|five|six|seven|eight|nine|ten)\b|part\s+([0-9]+|[ivxlcdm]+|one|two|three|four|five|six|seven|eight|nine|ten)\b)/i.test(text)) return 1;
  if (/^(第\s*[0-9零〇一二三四五六七八九十百千万两\s]+\s*[节讲课]|\d+[.、]\s*\S|\d+\.\d+\b|section\s+([0-9]+|[ivxlcdm]+|[a-z])\b)/i.test(text)) return 2;
  return line.layoutTitle ? 2 : 1;
}

export function isHeadingLine(line: AlgorithmLine, bodySize: number): boolean {
  const text = line.text.trim();
  if (!text || text.length > 90) return false;
  if ((line.headingLevel ?? 0) > 0) return true;
  if (line.layoutTitle) return true;
  const explicit = /^(第\s*[0-9零〇一二三四五六七八九十百千万两\s]+\s*[章节卷部篇集讲课]|[一二三四五六七八九十百千万两]+[、.．]\s*\S|chapter\s+([0-9]+|[ivxlcdm]+|one|two|three|four|five|six|seven|eight|nine|ten)\b|section\s+([0-9]+|[ivxlcdm]+|[a-z])\b|contents?\b|序言|序\s*$|前言|引言|楔子|尾声|后记|参考文献|索引)/i.test(text);
  if (explicit) return true;
  if (line.fontSize >= bodySize * 1.28) return true;
  return Boolean(line.bold && line.fontSize >= bodySize * 1.05 && (line.centered || text.length <= 20));
}

export function linesToParagraphs(lines: AlgorithmLine[], bodySize: number): string[] {
  const paragraphs: string[] = [];
  let buffer = "";
  const flush = () => {
    const value = buffer.trim();
    if (value) paragraphs.push(value);
    buffer = "";
  };

  for (const [index, line] of lines.entries()) {
    const text = line.text.trim();
    if (!text) continue;
    const previous = lines[index - 1];
    const heading = line.headingLevel !== undefined ? line.headingLevel > 0 : isHeadingLine(line, bodySize);
    if (heading) {
      flush();
      paragraphs.push(text);
      continue;
    }
    const pageChanged = Boolean(previous && line.pageNumber !== undefined && previous.pageNumber !== undefined && line.pageNumber !== previous.pageNumber);
    const indented = Boolean(previous && line.x > previous.x + bodySize * 0.8);
    const gapBefore = previous?.gapAfter ?? 0;
    const sentenceBreak = buffer && /[。！？!?…\.](?:["'”’）)])?$/.test(buffer);
    let continueAcrossPage = false;
    if (pageChanged && previous && !sentenceBreak) {
      const previousBox = previous.box;
      const nextBox = line.box;
      const previousNearBottom = previousBox
        ? previousBox.y + previousBox.height >= 0.72
        : previous.y >= 0 && previous.y <= 1 ? previous.y >= 0.75 : false;
      const nextNearTop = nextBox ? nextBox.y <= 0.25 : line.y >= 0 && line.y <= 1 ? line.y <= 0.25 : false;
      continueAcrossPage = previousNearBottom && nextNearTop;
    }
    if (buffer && (indented || (gapBefore > bodySize * 0.55 && sentenceBreak) || (pageChanged && !continueAcrossPage))) flush();
    buffer = appendText(buffer, text);
  }
  flush();
  return paragraphs;
}

function captionNumber(text: string): string | null {
  const match = text.match(/(?:fig(?:ure)?\.?|图|圖)\s*([0-9]+)(?:\s*(?:[-.．]\s*|\()\s*([0-9]+|[a-z])(?:\s*\))?)?/i);
  return match ? `${match[1]}${match[2] === undefined ? "" : `-${match[2].toLowerCase()}`}` : null;
}

export function matchFiguresToCaptions(figures: FigureRegion[], captions: CaptionRegion[]): Map<number, number> {
  if (!figures.length || !captions.length) return new Map();
  const captionNumbers = captions.map((caption) => captionNumber(caption.text));
  const knownNumbers = captionNumbers.filter((number): number is string => number !== null);
  const directNumbers = figures.every((figure) => knownNumbers.includes(String(figure.readingOrder)));
  const shiftedNumbers = !directNumbers && figures.every((figure) => knownNumbers.includes(String(figure.readingOrder + 1)));
  const semanticNumber = (figure: FigureRegion) => {
    if (figure.number !== undefined && figure.number !== null) return String(figure.number);
    const label = figure.label ? captionNumber(figure.label) : null;
    if (label !== null) return label;
    if (directNumbers) return String(figure.readingOrder);
    if (shiftedNumbers) return String(figure.readingOrder + 1);
    return null;
  };
  const costs = figures.map((figure) => captions.map((caption, captionIndex) => {
    const distance = Math.hypot(
      figure.x + figure.width / 2 - caption.x - caption.width / 2,
      figure.y + figure.height / 2 - caption.y - caption.height / 2,
    );
    const orderDistance = Math.abs(figure.readingOrder - caption.readingOrder);
    const number = semanticNumber(figure);
    const captionLabel = captionNumbers[captionIndex];
    const semanticCost = number !== null && captionLabel !== null ? (number === captionLabel ? -0.3 : Number.POSITIVE_INFINITY) : 0;
    return distance + orderDistance * 0.06 + semanticCost;
  }));
  const matches = new Map<number, number>();
  for (const [figure, caption] of hungarianAssignment(costs)) matches.set(figure, caption);
  return matches;
}
