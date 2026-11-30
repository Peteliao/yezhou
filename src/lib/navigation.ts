import { inferHeadingLevel, isHeadingLine, textSimilarity } from "./algorithms";
import type { PdfLine, PdfTextPage } from "./pdf";
import type { PdfOutlineEntry, TocEntry } from "../types";

interface SourceTocEntry {
  title: string;
  printedPage: number | null;
  sourcePage: number;
  level: number;
}

interface HeadingMatch {
  line: PdfLine;
  page: PdfTextPage;
}

const TOC_TITLES = new Set(["目录", "目次", "內容", "内容", "contents", "tableofcontents"]);

export function normalizeNavigationTitle(title: string): string {
  return title.normalize("NFKC").toLocaleLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

function lineCenterY(line: PdfLine, page: PdfTextPage): number {
  return line.box ? line.box.y + line.box.height / 2 : 1 - line.y / page.height;
}

function lineLeft(line: PdfLine, page: PdfTextPage): number {
  return line.box?.x ?? line.x / page.width;
}

function isPartTitle(title: string): boolean {
  return /^(第\s*[0-9零〇一二三四五六七八九十百千万两\s]+\s*部分|part\s+([0-9]+|[ivxlcdm]+|one|two|three|four|five|six|seven|eight|nine|ten)\b)/i.test(title.trim());
}

export function preparePageHeadings(page: PdfTextPage, bodySize: number): PdfTextPage {
  let headingIndex = 0;
  return {
    ...page,
    lines: page.lines.map((line) => {
      if (!isHeadingLine(line, bodySize)) return line;
      headingIndex += 1;
      return {
        ...line,
        headingLevel: inferHeadingLevel(line),
        tocId: line.tocId ?? `heading-${page.pageNumber}-${headingIndex}`,
      };
    }),
  };
}

function isTocMarker(line: PdfLine): boolean {
  return line.text.trim().length <= 30 && TOC_TITLES.has(normalizeNavigationTitle(line.text));
}

function pageRows(page: PdfTextPage): PdfLine[][] {
  const sorted = page.lines.filter((line) => line.text.trim()).sort((a, b) => lineCenterY(a, page) - lineCenterY(b, page));
  const heights = sorted.map((line) => line.box?.height ?? line.fontSize / page.height).sort((a, b) => a - b);
  const tolerance = Math.max(0.008, (heights[Math.floor(heights.length / 2)] ?? 0.02) * 0.7);
  const rows: PdfLine[][] = [];
  for (const line of sorted) {
    const center = lineCenterY(line, page);
    const row = rows.find((entries) => Math.abs(lineCenterY(entries[0], page) - center) <= tolerance);
    if (row) row.push(line);
    else rows.push([line]);
  }
  return rows.map((row) => row.sort((a, b) => lineLeft(a, page) - lineLeft(b, page)));
}

function assignIndentLevels(entries: Array<Omit<SourceTocEntry, "level"> & { x: number }>): SourceTocEntry[] {
  const columns: number[] = [];
  for (const entry of [...entries].sort((a, b) => a.x - b.x)) {
    if (!columns.some((column) => Math.abs(column - entry.x) <= 0.018)) columns.push(entry.x);
  }
  columns.sort((a, b) => a - b);
  const hasParts = entries.some((entry) => isPartTitle(entry.title));
  return entries.map((entry) => {
    const column = columns.findIndex((value) => Math.abs(value - entry.x) <= 0.018);
    const isPart = isPartTitle(entry.title);
    const level = hasParts
      ? isPart ? 1 : Math.max(2, column + 1)
      : Math.max(1, column + 1);
    return {
      title: entry.title,
      printedPage: entry.printedPage,
      sourcePage: entry.sourcePage,
      level: Math.min(6, level),
    };
  });
}

function parseSourceToc(pages: PdfTextPage[]): { entries: SourceTocEntry[]; pageNumbers: Set<number> } {
  const pageNumbers = new Set<number>();
  const parsed: Array<Omit<SourceTocEntry, "level"> & { x: number }> = [];
  const earlyPageLimit = Math.min(pages.length, Math.max(20, Math.ceil(pages.length * 0.2)));
  let insideToc = false;
  let previousTocPage: number | null = null;
  for (const page of pages.slice(0, earlyPageLimit)) {
    const marker = page.lines.find((line) => isTocMarker(line) && lineCenterY(line, page) < 0.55);
    const continuesToc = insideToc && previousTocPage !== null && page.pageNumber === previousTocPage + 1;
    let accepted = 0;
    let anchored = 0;
    let numbered = 0;
    let partCount = 0;
    const pageEntries: Array<Omit<SourceTocEntry, "level"> & { x: number }> = [];
    for (const row of pageRows(page)) {
      const parts = [...row];
      let printedPage: number | null = null;
      const last = parts.at(-1);
      if (last && /^\d{1,4}$/.test(last.text.trim()) && parts.length > 1) {
        printedPage = Number(last.text.trim());
        parts.pop();
      }
      const titleStart = parts.findIndex((part, index) => index > 0 && lineLeft(part, page) - lineLeft(parts[0], page) > 0.05);
      if (titleStart > 0) parts.splice(0, titleStart);
      let title = parts.map((line) => line.text.trim()).join(" ").replace(/^[.·…\s]+|[.·…\s]+$/g, "").trim();
      if (printedPage === null) {
        const match = title.match(/^(.*?)(?:\s*[.·…]{2,}\s*|\s+)(\d{1,4})$/);
        if (match) {
          title = match[1].trim();
          printedPage = Number(match[2]);
        }
      }
      const normalized = normalizeNavigationTitle(title);
      const part = isPartTitle(title);
      if (!title || normalized.length < 2 || TOC_TITLES.has(normalized)) continue;
      if (printedPage !== null && (printedPage < 1 || printedPage > 9999)) continue;
      pageEntries.push({ title, printedPage, sourcePage: page.pageNumber, x: lineLeft(parts[0], page) });
      accepted += 1;
      if (printedPage !== null) numbered += 1;
      if (part) partCount += 1;
      if (printedPage !== null || part) anchored += 1;
    }
    const looksLikeToc = Boolean(marker)
      || (partCount >= 1 && numbered >= 2 && accepted >= 3)
      || (numbered >= 4 && accepted >= 6);
    if (continuesToc ? accepted >= 2 && anchored >= 1 : looksLikeToc) {
      pageNumbers.add(page.pageNumber);
      parsed.push(...pageEntries);
      insideToc = true;
      previousTocPage = page.pageNumber;
    } else {
      insideToc = false;
      previousTocPage = null;
    }
  }
  const entries = assignIndentLevels(parsed);
  return { entries: entries.length >= 2 ? entries : [], pageNumbers };
}

function titleMatchScore(candidate: string, expected: string): number {
  const a = normalizeNavigationTitle(candidate);
  const b = normalizeNavigationTitle(expected);
  if (!a || !b) return 0;
  if (a === b) return 1;
  const similarity = textSimilarity(a, b);
  if (similarity >= 0.84) return similarity;
  const shorter = Math.min(a.length, b.length);
  const numberedHeading = /^第[0-9零〇一二三四五六七八九十百千万两]+[章卷部篇集回]/.test(a);
  return (shorter >= 5 || (numberedHeading && shorter >= 2)) && (a.includes(b) || b.includes(a)) ? 0.88 : similarity;
}

function findHeading(pages: PdfTextPage[], title: string, sourcePage: number, excludedPages: Set<number>): HeadingMatch | null {
  const findInLines = (headingOnly: boolean): HeadingMatch | null => {
    const matches: Array<{ match: HeadingMatch; score: number }> = [];
    for (const page of pages) {
      if (page.pageNumber <= sourcePage || page.pageNumber === 1 || excludedPages.has(page.pageNumber)) continue;
      const lines = page.lines.filter((line) => line.text.trim());
      for (const [index, line] of lines.entries()) {
        if ((headingOnly && !line.tocId) || line.text.trim().length > 120) continue;
        let candidateText = line.text.trim();
        let previous = line;
        const considerCandidate = () => {
          const score = titleMatchScore(candidateText, title);
          if (score >= 0.84) matches.push({ match: { line, page }, score });
        };
        considerCandidate();
        for (let offset = 1; offset <= 2; offset += 1) {
          const next = lines[index + offset];
          if (!next || next.text.trim().length > 120) break;
          const previousBox = previous.box;
          const nextBox = next.box;
          const gap = previousBox && nextBox
            ? nextBox.y - (previousBox.y + previousBox.height)
            : (1 - next.y / page.height) - (1 - previous.y / page.height) - previous.fontSize / page.height;
          const leftDistance = Math.abs(lineLeft(next, page) - lineLeft(line, page));
          const sizeRatio = next.fontSize / Math.max(1, line.fontSize);
          if (gap < -0.01 || gap > Math.max(0.035, (nextBox?.height ?? 0.02) * 1.2) || leftDistance > 0.025 || sizeRatio < 0.65 || sizeRatio > 1.5) break;
          const combined = `${candidateText} ${next.text.trim()}`;
          if (combined.length > 120) break;
          candidateText = combined;
          previous = next;
          considerCandidate();
        }
      }
    }
    return matches.reduce<{ match: HeadingMatch; score: number } | null>((best, item) =>
      !best || item.score > best.score ? item : best,
    null)?.match ?? null;
  };
  return findInLines(true) ?? findInLines(false);
}

function fileForPage(entries: TocEntry[], page: number, title: string): TocEntry {
  const normalized = normalizeNavigationTitle(title);
  const titled = entries.find((entry) => normalizeNavigationTitle(entry.title) === normalized);
  if (titled) return titled;
  return [...entries].reverse().find((entry) => entry.page <= page) ?? entries[0];
}

function genericHeadings(pages: PdfTextPage[], excludedPages: Set<number>): HeadingMatch[] {
  const candidates = pages.flatMap((page) => page.pageNumber === 1 || excludedPages.has(page.pageNumber)
    ? []
    : page.lines.filter((line) => line.tocId && line.text.trim().length >= 2 && line.text.trim().length <= 90).map((line) => ({ line, page })));
  const frequencies = new Map<string, number>();
  for (const candidate of candidates) {
    const key = normalizeNavigationTitle(candidate.line.text);
    frequencies.set(key, (frequencies.get(key) ?? 0) + 1);
  }
  return candidates.filter((candidate) => {
    const key = normalizeNavigationTitle(candidate.line.text);
    return (frequencies.get(key) ?? 0) <= 3 || /^(第\s*[0-9零〇一二三四五六七八九十百千万两\s]+\s*[章节卷部篇集回]|chapter\s+([0-9]+|[ivxlcdm]+|one|two|three|four|five|six|seven|eight|nine|ten)\b)/i.test(candidate.line.text.trim());
  });
}

export function buildNavigationEntries(
  pages: PdfTextPage[],
  outline: PdfOutlineEntry[],
  fallbackEntries: TocEntry[],
  reflowPages: Set<number>,
): TocEntry[] {
  if (!fallbackEntries.length) return [];
  const sourceToc = parseSourceToc(pages);
  const outlineMatches = outline.map((entry) => ({ entry, match: findHeading(pages, entry.title, 0, sourceToc.pageNumbers) }));
  const sourceMatches = sourceToc.entries.map((entry) => ({ entry, match: findHeading(pages, entry.title, entry.sourcePage, sourceToc.pageNumbers) }));
  const matchedOutline = outlineMatches.filter((item): item is { entry: PdfOutlineEntry; match: HeadingMatch } => Boolean(item.match));
  const matchedSource = sourceMatches.filter((item): item is { entry: SourceTocEntry; match: HeadingMatch } => Boolean(item.match));

  let selected: Array<{ title: string; level: number; match: HeadingMatch }>;
  if (matchedOutline.length >= 2) {
    selected = matchedOutline.map(({ entry, match }) => ({ title: entry.title, level: entry.level, match }));
  } else if (matchedSource.length >= 2) {
    selected = matchedSource.map(({ entry, match }) => ({ title: entry.title, level: entry.level, match }));
  } else {
    selected = genericHeadings(pages, sourceToc.pageNumbers).map((match) => ({
      title: match.line.text.trim(),
      level: inferHeadingLevel(match.line),
      match,
    }));
  }

  const entries: TocEntry[] = [];
  const seen = new Set<string>();
  let previousPage = 0;
  for (const item of selected.sort((a, b) => a.match.page.pageNumber - b.match.page.pageNumber || lineCenterY(a.match.line, a.match.page) - lineCenterY(b.match.line, b.match.page))) {
    if (item.match.page.pageNumber < previousPage) continue;
    const key = `${item.match.page.pageNumber}\u0000${normalizeNavigationTitle(item.title)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    previousPage = item.match.page.pageNumber;
    const target = fileForPage(fallbackEntries, item.match.page.pageNumber, item.title);
    const anchor = reflowPages.has(item.match.page.pageNumber) ? item.match.line.tocId : undefined;
    entries.push({ title: item.title, page: item.match.page.pageNumber, file: target.file, level: item.level, anchor });
  }
  return entries.length >= 2 ? entries : fallbackEntries;
}
