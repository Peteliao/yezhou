# 页舟 · PDF 转电子书工作台

体验地址：<https://peteliao.github.io/yezhou/>

当前版本：**2.0.6**

页舟是一个纯前端 PDF 转电子书工具。PDF 读取、OCR、版面分析与电子书生成都在浏览器本地完成，不会上传文档；只有首次使用所需的模型与运行时资源会从网络下载。

## 功能

- 自动区分文字版、扫描版与混合版面 PDF。
- 扫描书默认启用 OCR 与版面重排：安全页输出可搜索、可自适应排版的正文，插图单独保留，复杂页仍可回退为原图。
- 无 PDF 书签时从印刷目录恢复真实章节标题、层级和 EPUB 跳转锚点，兼容跨页目录、右栏页码及分行标题。
- 飞桨 PaddleOCR 本地文字识别，加载失败时自动降级到 Tesseract 兼容识别。
- PP-DocLayoutV3 智能分析文字、插图、表格与阅读顺序。
- 安全页面重排，复杂页面保留固定版面，支持智能混合输出。
- 竖版书籍可选择保留竖版或改为横排；简体、繁体可选择保持原文、转为简体或转为繁体。
- 模型缺失时自动打开“模型与缓存”，准备完成后继续转换。
- WebGPU / WASM 自动回退。
- 模型下载进度、取消、缓存状态与缓存清理。
- EPUB 3 封面、目录、元数据与本地下载。
- 支持 EPUB、FB2、单文件 HTML 与 TXT 导出。

## 输出格式

| 格式 | 适用场景 | 保留内容 | 限制 |
| --- | --- | --- | --- |
| EPUB 3 | 主流电子书阅读器、Apple Books、Kobo 等 | 重排正文、固定版面、插图、目录、元数据与样式 | 无 |
| FB2 | FictionBook 阅读器与支持 FB2 的软件 | 正文顺序、插图、标题与基础元数据 | 不支持 EPUB 固定版面元数据，复杂页面按正文顺序重排 |
| HTML | 浏览器阅读、归档与自行转换 | 正文、插图、样式与页内目录 | 单文件导出，图片以 Data URL 内嵌，文件体积可能增大 |
| TXT | 纯文字检索、摘录与简单阅读 | 标题、段落、图注与 OCR 文字 | 不保留图片、字体、目录跳转和版式 |

所有格式都先在本机生成标准 EPUB，再由浏览器解析并导出，不会上传 PDF、EPUB 或生成的电子书。下载文件名与 MIME 类型会随所选格式自动变化。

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

## 模型与运行时清单

所有需要下载的模型与 Tesseract 运行时资源都随本仓库发布在 [`public/models/`](public/models/)，运行时从当前站点的 `/models/` 目录加载，不依赖第三方模型 CDN。精确文件、字节数和 SHA-256 校验值以 [`public/models/manifest.json`](public/models/manifest.json) 为准；总许可文本见 [`public/models/LICENSE-APACHE-2.0.txt`](public/models/LICENSE-APACHE-2.0.txt)。

