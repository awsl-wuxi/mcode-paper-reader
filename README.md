# 文献精读 · Paper Reader Mini App

在 MiniMax Code 桌面端里直接精读英文论文的本地优先 Mini App：内置开源 [pdf.js](https://github.com/mozilla/pdf.js) 渲染 PDF，划词即译、选中即问、一键翻译整页，每篇文献一个独立 AI 会话，并在每次整页翻译后自动整理长期记忆。

![阅读界面](screenshots/01-read.png)

## 功能

- **划选翻译**：在 PDF 上拖选任意文字，浮条点「翻译」即在选区旁弹出译文。
- **选中文字问 AI**：拖选后点「问 AI」，选中片段作为引用带入右侧对话，直接追问。
- **一键翻译整页**：按版面把当前页切成段落（自动区分单栏 / 双栏、过滤旋转水印与邮箱块），逐段译为中文并缓存；可一键重译、可开关原文对照。
- **每篇文献独立 AI 会话**：对话按文章隔离存储，每篇可单独选择模型（模型列表取自接口 `/models`，当前环境含 `MiniMax-M4`、`DeepSeek-Flash` 等）。
- **长期记忆**：每次整页翻译完成后自动在后台提炼术语译法、研究兴趣、翻译偏好与论文摘要，后续翻译与对话会读取这份记忆；可在「长期记忆」面板逐条删除或清空。
- **阅读体验**：上一页 / 下一页、页码跳转、放大缩小、键盘 ← → 翻页；支持拖入 PDF；明暗主题跟随系统；窄屏下侧栏与面板变为抽屉。
- **本地优先**：不依赖外网 CDN；所有数据写入 Mini App 自己的数据目录。

| 划选翻译 | 选中问 AI · 对话 |
| --- | --- |
| ![划选翻译](screenshots/02-selection-translate.png) | ![对话](screenshots/03-chat.png) |
| **整页翻译** | **长期记忆** |
| ![整页翻译](screenshots/04-page-translation.png) | ![长期记忆](screenshots/05-memory.png) |

## 安装与使用

1. 将本目录复制到 MiniMax Code 数据目录的插件目录下，目录名保持 `paper-reader`（默认路径：`~/.minimax/plugins/paper-reader/`）。
2. 在 MiniMax Code 桌面端启用插件「文献精读」。
3. 在对话中让 Agent 打开「文献精读」，或在 Mini App 列表中直接打开；页面入口为 `/reader`。
4. 首次使用先导入 PDF：点左上角「导入 PDF」（或把 PDF 拖到阅读区）。
5. 模型 Key 有两种来源，二选一：
   - 点左下角「设置」填写 MiniMax API Key（只保存在本机数据目录，不会进入页面、日志或接口响应）；
   - 若本机已配置过 PDFMathTranslate 的大模型翻译，会自动复用 `~/.config/PDFMathTranslate/config.json` 中 `openailiked` 项的 Key 与接口地址。
6. 接口地址可改为任意 OpenAI 兼容端点（默认 `https://api.minimax.cn/v1`），模型下拉会自动刷新。

## 数据与隐私

所有状态保存在 Mini App 的 `dataDir` 下，写入均为原子写（临时文件 + rename）：

| 路径 | 内容 |
| --- | --- |
| `settings.json` | 默认模型、接口地址、App 内填写的 API Key |
| `articles.json`、`pdfs/` | 文献元数据与 PDF 原文 |
| `chats/<articleId>.json` | 每篇文献独立的对话记录 |
| `pages/<articleId>.json` | 每页整页翻译缓存 |
| `memory.json` | 长期记忆（术语偏好 / 研究兴趣 / 翻译偏好 / 读过的论文） |

- 唯一的对外网络请求是你在设置中配置的模型接口（默认 `https://api.minimax.cn/v1`）及其 `/models`、`/chat/completions`。
- API Key 仅在 Node 端请求头中使用，不写入日志，不出现在 `/api/settings` 等任何响应里。
- 不加载任何第三方统计或 CDN 资源；pdf.js 全部文件随包内置。
- PDF 解析与文字层提取在浏览器本地完成；整页翻译时会把当前页提取出的段落文本发给你配置的模型接口。

## 技术架构

- **Node 运行时**（`miniapp/node/server.mjs`，仅用 `node:http` 与 Node 内置模块）：
  - 静态资源 `/assets/*`（含内置 pdf.js）、页面 `/reader`；
  - `/api/settings`、`/api/models`、`/api/articles`（导入 / 列表 / 改模型与进度 / 删除 / PDF 原文 / 对话 / 页面译文）、`/api/translate-selection`、`/api/memory`、`/api/health`；
  - 统一错误格式 `{ error: { code, message } }`；串行写锁 + 原子落盘；后台串行记忆队列。
- **客户端**（`miniapp/client/`，原生 ES Module，无构建步骤）：
  - pdf.js 6.5.438 渲染画布，官方 `TextLayer` 生成可选中的透明文字层；
  - 客户端按行聚合文本项、检测双栏、以行宽第 80 百分位判断段尾，产出整页段落；
  - 明暗主题跟随 `prefers-color-scheme`，所有颜色取自 `--mcode-*` 设计变量。
- **长期记忆**：整页翻译落盘后入队一次整理任务，模型返回严格 JSON（术语、兴趣、偏好、摘要），合并去重后写入 `memory.json`；前端轮询 `/api/memory` 的 `pending` 字段展示「正在整理长期记忆…」。

## 目录结构

```
.
├── .minimax-plugin/plugin.json      # 插件清单（displayName、描述、示例问法）
├── icon.png
├── package.json                     # mcode.miniApp -> miniapp/miniapp.json
├── miniapp/
│   ├── miniapp.json                 # 页面入口 /reader，Node 入口 server.mjs
│   ├── node/server.mjs              # Node 运行时：API + 静态资源 + 模型调用
│   └── client/
│       ├── index.html
│       ├── app.css
│       ├── app.js
│       └── vendor/pdfjs/            # pdf.min.mjs、pdf.worker.min.mjs、LICENSE（Apache-2.0）
├── screenshots/                     # 验收截图
├── LICENSE                          # MIT
└── README.md
```

## 测试环境（Tested environment）

- 操作系统：macOS 27.2.1（arm64，Apple Silicon）
- 运行时：Node.js v24.19.0
- 桌面端：MiniMax Code 桌面端 3.1.30（内置 Electron Browser 会话）
- 验收方式：本地以同一份 Node 服务 + 真实模型接口跑通 API 冒烟（38 项全部通过）；用 Chrome 159 无头模式对真实页面做端到端验收（30 项全部通过，含：PDF 渲染与文字层、划选翻译、引用问 AI、多轮对话、整页翻译 9 段、长期记忆自动整理、刷新恢复、明暗主题、420px 窄屏抽屉，无 console 报错）。

## 开源组件与许可

- [pdf.js](https://github.com/mozilla/pdf.js) 6.5.438（Mozilla Foundation，Apache License 2.0）：内置在 `miniapp/client/vendor/pdfjs/`，原始许可文件见 `miniapp/client/vendor/pdfjs/LICENSE`。
- 本项目其余代码由 awsl-wuxi 编写，以 [MIT License](LICENSE) 发布。
