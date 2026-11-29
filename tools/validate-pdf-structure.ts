import { readdir, readFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { profilePdfPage, readPdfOutline, summarizePdfProfiles } from "../src/lib/pdf.ts";

const moduleDirectory = dirname(fileURLToPath(import.meta.url));
const defaultAssets = resolve(moduleDirectory, "../node_modules/pdfjs-dist");
const assetArgument = process.argv.find((argument) => argument.startsWith("--assets="))?.slice(10)
  ?? process.env.PDFJS_ASSET_URL;
const assets = assetArgument
  ? /^[a-z][a-z\d+.-]*:/i.test(assetArgument)
    ? new URL(assetArgument.endsWith("/") ? assetArgument : `${assetArgument}/`).href
    : pathToFileURL(`${resolve(assetArgument)}${sep}`).href
  : pathToFileURL(`${defaultAssets}${sep}`).href;
const assetUrl = (directory: string) => new URL(`${directory}/`, assets).href;
const inputDirectory = resolve(process.argv.slice(2).find((argument) => !argument.startsWith("--")) ?? "validation");
const files = (await readdir(inputDirectory)).filter((name) => name.toLowerCase().endsWith(".pdf")).sort();
const reports = [];

for (const file of files) {
  const task = getDocument({
    data: new Uint8Array(await readFile(join(inputDirectory, file))),
    useSystemFonts: false,
    disableFontFace: true,
    isOffscreenCanvasSupported: false,
    isImageDecoderSupported: false,
    cMapUrl: assetUrl("cmaps"),
    cMapPacked: true,
    standardFontDataUrl: assetUrl("standard_fonts"),
    wasmUrl: assetUrl("wasm"),
  });
  try {
    const doc = await task.promise;
    const pageProfiles = [];
    for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber += 1) {
      const page = await doc.getPage(pageNumber);
      try {
        pageProfiles.push((await profilePdfPage(page, pageNumber)).profile);
      } finally {
        page.cleanup();
      }
    }
    const summary = summarizePdfProfiles(pageProfiles);
    const outline = await readPdfOutline(doc);
    const rounded = (value: number) => Number(value.toFixed(4));
    const pages = pageProfiles.map((profile) => ({
      page: profile.pageNumber,
      route: profile.route,
      chars: profile.nativeLength,
      nativeQuality: rounded(profile.nativeQuality),
      hasImage: profile.hasImage,
      sourceDpi: profile.sourceDpi,
      imageAreaRatio: rounded(profile.imageAreaRatio),
      textAreaRatio: rounded(profile.textAreaRatio),
      vectorAreaRatio: rounded(profile.vectorAreaRatio),
      textImageOverlapRatio: rounded(profile.textImageOverlapRatio),
      replacementRatio: rounded(profile.replacementRatio),
      hasVerticalText: profile.hasVerticalText,
      figures: profile.figures.length,
      regions: profile.regions.length,
      nativeRegions: profile.regions.filter((region) => region.route === "native").length,
      ocrRegions: profile.regions.filter((region) => region.route === "ocr").length,
    }));
    reports.push({
      file,
      pages: doc.numPages,
      kind: summary.kind,
      textCoverage: rounded(summary.textCoverage),
      imagePageCoverage: rounded(summary.imageCoverage),
      hasIllustrations: summary.hasIllustrations,
      hasVerticalText: summary.hasVerticalText,
      figures: pageProfiles.reduce((total, profile) => total + profile.figures.length, 0),
      regions: pageProfiles.reduce((total, profile) => total + profile.regions.length, 0),
      outlineEntries: outline.length,
      outlineLevels: [...new Set(outline.map((entry) => entry.level))],
      assets,
      pagesDetail: pages,
    });
  } finally {
    await task.destroy();
  }
}
console.log(JSON.stringify(reports, null, 2));
