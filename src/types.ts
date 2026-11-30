export type PdfKind = "text" | "scanned" | "mixed";
export type ConversionMode = "auto" | "reflow" | "image";
export type VerticalMode = "ask" | "preserve" | "horizontal";
export type ScriptMode = "keep" | "simplified" | "traditional";
export type EbookFormat = "epub" | "fb2" | "html" | "txt" | "mobi" | "azw3";
export type ConversionStage = "idle" | "preparing" | "processing" | "packaging" | "done";

export type PageRoute = "native" | "ocr" | "mixed" | "complex";

export interface PdfFigureRegion {
  box: { x: number; y: number; width: number; height: number };
  sourceDpi: number | null;
}

export interface PdfRegionProfile {
  id: number;
  route: Exclude<PageRoute, "mixed" | "complex">;
  box: { x: number; y: number; width: number; height: number };
  nativeLength: number;
  nativeQuality: number;
  imageAreaRatio: number;
}

export interface PdfPageProfile {
  pageNumber: number;
  route: PageRoute;
  nativeLength: number;
  nativeQuality: number;
  printableRatio: number;
  glyphAnomalyRate: number;
  repeatedCharRatio: number;
  hasImage: boolean;
  imageAreaRatio: number;
  textAreaRatio: number;
  vectorAreaRatio: number;
  textImageOverlapRatio: number;
  replacementRatio: number;
  sourceDpi: number | null;
  hasVerticalText: boolean;
  figures: PdfFigureRegion[];
  regions: PdfRegionProfile[];
}

export interface PdfOutlineEntry {
  title: string;
  page: number;
  level: number;
}

export interface PdfAnalysis {
  title: string;
  author: string;
  pageCount: number;
  fileSize: number;
  kind: PdfKind;
  textCoverage: number;
  imageCoverage: number;
  detectedLanguage: string | null;
  hasVerticalText: boolean;
  hasTrailingInfoPage: boolean;
  hasIllustrations: boolean;
  recommendedOcrDpi: number;
  estimatedBodyFontSize: number;
  pageProfiles: PdfPageProfile[];
  outline: PdfOutlineEntry[];
  coverBlob: Blob | null;
}

export interface ConversionSettings {
  title: string;
  author: string;
  language: string;
  mode: ConversionMode;
  dpi: number;
  quality: number;
  layoutAnalysis: boolean;
  ocr: boolean;
  ocrLanguage: "ch" | "en" | "japan";
  ocrModel: "tiny" | "mobile";
  pagesPerSection: number;
  includeCover: boolean;
  removeTrailingInfo: boolean;
  removeQrCodes: boolean;
  verticalMode: VerticalMode;
  scriptMode: ScriptMode;
  outputFormat: EbookFormat;
}

export interface ConversionProgress {
  stage: ConversionStage;
  percent: number;
  currentPage: number;
  totalPages: number;
  message: string;
}

export interface TocEntry {
  title: string;
  page: number;
  file: string;
  level?: number;
  anchor?: string;
}

export interface ConversionStageTimings {
  parseMs: number;
  layoutMs: number;
  ocrMs: number;
  renderMs: number;
  packagingMs: number;
}

export type PageQualityFlag =
  | "native-low-quality"
  | "native-glyph-anomalies"
  | "ocr-low-confidence"
  | "layout-fallback"
  | "ocr-fallback"
  | "empty-text"
  | "page-error";

export interface PageDiagnostic {
  pageNumber: number;
  route: PageRoute;
  needsOcr: boolean;
  layoutAnalyzed: boolean;
  mode: "reflow" | "image";
  nativeLength: number;
  nativeQuality: number;
  ocrConfidence: number;
  lowConfidenceLines: number;
  prefetched: boolean;
  flags: PageQualityFlag[];
  timings: ConversionStageTimings;
}

export interface ConversionMetrics {
  ocrPages: number;
  ocrRegions: number;
  retriedPages: number;
  averageOcrConfidence: number;
  averageOcrMs: number;
  layoutFallbackPages: number;
  ocrFallbackPages: number;
  prefetchedPages: number;
  pageDiagnostics: PageDiagnostic[];
  timings: ConversionStageTimings;
}

export interface ConversionResult {
  blob: Blob;
  filename: string;
  size: number;
  pageCount: number;
  mode: "reflow" | "image" | "mixed";
  format: EbookFormat;
  chapters: TocEntry[];
  warnings: string[];
  metrics: ConversionMetrics;
}
