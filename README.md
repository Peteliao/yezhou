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

## 技术栈

React、TypeScript、Vite、PDF.js、PaddleOCR.js、PP-DocLayoutV3、ONNX Runtime Web、Tesseract.js、JSZip。
