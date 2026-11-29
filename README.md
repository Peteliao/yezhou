# 页舟 · PDF 转 EPUB 工作台

体验地址：<https://peteliao.github.io/yezhou/>

页舟是一个纯前端 PDF 转 EPUB 工具。PDF 读取、OCR、版面分析与电子书生成都在浏览器本地完成，不会上传文档；只有首次使用所需的模型与运行时资源会从网络下载。

## 功能

- 自动区分文字版、扫描版与混合版面 PDF。
- 飞桨 PaddleOCR 本地文字识别，加载失败时自动降级到 Tesseract 兼容识别。
- PP-DocLayoutV3 智能分析文字、插图、表格与阅读顺序。
- 安全页面重排，复杂页面保留固定版面，支持智能混合输出。
- WebGPU / WASM 自动回退。
- 模型下载进度、取消、缓存状态与缓存清理。
- EPUB 3 封面、目录、元数据与本地下载。

## 本地运行

```bash
npm install
npm run dev
```

生产构建：

```bash
npm run typecheck
npm run build
npm run preview
```

首次处理扫描 PDF 时，轻量 OCR 模型约 6.3 MB，版面模型约 74 MB。纯文字 PDF 默认无需下载模型。模型会被浏览器缓存，可在“模型与缓存”中提前准备或清理。

## 模型托管与缓存

所有运行所需的模型文件都随本仓库发布在 [`public/models/`](public/models/)，运行时从当前站点的 `/models/` 目录加载，不依赖第三方模型 CDN。文件来源、大小和 SHA-256 校验值记录在 [`public/models/manifest.json`](public/models/manifest.json)。

| 模型 | 用途 | 大小 | 仓库文件 |
| --- | --- | ---: | --- |
| PP-OCRv6 tiny | 轻量 OCR | 约 6.3 MB | `public/models/ocr/` |
| PP-OCRv5 mobile | 标准 OCR | 约 21.5 MB | `public/models/ocr/` |
| PP-DocLayoutV3 FP16 | 智能版面与阅读顺序 | 约 74 MB | `public/models/layout/fp16/` |
| Tesseract 兼容 OCR | PaddleOCR 失败时的兜底 | 按需加载语言包 | `public/models/tesseract/` |

版面模型仅托管 FP16 精度，并拆分为 40.0 MB 与 34.3 MB 两个分片，单文件均低于 GitHub 的 50 MB 限制。浏览器按分片下载、校验并缓存，随后在本地组装完整模型；下载中断后可继续，损坏的缓存会自动删除并重新下载。轻量与标准 OCR 使用独立缓存状态，可分别准备和清理。

## 技术栈

React、TypeScript、Vite、PDF.js、PaddleOCR.js、PP-DocLayoutV3、ONNX Runtime Web、Tesseract.js、JSZip。
