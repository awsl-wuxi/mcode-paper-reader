# 文献精读 · Paper Reader Mini App

在 MiniMax Code 桌面端里直接精读英文论文的本地优先 Mini App：内置开源 [pdf.js](https://github.com/mozilla/pdf.js) 渲染 PDF，划词即译、选中即问、一键翻译整页，每篇文献一个独立 AI 会话，并在每次整页翻译后自动整理长期记忆。**翻译、对话与记忆整理全部由 MiniMax Code 自带 Agent 提供，不需要填写任何 API Key。**

![阅读界面](screenshots/01-read.png)

## 功能

- **划选翻译**：在 PDF 上拖选任意文字，浮条点「翻译」即在选区旁弹出译文；弹层始终限制在阅读区内，上下滚动时跟着选中的文字移动，选中的文字滚出视野后自动收起，不会固定在屏幕上遮挡内容。
- **选中文字问 AI**：拖选后点「问 AI」，选中片段作为引用带入右侧对话，直接追问。
- **一键翻译整页**：按版面把当前页切成段落（自动区分单栏 / 双栏、过滤旋转水印与邮箱块），逐段译为中文并缓存；可一键重译、可开关原文对照。
- **每篇文献独立 AI 会话**：对话按文章隔离存储，每篇对应一个独立的 MCode Agent 会话（续聊复用同一会话），顶部下拉可单独切换本文使用的模型；模型列表实时取自 MCode 当前可用的模型目录。
- **长期记忆**：每次整页翻译完成后自动在后台提炼术语译法、研究兴趣、翻译偏好与论文摘要，后续翻译与对话会读取这份记忆；可在「长期记忆」面板逐条删除或清空。
- **缩放文章页面**：工具栏 `− / 百分比 / +` 在 50%–300% 间缩放（100% 为适应宽度），点击百分比一键回到 100%；快捷键 `+` / `−` / `0`；在触控板上直接双指捏合（无需按任何键），或 `Ctrl/⌘ + 滚轮`，即可围绕指针位置连续缩放；放大后可横向 / 纵向滚动，缩放时保持当前阅读位置不跳走。
- **阅读体验**：上一页 / 下一页、页码跳转、键盘 ← → 翻页；支持拖入 PDF；明暗主题跟随系统；窄屏下侧栏与面板变为抽屉。
- **本地优先**：不依赖外网 CDN、不保存任何 API Key；所有数据写入 Mini App 自己的数据目录。

| 划选翻译 | 选中问 AI · 对话 |
| --- | --- |
| ![划选翻译](screenshots/02-selection-translate.png) | ![对话](screenshots/03-chat.png) |
| **整页翻译** | **长期记忆** |
| ![整页翻译](screenshots/04-page-translation.png) | ![长期记忆](screenshots/05-memory.png) |
| **缩放文章页面** | **切换模型** |
| ![缩放文章页面](screenshots/09-zoom.png) | ![切换模型](screenshots/07-model-switch.png) |
| **深色模式** | **窄屏抽屉** |
| ![深色模式](screenshots/08-dark.png) | ![窄屏](screenshots/06-mobile.png) |

## 安装与使用

1. 将本目录复制到 MiniMax Code 数据目录的插件目录下，目录名保持 `paper-reader`（默认路径：`~/.minimax/plugins/paper-reader/`）。
2. 在 MiniMax Code 桌面端启用插件「文献精读」。
3. 在对话中让 Agent 打开「文献精读」，或在 Mini App 列表中直接打开；页面入口为 `/reader`。
4. 首次使用先导入 PDF：点左上角「导入 PDF」（或把 PDF 拖到阅读区）。
5. **首次调用 AI 时**，MiniMax Code 会弹出授权询问「允许「文献精读」发起 Agent 任务？」——点「始终允许」或「本次允许」后即可正常翻译与对话。这是因为插件在 `miniapp.json` 中声明了 `"permissions": { "agent": ["run"] }`，AI 能力由 MCode 的 Agent 提供。
6. 左下角「设置」只能选择默认模型；每篇文献还可以在顶部工具栏单独选择模型。旧版本保存在本机的 API Key 会在启动时自动清除。

## 数据与隐私

所有状态保存在 Mini App 的 `dataDir` 下，写入均为原子写（临时文件 + rename）：

| 路径 | 内容 |
| --- | --- |
| `settings.json` | 默认模型（不再保存 API Key 或接口地址） |
| `articles.json`、`pdfs/` | 文献元数据（含每篇的 `agentSessionId`）与 PDF 原文 |
| `chats/<articleId>.json` | 每篇文献独立的对话记录 |
| `pages/<articleId>.json` | 每页整页翻译缓存 |
| `memory.json` | 长期记忆（术语偏好 / 研究兴趣 / 翻译偏好 / 读过的论文） |

- 所有 AI 调用都通过 MiniMax Code 的 `context.agent` 发起，由你在 MCode 中已配置的模型完成；插件本身不保存、不读取、不转发任何 API Key。
- 提示词要求 Agent「不要调用任何工具」，翻译与记忆整理类一次性调用使用新会话，不弹工具授权。
- 不加载任何第三方统计或 CDN 资源；pdf.js 全部文件随包内置。
- PDF 解析与文字层提取在浏览器本地完成；划选翻译、整页翻译与对话会把选中的文字、当前页提取文本作为提示词交给 MCode Agent。

## 技术架构

- **Node 运行时**（`miniapp/node/server.mjs`，仅用 `node:http` 与 Node 内置模块）：
  - 静态资源 `/assets/*`（含内置 pdf.js）、页面 `/reader`；
  - `/api/settings`、`/api/models`、`/api/articles`（导入 / 列表 / 改模型与进度 / 删除 / PDF 原文 / 对话 / 页面译文）、`/api/translate-selection`、`/api/memory`、`/api/health`；
  - **MCode Agent 适配层**：`context.agent.models()` 读取模型目录（60 秒缓存，key 为 `providerId::modelId`）；`context.agent.run({ text, model?, sessionId?, whenBusy? }, { signal })` 执行翻译 / 对话 / 记忆整理；错误码统一映射为中文提示（`NOT_PERMITTED`、`PERMISSION_DENIED`、`APPROVAL_REQUIRED`、`BUSY`、`SESSION_NOT_FOUND` 等）；
  - 统一错误格式 `{ error: { code, message } }`；串行写锁 + 原子落盘；后台串行记忆队列。
- **清单**（`miniapp/miniapp.json`）：`"permissions": { "agent": ["run"] }`；页面入口 `/reader`。
- **客户端**（`miniapp/client/`，原生 ES Module，无构建步骤）：
  - pdf.js 6.5.438 渲染画布，官方 `TextLayer` 生成可选中的透明文字层；
  - 客户端按行聚合文本项、检测双栏、以行宽第 80 百分位判断段尾，产出整页段落；
  - 明暗主题跟随 `prefers-color-scheme`，所有颜色取自 `--mcode-*` 设计变量。
- **长期记忆**：整页翻译落盘后入队一次整理任务，Agent 返回严格 JSON（术语、兴趣、偏好、摘要），合并去重后写入 `memory.json`；前端轮询 `/api/memory` 的 `pending` 字段展示「正在整理长期记忆…」。

## 目录结构

```
.
├── .minimax-plugin/plugin.json      # 插件清单（displayName、描述、示例问法）
├── icon.png
├── package.json                     # mcode.miniApp -> miniapp/miniapp.json
├── miniapp/
│   ├── miniapp.json                 # 页面入口 /reader、Node 入口、agent run 权限
│   ├── node/server.mjs              # Node 运行时：API + 静态资源 + MCode Agent 适配层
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
- 验收方式：
  - API 冒烟（`context.agent` 使用本地替身，不触网）：74 项全部通过，覆盖模型目录、设置校验、划选翻译、整页翻译与缓存、长期记忆、对话会话续聊与失效回滚、错误映射、旧 settings 清理；
  - Chrome 159 无头模式端到端验收：53 项全部通过（PDF 滚动与文字层、划选翻译与弹层跟随滚动、缩放按钮 / 点击重置 / 快捷键 / Ctrl+滚轮锚点缩放 / 触控板小步捏合累积缩放、引用问 AI、对话、整页翻译、长期记忆、设置弹窗、模型切换、刷新恢复、明暗主题、420px 窄屏抽屉，无 console 报错）；
  - 真实宿主页面：状态栏显示「AI 来自 MCode」，模型下拉来自宿主 Agent 的 10 个真实模型，设置弹窗无 API Key 输入；真实 AI 调用首次需在 MCode 弹窗中授权。

## 开源组件与许可

- [pdf.js](https://github.com/mozilla/pdf.js) 6.5.438（Mozilla Foundation，Apache License 2.0）：内置在 `miniapp/client/vendor/pdfjs/`，原始许可文件见 `miniapp/client/vendor/pdfjs/LICENSE`。
- 本项目其余代码由 awsl-wuxi 编写，以 [MIT License](LICENSE) 发布。