| 模型 / 资源 | 版本与用途 | 精度 / 格式 | 大小 | 来源 | 许可 |
| --- | --- | --- | ---: | --- | --- |
| PP-OCRv6 tiny | 默认轻量 OCR，含文字检测与识别 | ONNX，det + rec | 6,318,080 B（6.3 MB） | [Paddle 官方模型](https://paddle-model-ecology.bj.bcebos.com/paddlex/official_inference_model/paddle3.0.0/PP-OCRv6_tiny_det_onnx_infer.tar) | Apache-2.0 |
| PP-OCRv5 mobile | 标准 OCR，含文字检测与识别，可按语言选择 | ONNX，det + rec | 21,544,960 B（21.5 MB） | [Paddle 官方模型](https://paddle-model-ecology.bj.bcebos.com/paddlex/official_inference_model/paddle3.0.0/PP-OCRv5_mobile_det_onnx_infer.tar) | Apache-2.0 |
| PP-DocLayoutV3 | 智能版面、表格/公式/插图检测与阅读顺序 | FP16 ONNX，模型版本 1.0.2，opset 18 | 74,279,796 B（74.3 MB） | [PaddlePaddle/PP-DocLayoutV3_safetensors](https://huggingface.co/PaddlePaddle/PP-DocLayoutV3_safetensors) | Apache-2.0 |
| Tesseract.js | PaddleOCR 初始化或推理失败时的兼容 OCR | Tesseract.js 7.0.0，LSTM OEM | worker 111,307 B；core 11,701,723 B | [naptha/tesseract.js](https://github.com/naptha/tesseract.js) | Apache-2.0 |
| Tesseract 语言包 | 中文、英文、日文识别 | `chi_sim`、`eng`、`jpn` | 20,159,757 / 10,923,060 / 16,163,676 B | [naptha/@tesseract.js-data](https://github.com/naptha/@tesseract.js-data) | Apache-2.0 |
| OpenCC-JS | 本地简体/繁体词典转换，不参与 OCR 或版面推理 | 随构建发布的 JavaScript 词典 | 无运行时模型下载 | [nk2028/opencc-js](https://github.com/nk2028/opencc-js) 1.4.2 | MIT AND Apache-2.0 |

### PaddleOCR 文件

| 文件 | 字节数 |
| --- | ---: |
| `public/models/ocr/PP-OCRv6_tiny_det.tar` | 1,792,000 |
| `public/models/ocr/PP-OCRv6_tiny_rec.tar` | 4,526,080 |
| `public/models/ocr/PP-OCRv5_mobile_det.tar` | 4,843,520 |
| `public/models/ocr/PP-OCRv5_mobile_rec.tar` | 16,701,440 |

运行 SDK 为 `@paddleocr/paddleocr-js` 0.4.2。轻量与标准模型使用独立缓存和独立清理按钮；模型初始化时使用 WebGPU 可用后端，否则回退到 WASM。

### 版面模型分片

仅托管 FP16 精度，拆分为两个均低于 GitHub 50 MB 限制的文件：

| 文件 | 字节数 |
| --- | ---: |
| `public/models/layout/fp16/model-fp16.part01.bin` | 40,000,000 |
| `public/models/layout/fp16/model-fp16.part02.bin` | 34,279,796 |
| 组装后完整模型 SHA-256 | `463ba56faa555baf84271b4002b33b0c5fcc50776fe4f39344235eccb72073f2` |

运行 SDK 为 `web-sdk-pp-doclayoutv3` 1.2.0，底层为 ONNX Runtime Web 1.27.0。SDK 清单见 [`public/models/layout/fp16/sdk-manifest.json`](public/models/layout/fp16/sdk-manifest.json)，输入尺寸为 800×800。

### Tesseract 兜底资源

| 文件 | 字节数 |
| --- | ---: |
| `public/models/tesseract/worker.min.js` | 111,307 |
| `public/models/tesseract/core/tesseract-core-lstm.wasm.js` | 3,896,484 |
| `public/models/tesseract/core/tesseract-core-simd-lstm.wasm.js` | 3,899,472 |
| `public/models/tesseract/core/tesseract-core-relaxedsimd-lstm.wasm.js` | 3,905,767 |
| `public/models/tesseract/lang/chi_sim.traineddata.gz` | 20,159,757 |
| `public/models/tesseract/lang/eng.traineddata.gz` | 10,923,060 |
| `public/models/tesseract/lang/jpn.traineddata.gz` | 16,163,676 |

中文默认加载 `chi_sim+eng`，英文加载 `eng`，日文加载 `jpn`。浏览器根据 WASM 特性选择对应 core；只有 PaddleOCR 失败时才加载 Tesseract。

### 缓存与隐私

- PaddleOCR 缓存：`yezhou-paddleocr-models-v2`，tiny 与 mobile 分别校验、下载和清理。
- 版面模型缓存：`yezhou-layout-models-v1`，按分片下载与校验；中断后可继续，损坏分片会自动删除并重新下载。
- PaddleOCR 与版面模型均校验文件大小和 SHA-256；浏览器 HTTP 缓存负责 Tesseract 运行时与语言包。
- OpenCC 词典在构建时打包，简繁转换按需加载对应字典，不发起运行时下载。
- PDF 页面、OCR 文本和电子书打包均在浏览器本地完成，不会上传文档。只有模型、运行时资源与站点静态文件需要联网。

## 技术栈

React、TypeScript、Vite、PDF.js、PaddleOCR.js、PP-DocLayoutV3、ONNX Runtime Web、Tesseract.js、JSZip。

## 2.0.6 验证

- `npm test`：63 项回归测试通过，覆盖扫描页重排、插图分离、目录层级与 EPUB 导航锚点。
- `npm run typecheck`、`npm run build`：通过。
- 使用《荒野丛林》真实 OCR 坐标验证了无“目录”标记、右栏页码、跨页目录、分行章节标题及装饰文字过滤。
- 431 页整书尚未完成浏览器端视觉验收；自动检测隐藏页面时 PDF 渲染会停滞，需在可见浏览器面板中重试。
