export type PdfKind = "text" | "scanned" | "mixed";
export type ConversionMode = "auto" | "reflow" | "image";
export type VerticalMode = "ask" | "preserve" | "horizontal";
export type ScriptMode = "keep" | "simplified" | "traditional";
export type EbookFormat = "epub" | "fb2" | "html" | "txt" | "mobi" | "azw3";
export type ConversionStage = "idle" | "preparing" | "processing" | "packaging" | "done";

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
}
