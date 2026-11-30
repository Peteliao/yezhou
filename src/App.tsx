import { useCallback, useEffect, useRef, useState, type ChangeEvent, type DragEvent, type ReactNode } from "react";
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  BookMarked,
  BookOpen,
  BookOpenText,
  Check,
  CheckCircle2,
  ChevronDown,
  CircleHelp,
  CloudDownload,
  Database,
  Download,
  FileCheck2,
  FileText,
  FileUp,
  FolderDown,
  HardDrive,
  Image,
  Languages,
  LoaderCircle,
  LockKeyhole,
  PackageCheck,
  QrCode,
  RotateCcw,
  Sailboat,
  ScanText,
  Settings2,
  ShieldCheck,
  Sparkles,
  Trash2,
  UploadCloud,
  X,
  Zap,
} from "lucide-react";
import { abortable, analyzePdf } from "./lib/pdf";
import { convertPdfToEbook } from "./lib/epub";
import { pageNeedsOcr } from "./lib/algorithms";
import { version } from "../package.json";
import { EBOOK_FORMATS } from "./lib/ebook-formats";
import { useAppUpdate } from "./useAppUpdate";
import {
  clearLayoutModelCache,
  clearPaddleModelCache,
  getLayoutModelCacheInfo,
  getPaddleModelCacheInfo,
  type ModelCacheInfo,
} from "./lib/models";
import type {
  ConversionMode,
  ConversionProgress,
  ConversionResult,
  ConversionSettings,
  EbookFormat,
  PageQualityFlag,
  PdfAnalysis,
} from "./types";

type Phase = "empty" | "analyzing" | "ready" | "converting" | "result";
type ModelKey = "ocr-tiny" | "ocr-mobile" | "layout";
const OUTPUT_FORMATS: EbookFormat[] = ["epub", "fb2", "html", "txt"];
const ROUTE_LABELS = { native: "原生", ocr: "OCR", mixed: "混合", complex: "复杂" } as const;
const QUALITY_FLAG_LABELS: Record<PageQualityFlag, string> = {
  "native-low-quality": "原生文本质量偏低",
  "native-glyph-anomalies": "检测到异常字符或重复",
  "ocr-low-confidence": "OCR 存在低置信文字",
  "layout-fallback": "版面分析已降级",
  "ocr-fallback": "OCR 已降级",
  "empty-text": "未提取到文字",
  "page-error": "页面处理异常",
};

const INITIAL_PROGRESS: ConversionProgress = {
  stage: "idle",
  percent: 0,
  currentPage: 0,
  totalPages: 0,
  message: "",
};

const DEFAULT_SETTINGS: ConversionSettings = {
  title: "",
  author: "",
  language: "zh-CN",
  mode: "auto",
  dpi: 120,
  quality: 0.86,
  layoutAnalysis: false,
  ocr: false,
  ocrLanguage: "ch",
  ocrModel: "tiny",
  pagesPerSection: 20,
  includeCover: true,
  removeTrailingInfo: true,
  removeQrCodes: true,
  verticalMode: "ask",
  scriptMode: "keep",
  outputFormat: "epub",
};

function requiredModelsFor(settings: ConversionSettings, analysis: PdfAnalysis | null): ModelKey[] {
  const required: ModelKey[] = [];
  const needsOcr = settings.ocr && (
    settings.mode === "image"
    || Boolean(analysis?.pageProfiles.some((profile) => pageNeedsOcr(profile.route, profile.nativeLength, profile.nativeQuality)))
  );
  if (needsOcr) required.push(settings.ocrModel === "tiny" ? "ocr-tiny" : "ocr-mobile");
  if (settings.layoutAnalysis && settings.mode !== "image") required.push("layout");
  return required;
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0 ms";
  return ms >= 1000 ? `${(ms / 1000).toFixed(ms >= 10_000 ? 0 : 1)} s` : `${Math.round(ms)} ms`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function friendlyError(error: unknown): string {
  if (error instanceof DOMException && error.name === "AbortError") return "操作已取消";
  if (error instanceof Error) {
    if (error.name === "PasswordException") return "这个 PDF 已加密，请先移除密码后再转换。";
    if (error.name === "InvalidPDFException") return "无法读取这个 PDF，文件可能已损坏或格式不完整。";
    return error.message;
  }
  return "操作失败，请重试。";
}

function releaseWarmSessions(): void {
  void import("./lib/ocr").then((module) => module.disposeWarmedOcrEngine()).catch(() => undefined);
  void import("./lib/layout").then((module) => module.disposeWarmedLayoutDetector()).catch(() => undefined);
}

function Toggle({
  checked,
  onChange,
  disabled = false,
  label,
}: {
  checked: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
  label: string;
}) {
  return (
    <button
      type="button"
      className={`toggle ${checked ? "is-on" : ""}`}
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <span />
    </button>
  );
}

function SettingRow({
  icon,
  title,
  description,
  children,
}: {
  icon: ReactNode;
  title: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <div className="setting-row">
      <div className="setting-icon">{icon}</div>
      <div className="setting-copy">
        <span className="setting-title">{title}</span>
        {description && <span className="setting-description">{description}</span>}
      </div>
      <div className="setting-control">{children}</div>
    </div>
  );
}

function ModeSelector({ value, onChange, disabled }: { value: ConversionMode; onChange: (value: ConversionMode) => void; disabled: boolean }) {
  const modes: Array<{ value: ConversionMode; label: string; description: string }> = [
    { value: "auto", label: "智能", description: "逐页判断" },
    { value: "reflow", label: "重排", description: "文字优先" },
    { value: "image", label: "原版", description: "固定版面" },
  ];
  return (
    <div className="mode-selector" role="radiogroup" aria-label="转换模式">
      {modes.map((mode) => (
        <button
          key={mode.value}
          type="button"
          role="radio"
          aria-checked={value === mode.value}
          className={value === mode.value ? "is-active" : ""}
          onClick={() => onChange(mode.value)}
          disabled={disabled}
        >
          <span>{mode.label}</span>
          <small>{mode.description}</small>
        </button>
      ))}
    </div>
  );
}

function ModelCard({
  icon,
  title,
  description,
  size,
  cache,
  required,
  preparing,
  locked,
  onPrepare,
  onClear,
}: {
  icon: ReactNode;
  title: string;
  description: string;
  size: string;
  cache: ModelCacheInfo | null;
  required: boolean;
  preparing: boolean;
  locked: boolean;
  onPrepare: () => void;
  onClear: () => void;
}) {
  const cached = Boolean(cache?.complete);
  const partial = Boolean(cache?.entries && !cache.complete);
  return (
    <article className={`model-card ${preparing ? "is-preparing" : ""}`}>
      <div className="model-card-head">
        <span className="model-icon">{icon}</span>
        <div className="model-card-title">
          <div><h3>{title}</h3>{required && <span className="required-badge">当前需要</span>}</div>
          <p>{description}</p>
        </div>
        <span className="model-size">{size}</span>
      </div>
      <div className="model-card-foot">
        <span className={`cache-status ${cached ? "is-cached" : ""}`}>
          {cached ? <CheckCircle2 size={14} /> : <CloudDownload size={14} />}
          {cache === null ? "检查缓存中…" : cached ? `已缓存 · ${formatBytes(cache.bytes)}` : partial ? `已缓存 ${cache.entries} / ${cache.totalEntries} 项` : cache.supported ? "尚未缓存" : "当前浏览器不支持持久缓存"}
        </span>
        <div className="model-card-actions">
          <button type="button" className="small-button" onClick={onPrepare} disabled={preparing || cached || locked}>
            {preparing ? <LoaderCircle size={14} className="spin" /> : cached ? <Check size={14} /> : <Download size={14} />}
            {preparing ? "准备中" : cached ? "已就绪" : partial ? "继续下载" : "下载并缓存"}
          </button>
          <button type="button" className="icon-button" aria-label={`清理${title}缓存`} onClick={onClear} disabled={!cache?.entries || preparing || locked}>
            <Trash2 size={15} />
          </button>
        </div>
      </div>
    </article>
  );
}

export default function App() {
  const [phase, setPhase] = useState<Phase>("empty");
  const [file, setFile] = useState<File | null>(null);
  const [analysis, setAnalysis] = useState<PdfAnalysis | null>(null);
  const [settings, setSettings] = useState<ConversionSettings>(DEFAULT_SETTINGS);
  const [progress, setProgress] = useState<ConversionProgress>(INITIAL_PROGRESS);
  const [result, setResult] = useState<ConversionResult | null>(null);
  const [coverUrl, setCoverUrl] = useState("");
  const [downloadUrl, setDownloadUrl] = useState("");
  const [analysisMessage, setAnalysisMessage] = useState("");
  const [error, setError] = useState("");
  const [dragActive, setDragActive] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [modelOpen, setModelOpen] = useState(false);
  const [modelCacheLoading, setModelCacheLoading] = useState(false);
  const [modelCacheError, setModelCacheError] = useState("");
  const [ocrTinyCache, setOcrTinyCache] = useState<ModelCacheInfo | null>(null);
  const [ocrMobileCache, setOcrMobileCache] = useState<ModelCacheInfo | null>(null);
  const [layoutCache, setLayoutCache] = useState<ModelCacheInfo | null>(null);
  const [preparingModel, setPreparingModel] = useState<ModelKey | null>(null);
  const [modelProgress, setModelProgress] = useState<{ message: string; percent: number | null } | null>(null);
  const [autoPreparingModels, setAutoPreparingModels] = useState(false);
  const [verticalPrompt, setVerticalPrompt] = useState<{ page: number; source: "analysis" | "ocr" } | null>(null);
  const availableVersion = useAppUpdate();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const modelAbortRef = useRef<AbortController | null>(null);
  const autoConvertAfterModelsRef = useRef(false);
  const startConversionLockRef = useRef(false);
  const verticalChoiceRef = useRef<{ resolve: (choice: "preserve" | "horizontal") => void; reject: (error: unknown) => void } | null>(null);
  const analysisRequestRef = useRef(0);

  const busy = phase === "analyzing" || phase === "converting";
  const effectiveMode = settings.mode === "auto"
    ? (analysis?.kind === "text" && !analysis.hasIllustrations ? "reflow" : "image")
    : settings.mode;

  useEffect(() => () => {
    if (coverUrl) URL.revokeObjectURL(coverUrl);
  }, [coverUrl]);

  useEffect(() => () => {
    if (downloadUrl) URL.revokeObjectURL(downloadUrl);
  }, [downloadUrl]);

  useEffect(() => () => {
    abortRef.current?.abort();
    modelAbortRef.current?.abort();
    releaseWarmSessions();
  }, []);

  useEffect(() => {
    if (!helpOpen && !modelOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setHelpOpen(false);
      if (modelOpen) {
        autoConvertAfterModelsRef.current = false;
        setAutoPreparingModels(false);
        modelAbortRef.current?.abort();
        setModelOpen(false);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [helpOpen, modelOpen]);

  const refreshModelCache = useCallback(async () => {
    setModelCacheLoading(true);
    setModelCacheError("");
    const [tinyResult, mobileResult, layoutResult] = await Promise.allSettled([
      getPaddleModelCacheInfo("tiny"),
      getPaddleModelCacheInfo("mobile"),
      getLayoutModelCacheInfo(),
    ]);
    if (tinyResult.status === "fulfilled") setOcrTinyCache(tinyResult.value);
    if (mobileResult.status === "fulfilled") setOcrMobileCache(mobileResult.value);
    if (layoutResult.status === "fulfilled") setLayoutCache(layoutResult.value);
    const failures = [tinyResult, mobileResult, layoutResult].filter((item) => item.status === "rejected");
    if (failures.length) setModelCacheError("部分模型缓存状态读取失败，仍可继续下载。");
    setModelCacheLoading(false);
  }, []);

  useEffect(() => {
    if (modelOpen) void refreshModelCache();
  }, [modelOpen, refreshModelCache]);

  const updateSetting = <K extends keyof ConversionSettings>(key: K, value: ConversionSettings[K]) => {
    if (phase === "result") setPhase("ready");
    setSettings((current) => ({ ...current, [key]: value }));
  };

  const loadFile = async (nextFile: File) => {
    if (busy) return;
    setError("");
    setResult(null);
    setDownloadUrl("");
    setAnalysis(null);
    setCoverUrl("");
    setProgress(INITIAL_PROGRESS);

    if (!nextFile.name.toLowerCase().endsWith(".pdf") && nextFile.type !== "application/pdf") {
      setError("请选择 PDF 文件。");
      return;
    }
    if (nextFile.size === 0) {
      setError("这个文件是空的，请选择有效的 PDF。");
      return;
    }

    const requestId = ++analysisRequestRef.current;
    const controller = new AbortController();
    abortRef.current = controller;
    setPhase("analyzing");
    setAnalysisMessage("正在读取 PDF 结构");
    try {
      const header = await nextFile.slice(0, 5).text();
      if (header !== "%PDF-") throw new Error("文件头不是有效的 PDF 格式。");
      const nextAnalysis = await analyzePdf(nextFile, setAnalysisMessage, controller.signal);
      if (requestId !== analysisRequestRef.current) return;
      setFile(nextFile);
      setAnalysis(nextAnalysis);
      setCoverUrl(nextAnalysis.coverBlob ? URL.createObjectURL(nextAnalysis.coverBlob) : "");
      setSettings({
        ...DEFAULT_SETTINGS,
        title: nextAnalysis.title,
        author: nextAnalysis.author,
        language: nextAnalysis.detectedLanguage ?? "zh-CN",
        ocr: nextAnalysis.pageProfiles.some((profile) => pageNeedsOcr(profile.route, profile.nativeLength, profile.nativeQuality)),
        layoutAnalysis: nextAnalysis.kind !== "text"
          || nextAnalysis.hasIllustrations
          || nextAnalysis.pageProfiles.some((profile) => profile.route === "mixed"),
        ocrLanguage: nextAnalysis.detectedLanguage?.startsWith("en")
          ? "en"
          : nextAnalysis.detectedLanguage?.startsWith("ja")
            ? "japan"
            : "ch",
        ocrModel: nextAnalysis.detectedLanguage?.startsWith("ja") ? "mobile" : "tiny",
      });
      setPhase("ready");
    } catch (loadError) {
      if (controller.signal.aborted || requestId !== analysisRequestRef.current) return;
      setError(friendlyError(loadError));
      setPhase("empty");
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
    }
  };

  const onFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const nextFile = event.target.files?.[0];
    event.target.value = "";
    if (nextFile) void loadFile(nextFile);
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragActive(false);
    const nextFile = event.dataTransfer.files?.[0];
    if (nextFile) void loadFile(nextFile);
  };

  const reset = () => {
    abortRef.current?.abort();
    modelAbortRef.current?.abort();
    releaseWarmSessions();
    autoConvertAfterModelsRef.current = false;
    verticalChoiceRef.current?.reject(new DOMException("转换已取消", "AbortError"));
    verticalChoiceRef.current = null;
    setVerticalPrompt(null);
    setAutoPreparingModels(false);
    analysisRequestRef.current += 1;
    setPhase("empty");
    setFile(null);
    setAnalysis(null);
    setResult(null);
    setCoverUrl("");
    setDownloadUrl("");
    setError("");
    setSettings(DEFAULT_SETTINGS);
    setProgress(INITIAL_PROGRESS);
    setModelOpen(false);
    setPreparingModel(null);
    setModelProgress(null);
  };

  const runConversion = async (conversionSettings: ConversionSettings) => {
    if (!file || !analysis || busy) return;
    if (!conversionSettings.title.trim()) {
      setError("请填写书籍标题。");
      return;
    }
    setError("");
    setResult(null);
    setDownloadUrl("");
    setPhase("converting");
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const nextResult = await abortable(convertPdfToEbook(
        file,
        { ...conversionSettings, title: conversionSettings.title.trim(), author: conversionSettings.author.trim() },
        analysis,
        (progress) => {
          if (!controller.signal.aborted) setProgress(progress);
        },
        controller.signal,
        (pageNumber) => new Promise<"preserve" | "horizontal">((resolve, reject) => {
          verticalChoiceRef.current = { resolve, reject };
          setVerticalPrompt({ page: pageNumber, source: "ocr" });
          setProgress((current) => ({ ...current, message: `第 ${pageNumber} 页检测到竖版文字，等待选择排版方式` }));
        }),
      ), controller.signal);
      setResult(nextResult);
      setDownloadUrl(URL.createObjectURL(nextResult.blob));
      setPhase("result");
    } catch (conversionError) {
      verticalChoiceRef.current?.reject(conversionError);
      verticalChoiceRef.current = null;
      setVerticalPrompt(null);
      if (conversionError instanceof DOMException && conversionError.name === "AbortError") {
        setProgress({ ...INITIAL_PROGRESS, message: "已取消转换" });
        setPhase("ready");
      } else {
        setError(friendlyError(conversionError));
        setPhase("ready");
      }
    } finally {
      abortRef.current = null;
    }
  };

  const prepareModel = async (kind: ModelKey, conversionSettings: ConversionSettings = settings): Promise<boolean> => {
    if (modelAbortRef.current) return false;
    const controller = new AbortController();
    modelAbortRef.current = controller;
    setPreparingModel(kind);
    setModelCacheError("");
    const ocrVariant = kind === "ocr-tiny" ? "tiny" : "mobile";
    const modelLabel = ocrVariant === "tiny" ? "轻量" : "标准";
    setModelProgress({ message: kind === "layout" ? "正在检查版面分析能力" : `正在准备飞桨 OCR ${modelLabel}模型`, percent: null });
    try {
      if (kind !== "layout") {
        const { prewarmPaddleOcrEngine } = await import("./lib/ocr");
        await prewarmPaddleOcrEngine({ ...conversionSettings, ocrModel: ocrVariant }, (modelProgress) => {
          if (controller.signal.aborted) return;
          setModelProgress({
            message: modelProgress.cached ? `飞桨 OCR ${modelLabel}模型已命中缓存` : `正在下载飞桨 OCR ${modelLabel}模型`,
            percent: modelProgress.totalBytes ? Math.min(100, (modelProgress.loadedBytes / modelProgress.totalBytes) * 100) : null,
          });
        }, controller.signal);
      } else {
        const { prewarmLayoutDetector } = await import("./lib/layout");
        await prewarmLayoutDetector((layoutProgress) => {
          if (controller.signal.aborted) return;
          const match = layoutProgress.message.match(/(\d+)%/);
          setModelProgress({ message: layoutProgress.message, percent: match ? Number(match[1]) : null });
        }, analysis?.pageCount ?? 0, controller.signal);
      }
      if (!controller.signal.aborted) {
        setModelProgress({ message: "模型已预热，转换时可直接使用", percent: 100 });
        await refreshModelCache();
      }
      return true;
    } catch (modelError) {
      if (controller.signal.aborted || (modelError instanceof DOMException && modelError.name === "AbortError")) {
        setModelProgress({ message: "已取消模型准备", percent: null });
      } else {
        setModelCacheError(friendlyError(modelError));
      }
      return false;
    } finally {
      if (modelAbortRef.current === controller) {
        modelAbortRef.current = null;
        setPreparingModel(null);
      }
    }
  };

  const readModelCache = (kind: ModelKey) => kind === "layout"
    ? getLayoutModelCacheInfo()
    : getPaddleModelCacheInfo(kind === "ocr-tiny" ? "tiny" : "mobile");

  const prepareRequiredModels = async (conversionSettings: ConversionSettings = settings): Promise<boolean> => {
    const required = requiredModelsFor(conversionSettings, analysis);
    if (!required.length) {
      setModelCacheError("当前转换设置无需下载模型。");
      return true;
    }
    for (const kind of required) {
      const cache = await readModelCache(kind).catch(() => null);
      if (cache?.complete) continue;
      if (!await prepareModel(kind, conversionSettings)) return false;
    }
    return true;
  };

  const startConversion = async (verticalOverride?: "preserve" | "horizontal") => {
    if (!file || !analysis || busy || autoPreparingModels || startConversionLockRef.current) return;
    startConversionLockRef.current = true;
    const requestId = analysisRequestRef.current;
    try {
      const conversionSettings: ConversionSettings = {
        ...settings,
        ...(verticalOverride ? { verticalMode: verticalOverride } : {}),
      };
      if (!conversionSettings.title.trim()) {
        setError("请填写书籍标题。");
        return;
      }
      if (!verticalOverride && analysis.hasVerticalText && conversionSettings.verticalMode === "ask") {
        setVerticalPrompt({ page: 1, source: "analysis" });
        return;
      }
      setError("");
      const required = requiredModelsFor(conversionSettings, analysis);
      const missing: ModelKey[] = [];
      for (const kind of required) {
        const cache = await readModelCache(kind).catch(() => null);
        if (!cache?.complete) missing.push(kind);
      }
      if (requestId !== analysisRequestRef.current) return;
      if (missing.length) {
        autoConvertAfterModelsRef.current = true;
        setAutoPreparingModels(true);
        setModelOpen(true);
        await refreshModelCache();
        const ready = await prepareRequiredModels(conversionSettings);
        if (requestId !== analysisRequestRef.current || !ready || !autoConvertAfterModelsRef.current) {
          setAutoPreparingModels(false);
          return;
        }
        autoConvertAfterModelsRef.current = false;
        setAutoPreparingModels(false);
        setModelOpen(false);
      }
      await runConversion(conversionSettings);
    } finally {
      startConversionLockRef.current = false;
    }
  };

  const chooseVerticalMode = (choice: "preserve" | "horizontal") => {
    const prompt = verticalPrompt;
    if (!prompt) return;
    setSettings((current) => ({ ...current, verticalMode: choice }));
    setVerticalPrompt(null);
    if (prompt.source === "analysis") {
      void startConversion(choice);
    } else {
      verticalChoiceRef.current?.resolve(choice);
      verticalChoiceRef.current = null;
    }
  };

  const cancelVerticalChoice = () => {
    const prompt = verticalPrompt;
    setVerticalPrompt(null);
    if (prompt?.source === "ocr") {
      abortRef.current?.abort();
      verticalChoiceRef.current?.reject(new DOMException("转换已取消", "AbortError"));
      verticalChoiceRef.current = null;
    }
  };

  const clearModelCache = async (kind: ModelKey) => {
    if (modelAbortRef.current) return;
    setModelCacheError("");
    try {
      if (kind === "layout") await clearLayoutModelCache();
      else await clearPaddleModelCache(kind === "ocr-tiny" ? "tiny" : "mobile");
      setModelProgress({ message: "缓存已清理，下次使用会重新下载", percent: null });
      await refreshModelCache();
    } catch (cacheError) {
      setModelCacheError(friendlyError(cacheError));
    }
  };

  const closeModelManager = () => {
    autoConvertAfterModelsRef.current = false;
    setAutoPreparingModels(false);
    modelAbortRef.current?.abort();
    setModelOpen(false);
  };

  const kindLabel = analysis?.kind === "text" ? "文字版" : analysis?.kind === "mixed" ? "混合版" : "扫描版";
  const smartMixed = settings.mode === "auto" && (
    analysis?.kind !== "text"
    || Boolean(analysis?.hasIllustrations)
    || Boolean(analysis?.pageProfiles.some((profile) => profile.route === "mixed"))
  );
  const showImageOptions = effectiveMode === "image" || smartMixed || (analysis?.kind !== "text" && settings.mode === "reflow");
  const modeLabel = smartMixed ? "智能混合" : effectiveMode === "reflow" ? "流式重排" : "固定版面";
  const resultModeLabel = result?.mode === "mixed" ? "智能混合" : result?.mode === "image" ? "固定版面" : "流式重排";
  const outputFormatLabel = EBOOK_FORMATS[settings.outputFormat].label;
  const resultFormatLabel = result ? EBOOK_FORMATS[result.format].label : outputFormatLabel;
  const outputFormatDescription = settings.outputFormat === "txt"
    ? "仅保留文字，不包含图片与版式"
    : settings.outputFormat === "html"
      ? "单文件网页，图片内嵌"
      : settings.outputFormat === "fb2"
        ? "适合 FictionBook 阅读器，固定页将重排"
        : "兼容性最佳，支持重排与固定版面";
  const needsOcr = settings.ocr && showImageOptions;
  const needsLayout = settings.layoutAnalysis && settings.mode !== "image";
  const requiredModelCount = Number(needsOcr) + Number(needsLayout);
  const estimatedDownloadMb = (needsOcr ? (settings.ocrModel === "tiny" ? 6.3 : 21.5) : 0) + (needsLayout ? 74 : 0);

  return (
    <div className="app-shell">
      <header className="site-header">
        <a className="brand" href="#" aria-label="页舟首页" onClick={(event) => { event.preventDefault(); if (!busy) reset(); }}>
          <span className="brand-mark"><Sailboat size={22} strokeWidth={1.8} /></span>
          <span className="brand-name">页舟<span className="brand-dot">.</span></span>
          <span className="brand-divider" />
          <span className="brand-subtitle">PDF → 电子书工作台</span>
        </a>
        <div className="header-actions">
          <span className="local-badge"><ShieldCheck size={15} /> 100% 本地处理</span>
          <span className="version-badge" title={`页舟版本 ${version}`}>v{version}</span>
          <button type="button" className="header-button" onClick={() => setModelOpen(true)} disabled={busy}><Database size={16} /> 模型与缓存</button>
          <button type="button" className="help-button" onClick={() => setHelpOpen(true)}><CircleHelp size={17} /> 使用指南</button>
        </div>
      </header>

      <main className="main-content">
        {availableVersion && (
          <div className="update-banner" role="status">
            <Sparkles size={17} />
            <span>发现新版本 v{availableVersion}，刷新页面即可使用。</span>
            <button type="button" onClick={() => window.location.reload()}>立即刷新</button>
          </div>
        )}
        <section className="workbench-hero">
          <div className="hero-copy">
            <div className="eyebrow"><span /> LOCAL EBOOK WORKBENCH</div>
            <h1>让 PDF 到电子书，<br /><em>只差一次整理。</em></h1>
            <p>识别文字、保留插图、理顺阅读顺序。所有处理都在你的浏览器中完成。</p>
          </div>
          <div className="hero-flow" aria-label="转换流程">
            <div className="flow-step is-current"><span>01</span><FileUp size={18} /><strong>上传 PDF</strong></div>
            <ArrowRight size={16} className="flow-arrow" />
            <div className="flow-step"><span>02</span><Settings2 size={18} /><strong>确认设置</strong></div>
            <ArrowRight size={16} className="flow-arrow" />
            <div className="flow-step"><span>03</span><FolderDown size={18} /><strong>下载电子书</strong></div>
          </div>
        </section>

        {error && (
          <div className="error-banner" role="alert">
            <AlertTriangle size={18} />
            <span>{error}</span>
            <button type="button" aria-label="关闭错误提示" onClick={() => setError("")}><X size={16} /></button>
          </div>
        )}

        {phase === "empty" || phase === "analyzing" ? (
          <section className="upload-workbench">
            <div className="upload-panel">
              <div className="workspace-topline">
                <div className="step-label"><span className="step-number">01</span> 选择你的书籍</div>
                <span className="workspace-hint">支持标准 PDF · 建议 500 MB 以内</span>
              </div>
              <div
                className={`dropzone ${dragActive ? "is-dragging" : ""} ${phase === "analyzing" ? "is-loading" : ""}`}
                data-testid="dropzone"
                onDragEnter={(event) => { event.preventDefault(); if (!busy) setDragActive(true); }}
                onDragOver={(event) => event.preventDefault()}
                onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node)) setDragActive(false); }}
                onDrop={onDrop}
              >
                <input ref={fileInputRef} className="visually-hidden" type="file" accept=".pdf,application/pdf" onChange={onFileChange} disabled={busy} data-testid="file-input" />
                {phase === "analyzing" ? (
                  <>
                    <div className="upload-icon loading-icon"><LoaderCircle size={32} className="spin" /></div>
                    <h2>正在了解这本书…</h2>
                    <p>{analysisMessage}</p>
                    <div className="indeterminate-bar"><span /></div>
                  </>
                ) : (
                  <>
                    <div className="upload-icon"><UploadCloud size={32} strokeWidth={1.5} /></div>
                    <span className="upload-overline">DROP YOUR PDF HERE</span>
                    <h2>把 PDF 拖到这里</h2>
                    <p>或从设备中选择一本书，页舟会完成剩下的工作。</p>
                    <button type="button" className="primary-button upload-button" onClick={() => fileInputRef.current?.click()}>
                      <FileUp size={17} /> 选择 PDF 文件 <ArrowRight size={16} />
                    </button>
                    <span className="dropzone-note"><LockKeyhole size={13} /> 无需注册 · 不会上传 · 完全免费</span>
                  </>
                )}
              </div>
              <div className="upload-bottom">
                <div><FileText size={18} /><span><strong>文字版 PDF</strong><small>提取段落，生成可自适应屏幕的电子书</small></span></div>
                <div><Image size={18} /><span><strong>扫描与混合版 PDF</strong><small>飞桨 OCR 添加可搜索文字，保留插图与复杂页面</small></span></div>
                <div><Languages size={18} /><span><strong>中英日识别</strong><small>轻量与标准模型可分别下载、独立缓存</small></span></div>
              </div>
            </div>

            <aside className="intake-panel">
              <div className="intake-heading"><span><Sparkles size={18} /></span><div><small>SMART INTAKE</small><h2>一本书，三种整理方式</h2></div></div>
              <div className="capability-list">
                <div><span><BookOpenText size={18} /></span><div><strong>纯文字智能重排</strong><p>自动分章、目录与书籍元数据。</p></div></div>
                <div><span><ScanText size={18} /></span><div><strong>扫描页 OCR 与重排</strong><p>识别图中文字，安全页改为可自适应排版。</p></div></div>
                <div><span><Image size={18} /></span><div><strong>插图与复杂版面保留</strong><p>安全页裁图重排，复杂页保留原版。</p></div></div>
              </div>
              <button type="button" className="model-manager-entry" onClick={() => setModelOpen(true)} disabled={busy}>
                <span className="model-entry-icon"><Database size={19} /></span>
                <span><strong>模型下载与缓存</strong><small>提前准备，转换时无需等待</small></span>
                <ArrowUpRight size={17} />
              </button>
              <div className="privacy-note"><ShieldCheck size={16} /><span>PDF 不会上传。仅首次下载开源模型与运行时资源。</span></div>
            </aside>
          </section>
        ) : (
          <section className="workspace editor-workspace">
            <div className="workspace-topline">
              <div className="step-label"><span className="step-number">{phase === "result" ? "03" : "02"}</span>{phase === "result" ? "你的电子书已就绪" : "设置转换选项"}</div>
              <button type="button" className="text-button" onClick={reset} disabled={phase === "converting"}><RotateCcw size={14} /> 换一本书</button>
            </div>

            <div className="source-strip">
              <span className="source-icon"><FileText size={19} /></span>
              <div className="source-name"><strong>{file?.name}</strong><span>{formatBytes(file?.size ?? 0)} · {analysis?.pageCount} 页</span></div>
              <span className={`kind-badge kind-${analysis?.kind}`}><span />{kindLabel}</span>
              {analysis?.hasVerticalText && <span className="detected-note"><CheckCircle2 size={14} /> 已检测到竖版文字</span>}
              {analysis?.hasTrailingInfoPage && <span className="detected-note"><CheckCircle2 size={14} /> 已识别末尾来源说明页</span>}
            </div>

            <div className="workbench-grid">
              <div className="settings-column">
                <section className="panel book-details-panel">
                  <div className="panel-heading"><BookMarked size={18} /><h2>书籍信息</h2><span>自动读取，可修改</span></div>
                  <div className="book-identity">
                    <div className="cover-preview">
                      {coverUrl ? <img src={coverUrl} alt="PDF 首页预览" /> : <BookOpen size={34} />}
                      <span>PDF 首页</span>
                    </div>
                    <div className="book-meta">
                      <span className="meta-overline">BOOK METADATA</span>
                      <h3>{settings.title || "未命名书籍"}</h3>
                      <p>{settings.author || "作者信息将在电子书中显示为“未知作者”"}</p>
                      <div className="meta-tags"><span>{outputFormatLabel}</span><span>{analysis?.pageCount} 页</span><span>{modeLabel}</span></div>
                    </div>
                  </div>
                  <div className="form-grid">
                    <label className="field"><span>书籍标题</span><input value={settings.title} onChange={(event) => updateSetting("title", event.target.value)} disabled={busy} placeholder="输入书籍标题" /></label>
                    <label className="field"><span>作者</span><input value={settings.author} onChange={(event) => updateSetting("author", event.target.value)} disabled={busy} placeholder="未知作者" /></label>
                    <label className="field"><span>正文语言</span><div className="select-wrap"><select value={settings.language} onChange={(event) => updateSetting("language", event.target.value)} disabled={busy}><option value="zh-CN">简体中文</option><option value="zh-TW">繁体中文</option><option value="en">English</option><option value="ja">日本語</option><option value="ko">한국어</option><option value="fr">Français</option><option value="de">Deutsch</option><option value="es">Español</option></select><ChevronDown size={15} /></div></label>
                  </div>
                </section>

                <section className="panel conversion-panel">
                  <div className="panel-heading"><Settings2 size={18} /><h2>转换偏好</h2><span>{smartMixed ? "逐页智能判断" : effectiveMode === "reflow" ? "文字优先" : "版式优先"}</span></div>
                  <div className="settings-group">
                    <SettingRow icon={<PackageCheck size={17} />} title="输出格式" description={outputFormatDescription}>
                      <div className="select-wrap compact"><select value={settings.outputFormat} onChange={(event) => updateSetting("outputFormat", event.target.value as EbookFormat)} disabled={busy} aria-label="电子书输出格式">{OUTPUT_FORMATS.map((format) => <option key={format} value={format}>{EBOOK_FORMATS[format].label}</option>)}</select><ChevronDown size={14} /></div>
                    </SettingRow>
                  </div>
                  <div className="mode-section">
                    <div className="field-label">排版方式</div>
                    <ModeSelector value={settings.mode} onChange={(value) => updateSetting("mode", value)} disabled={busy} />
                    <p className="mode-explanation">
                      {settings.mode === "auto"
                        ? analysis?.kind === "text"
                          ? "检测到文字层，将提取段落并智能重排。"
                          : settings.layoutAnalysis
                            ? "飞桨 OCR 识别文字，版面模型逐页判断：安全页面重排，插图、表格或复杂页面保留原版。"
                            : "将保留原版并 OCR；开启智能版面分析后，可逐页重排安全页面。"
                        : effectiveMode === "reflow"
                          ? settings.layoutAnalysis
                            ? "重排文字并保留可安全裁剪的插图；表格、公式或复杂页面保留原版。"
                            : "提取 PDF 中的文字，生成可调整字号与字体大小的电子书。"
                          : "每页保留高清原图，OCR 文字作为隐藏的可搜索层。"}
                    </p>
                  </div>

                  <div className="settings-group">
                    <SettingRow icon={<BookOpenText size={17} />} title="竖版书籍" description={analysis?.hasVerticalText ? "已检测到竖版文字，可选择保留或改为横排" : "检测到竖版书时默认每次询问"}>
                      <div className="select-wrap compact"><select value={settings.verticalMode} onChange={(event) => updateSetting("verticalMode", event.target.value as ConversionSettings["verticalMode"])} disabled={busy} aria-label="竖版书籍处理方式"><option value="ask">每次询问</option><option value="preserve">保留竖版</option><option value="horizontal">改为横版</option></select><ChevronDown size={14} /></div>
                    </SettingRow>
                    <SettingRow icon={<Languages size={17} />} title="简繁文字转换" description="使用本地 OpenCC 词典转换正文、标题与作者">
                      <div className="select-wrap compact"><select value={settings.scriptMode} onChange={(event) => updateSetting("scriptMode", event.target.value as ConversionSettings["scriptMode"])} disabled={busy} aria-label="简繁文字转换"><option value="keep">保持原文</option><option value="simplified">转为简体</option><option value="traditional">转为繁体</option></select><ChevronDown size={14} /></div>
                    </SettingRow>
                  </div>

                  {settings.mode !== "image" && (
                    <div className="settings-group">
                      <SettingRow icon={<ScanText size={17} />} title="智能版面分析" description="逐页识别文字、插图、表格与阅读顺序">
                        <Toggle checked={settings.layoutAnalysis} onChange={(value) => updateSetting("layoutAnalysis", value)} disabled={busy} label="启用智能版面分析" />
                      </SettingRow>
                      {settings.layoutAnalysis && (
                        <button type="button" className="download-notice" onClick={() => setModelOpen(true)} disabled={busy}>
                          <CloudDownload size={15} />
                          <span>首次使用需下载约 74 MB 版面模型，可提前准备并缓存。</span>
                          <ArrowUpRight size={14} />
                        </button>
                      )}
                    </div>
                  )}

                  {showImageOptions && (
                    <div className="settings-group">
                      <SettingRow icon={<ScanText size={17} />} title="飞桨 OCR 文字识别" description={settings.ocr ? settings.ocrModel === "tiny" ? "本地运行 · 轻量模型约 6.3 MB" : "本地运行 · 标准模型约 21.5 MB" : "为扫描页和图中文字添加可搜索内容"}>
                        <Toggle checked={settings.ocr} onChange={(value) => updateSetting("ocr", value)} disabled={busy} label="启用飞桨 OCR 文字识别" />
                      </SettingRow>
                      {settings.ocr && (
                        <>
                          <label className="inline-select"><span>OCR 模型</span><div className="select-wrap"><select value={settings.ocrModel} onChange={(event) => updateSetting("ocrModel", event.target.value as ConversionSettings["ocrModel"])} disabled={busy}><option value="tiny">轻量 · 约 6.3 MB</option><option value="mobile">标准 · 约 21.5 MB</option></select><ChevronDown size={14} /></div></label>
                          <label className="inline-select"><span>识别语言</span><div className="select-wrap"><select value={settings.ocrLanguage} onChange={(event) => updateSetting("ocrLanguage", event.target.value as ConversionSettings["ocrLanguage"])} disabled={busy}><option value="ch">简体中文 + English</option><option value="en">English</option><option value="japan">日本語</option></select><ChevronDown size={14} /></div></label>
                        </>
                      )}
                      <SettingRow icon={<Image size={17} />} title="页面清晰度" description="更高 DPI 会增加文件体积和耗时">
                        <div className="select-wrap compact"><select value={settings.dpi} onChange={(event) => updateSetting("dpi", Number(event.target.value))} disabled={busy}><option value={96}>轻量 · 96 DPI</option><option value={120}>标准 · 120 DPI</option><option value={150}>清晰 · 150 DPI</option><option value={180}>高清 · 180 DPI</option></select><ChevronDown size={14} /></div>
                      </SettingRow>
                      <SettingRow icon={<Sparkles size={17} />} title="JPEG 质量" description={`${Math.round(settings.quality * 100)}% · 推荐 80–90%`}>
                        <input className="quality-range" type="range" min="0.7" max="0.95" step="0.01" value={settings.quality} onChange={(event) => updateSetting("quality", Number(event.target.value))} disabled={busy} aria-label="JPEG 质量" />
                      </SettingRow>
                      <SettingRow icon={<BookOpen size={17} />} title="目录分组" description="每组页面在阅读器目录中显示一项">
                        <div className="select-wrap compact"><select value={settings.pagesPerSection} onChange={(event) => updateSetting("pagesPerSection", Number(event.target.value))} disabled={busy}><option value={10}>10 页 / 组</option><option value={20}>20 页 / 组</option><option value={30}>30 页 / 组</option><option value={50}>50 页 / 组</option></select><ChevronDown size={14} /></div>
                      </SettingRow>
                    </div>
                  )}

                  <div className="settings-group">
                    <SettingRow icon={<QrCode size={17} />} title="自动移除二维码" description="本地识别并清除页面、插图和封面中的二维码，默认开启">
                      <Toggle checked={settings.removeQrCodes} onChange={(value) => updateSetting("removeQrCodes", value)} disabled={busy} label="自动移除二维码" />
                    </SettingRow>
                    <SettingRow icon={<BookMarked size={17} />} title="包含封面" description={analysis?.coverBlob ? "使用 PDF 首页作为电子书封面" : "PDF 首页不可用，将生成文字封面"}>
                      <Toggle checked={settings.includeCover} onChange={(value) => updateSetting("includeCover", value)} disabled={busy} label="包含封面" />
                    </SettingRow>
                    {analysis?.hasTrailingInfoPage && (
                      <SettingRow icon={<FileCheck2 size={17} />} title="移除来源说明页" description="自动排除 PDF 末尾的扫描来源信息页">
                        <Toggle checked={settings.removeTrailingInfo} onChange={(value) => updateSetting("removeTrailingInfo", value)} disabled={busy} label="移除来源说明页" />
                      </SettingRow>
                    )}
                  </div>
                </section>
              </div>

              <aside className="summary-column">
                {phase === "result" && result ? (
                  <div className="download-card">
                    <div className="success-mark"><CheckCircle2 size={30} /></div>
                    <span className="card-overline">{resultFormatLabel} READY</span>
                    <h2>电子书已准备好</h2>
                    <p className="download-filename">{result.filename}</p>
                    <div className="download-stats">
                      <span><strong>{formatBytes(result.size)}</strong>文件大小</span>
                      <span><strong>{result.pageCount}</strong>页数</span>
                      <span><strong>{resultModeLabel}</strong>排版</span>
                    </div>
                    {result.metrics.ocrPages > 0 && (
                      <div className="result-metrics">
                        OCR {result.metrics.ocrPages} 页 · 平均置信度 {Math.round(result.metrics.averageOcrConfidence * 100)}% · 平均 {Math.round(result.metrics.averageOcrMs)} ms/页
                      </div>
                    )}
                    {Object.values(result.metrics.timings).some((value) => value > 0) && (
                      <div className="result-metrics">
                        耗时 · 解析 {formatDuration(result.metrics.timings.parseMs)} · 版面 {formatDuration(result.metrics.timings.layoutMs)} · OCR {formatDuration(result.metrics.timings.ocrMs)} · 渲染 {formatDuration(result.metrics.timings.renderMs)} · 打包 {formatDuration(result.metrics.timings.packagingMs)}
                      </div>
                    )}
                    {result.metrics.pageDiagnostics.length > 0 && (
                      <div className="result-metrics">
                        页面路由 · 原生 {result.metrics.pageDiagnostics.filter((page) => page.route === "native").length} · OCR {result.metrics.pageDiagnostics.filter((page) => page.route === "ocr").length} · 混合 {result.metrics.pageDiagnostics.filter((page) => page.route === "mixed").length} · 复杂 {result.metrics.pageDiagnostics.filter((page) => page.route === "complex").length} · 版面 {result.metrics.pageDiagnostics.filter((page) => page.layoutAnalyzed).length} 页 · 预取 {result.metrics.prefetchedPages} 页
                      </div>
                    )}
                    <a className="primary-button download-button" href={downloadUrl} download={result.filename}><Download size={19} /> 下载 {resultFormatLabel}</a>
                    <button type="button" className="secondary-button adjust-button" onClick={() => setPhase("ready")}><RotateCcw size={15} /> 调整设置</button>
                    <span className="download-hint"><FolderDown size={14} /> 文件已在本地生成，点击后由浏览器保存</span>
                  </div>
                ) : phase === "converting" ? (
                  <div className="conversion-card" aria-live="polite">
                    <div className="conversion-card-head"><span className="conversion-icon"><LoaderCircle size={22} className="spin" /></span><div><small>CONVERTING</small><h2>正在整理你的书籍</h2></div><strong>{Math.round(progress.percent)}%</strong></div>
                    <p className="conversion-message">{progress.message}</p>
                    <div className="progress-track"><span style={{ width: `${Math.min(100, progress.percent)}%` }} /></div>
                    <div className="progress-foot"><span>{progress.currentPage > 0 ? `进度 ${progress.currentPage} / ${progress.totalPages}` : "正在准备转换环境"}</span><button type="button" onClick={() => abortRef.current?.abort()}>取消转换</button></div>
                    <div className="conversion-privacy"><ShieldCheck size={14} /> 模型推理与电子书打包均在本地完成</div>
                  </div>
                ) : (
                  <div className="conversion-card">
                    <div className="summary-cover">{coverUrl ? <img src={coverUrl} alt="" /> : <BookOpen size={30} />}</div>
                    <span className="card-overline">CONVERSION SUMMARY</span>
                    <h2>{modeLabel} {outputFormatLabel}</h2>
                    <p>{smartMixed ? "逐页选择最合适的排版方式" : effectiveMode === "reflow" ? "文字优先，适合自适应阅读" : "保留高清原版页面"}</p>
                    <div className="summary-list">
                      <div><span><FileText size={15} /> 源文件</span><strong>{analysis?.pageCount} 页 · {kindLabel}</strong></div>
                      <div><span><PackageCheck size={15} /> 输出</span><strong>{outputFormatLabel} · {settings.pagesPerSection} 页/目录组</strong></div>
                      <div><span><Database size={15} /> 模型</span><strong>{requiredModelCount ? `${requiredModelCount} 项 · 约 ${estimatedDownloadMb.toFixed(1)} MB` : "无需下载"}</strong></div>
                    </div>
                    <button type="button" className="model-summary-button" onClick={() => setModelOpen(true)}><CloudDownload size={15} /> 管理模型下载与缓存 <ArrowUpRight size={14} /></button>
                    <button type="button" className="primary-button convert-button" onClick={() => void startConversion()} disabled={autoPreparingModels} data-testid="convert-button"><Sparkles size={17} /> {autoPreparingModels ? "正在准备模型" : "开始转换"} <ArrowRight size={17} /></button>
                    <span className="action-footnote"><LockKeyhole size={13} /> PDF 不会离开当前设备</span>
                  </div>
                )}
                <div className="privacy-note"><ShieldCheck size={16} /><span>PDF 只在当前浏览器标签页中读取，不会发送到任何服务器。</span></div>
              </aside>
            </div>

            {phase === "result" && result && (
              <div className="result-details">
                {result.warnings.length > 0 && <div className="warning-note"><AlertTriangle size={15} />{result.warnings.join("；")}</div>}
                {result.metrics.pageDiagnostics.some((page) => page.flags.length > 0) && (
                  <details className="toc-preview diagnostics-preview">
                    <summary>质量复核 <span>{result.metrics.pageDiagnostics.filter((page) => page.flags.length > 0).length} 页需要关注</span><ChevronDown size={15} /></summary>
                    <ol>
                      {result.metrics.pageDiagnostics.filter((page) => page.flags.length > 0).map((page) => (
                        <li key={page.pageNumber}>
                          <span>{String(page.pageNumber).padStart(2, "0")}</span>
                          <div>{page.flags.map((flag) => QUALITY_FLAG_LABELS[flag]).join(" · ")}<small>{ROUTE_LABELS[page.route]}页{page.ocrConfidence > 0 ? ` · OCR 置信度 ${Math.round(page.ocrConfidence * 100)}%` : ""}</small></div>
                        </li>
                      ))}
                    </ol>
                  </details>
                )}
                <details className="toc-preview">
                  <summary>预览目录 <span>{result.chapters.length} 个目录项</span><ChevronDown size={15} /></summary>
                  <ol>{result.chapters.map((chapter, index) => <li key={`${chapter.file}-${index}`}><span>{String(index + 1).padStart(2, "0")}</span>{chapter.title}<small>源 PDF 第 {chapter.page} 页</small></li>)}</ol>
                </details>
              </div>
            )}
          </section>
        )}

        <section className="trust-strip">
          <span><ShieldCheck size={16} /> 本地转换，不上传文件</span>
          <span><Zap size={16} /> WebAssembly 驱动，无需安装</span>
          <span><FileCheck2 size={16} /> 输出 EPUB、FB2、HTML 与 TXT</span>
        </section>
      </main>

      <footer className="site-footer"><span>页舟 <span className="footer-dot">·</span> 给书籍一次新的开始</span><span>pdf.js <span>×</span> PP-DocLayoutV3 <span>×</span> PaddleOCR <span>×</span> JSZip</span></footer>

      {modelOpen && (
        <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) closeModelManager(); }}>
          <aside className="model-drawer" role="dialog" aria-modal="true" aria-labelledby="model-title">
            <div className="drawer-head">
              <div><span className="drawer-icon"><Database size={20} /></span><div><small>MODEL MANAGER</small><h2 id="model-title">模型下载与缓存</h2></div></div>
              <button type="button" className="modal-close" aria-label="关闭模型管理" onClick={closeModelManager}><X size={19} /></button>
            </div>
            <p className="drawer-intro">所有模型均随开源仓库发布，并从站点的 <code>/models/</code> 目录加载。可分别准备 OCR 与版面模型，不会上传你的 PDF。</p>
            {autoPreparingModels && <div className="auto-prepare-note"><Sparkles size={16} /><span>正在为本次转换准备所需模型，完成后将自动开始转换。</span></div>}
            {modelCacheLoading && <div className="cache-loading"><LoaderCircle size={15} className="spin" /> 正在检查本地缓存…</div>}
            {modelCacheError && <div className="drawer-error" role="alert"><AlertTriangle size={15} />{modelCacheError}</div>}
            <div className="model-list">
              <ModelCard
                icon={<ScanText size={20} />}
                title="飞桨 OCR · 轻量"
                description="PP-OCRv6 tiny · 适合速度优先与一般清晰度"
                size="约 6.3 MB"
                cache={ocrTinyCache}
                required={needsOcr && settings.ocrModel === "tiny"}
                preparing={preparingModel === "ocr-tiny"}
                locked={autoPreparingModels}
                onPrepare={() => void prepareModel("ocr-tiny")}
                onClear={() => void clearModelCache("ocr-tiny")}
              />
              <ModelCard
                icon={<ScanText size={20} />}
                title="飞桨 OCR · 标准"
                description="PP-OCRv5 mobile · 适合低清扫描与复杂文本"
                size="约 21.5 MB"
                cache={ocrMobileCache}
                required={needsOcr && settings.ocrModel === "mobile"}
                preparing={preparingModel === "ocr-mobile"}
                locked={autoPreparingModels}
                onPrepare={() => void prepareModel("ocr-mobile")}
                onClear={() => void clearModelCache("ocr-mobile")}
              />
              <ModelCard
                icon={<BookOpenText size={20} />}
                title="智能版面分析"
                description="PP-DocLayoutV3 FP16 · 40.0 MB + 34.3 MB 分片 · WebGPU / WASM 自动回退"
                size="约 74 MB"
                cache={layoutCache}
                required={needsLayout}
                preparing={preparingModel === "layout"}
                locked={autoPreparingModels}
                onPrepare={() => void prepareModel("layout")}
                onClear={() => void clearModelCache("layout")}
              />
            </div>
            {modelProgress && (
              <div className="model-progress" aria-live="polite">
                <div><span>{preparingModel ? <LoaderCircle size={15} className="spin" /> : <CheckCircle2 size={15} />}{modelProgress.message}</span>{modelProgress.percent !== null && <strong>{Math.round(modelProgress.percent)}%</strong>}</div>
                <div className="progress-track">{modelProgress.percent !== null && <span style={{ width: `${Math.min(100, modelProgress.percent)}%` }} />}</div>
              </div>
            )}
            <div className="drawer-actions">
              <button type="button" className="primary-button" onClick={() => void prepareRequiredModels()} disabled={Boolean(preparingModel) || autoPreparingModels || !requiredModelCount}><CloudDownload size={17} /> 一键准备当前所需模型</button>
              {preparingModel && <button type="button" className="secondary-button" onClick={() => modelAbortRef.current?.abort()}>取消下载</button>}
            </div>
            <div className="drawer-note"><HardDrive size={15} /><span>缓存空间因浏览器而异；清理后不会影响已生成的电子书。</span></div>
          </aside>
        </div>
      )}

      {verticalPrompt && (
        <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) cancelVerticalChoice(); }}>
          <section className="choice-modal" role="dialog" aria-modal="true" aria-labelledby="vertical-title">
            <span className="modal-icon"><BookOpenText size={26} /></span>
            <span className="eyebrow">VERTICAL LAYOUT</span>
            <h2 id="vertical-title">{verticalPrompt.source === "analysis" ? "检测到竖版书籍" : `第 ${verticalPrompt.page} 页检测到竖版文字`}</h2>
            <p>这本书使用从右至左的竖排阅读顺序。请选择电子书的处理方式，之后同方向页面将沿用此选择。</p>
            <div className="choice-list">
              <button type="button" onClick={() => chooseVerticalMode("preserve")}>
                <span className="choice-icon"><BookOpen size={21} /></span>
                <span><strong>保留竖版</strong><small>使用原版页面图像，保留书法、批注与复杂版式。</small></span>
                <ArrowRight size={17} />
              </button>
              <button type="button" onClick={() => chooseVerticalMode("horizontal")}>
                <span className="choice-icon"><ArrowRight size={21} /></span>
                <span><strong>改为横版</strong><small>按栏序重组为横排文字；无法安全保留插图时回退原版。</small></span>
                <ArrowRight size={17} />
              </button>
            </div>
            <button type="button" className="secondary-button modal-done" onClick={cancelVerticalChoice}>{verticalPrompt.source === "analysis" ? "稍后选择" : "取消转换"}</button>
          </section>
        </div>
      )}

      {helpOpen && (
        <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setHelpOpen(false); }}>
          <section className="help-modal" role="dialog" aria-modal="true" aria-labelledby="help-title">
            <button type="button" className="modal-close" aria-label="关闭使用指南" onClick={() => setHelpOpen(false)}><X size={19} /></button>
            <span className="modal-icon"><Sailboat size={26} /></span>
            <span className="eyebrow">QUICK GUIDE</span>
            <h2 id="help-title">三步，把 PDF 变成电子书</h2>
            <div className="guide-step"><span>1</span><div><h3>选择一本书</h3><p>拖入 PDF 或点击选择。页舟会检查页数、文字层和封面，全程在本地完成。</p></div></div>
            <div className="guide-step"><span>2</span><div><h3>确认智能转换设置</h3><p><strong>智能</strong>会结合文字层、飞桨 OCR 和 PP-DocLayoutV3：纯文字页重排，安全插图页保留裁剪插图，表格、公式或复杂页面保留原版。竖版与简繁体也可在转换前设置。</p></div></div>
            <div className="guide-step"><span>3</span><div><h3>准备模型，完成后下载</h3><p>若所需模型尚未缓存，点击<strong>开始转换</strong>会自动打开“模型与缓存”，准备完成后继续转换。转换完成后，点击结果区的大按钮即可保存电子书。</p></div></div>
            <div className="guide-tip"><AlertTriangle size={17} /><p>大文件转换会占用较多内存，建议关闭其他标签页。扫描书建议从 120 DPI 开始，确认效果后再尝试更高清晰度。</p></div>
            <button type="button" className="primary-button modal-done" onClick={() => setHelpOpen(false)}>知道了 <ArrowRight size={16} /></button>
          </section>
        </div>
      )}
    </div>
  );
}
