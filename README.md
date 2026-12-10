# TransBox 译盒

一个精简的 Chrome 扩展（Manifest V3），**TypeScript 开发 + esbuild 构建**。
划词即译、悬浮翻译框、截图 OCR 识别、生词收藏、整页翻译，多翻译服务可切换并自动回退。

> 版本 **0.9.0**：新增**一键提问 AI（热键直达）**——支持自由配置多条自定义热键（录制式，默认 `Alt+1` 为「给我解释解释这个是什么」、`Alt+2` 为「给我讲解讲解这个词汇」），选中文本后直接按键（或点悬浮框快捷芯片）即可调用已配置的 LLM 解答，支持 `{text}` 占位符、上下文消歧义、指定 LLM 模型、测试与一键切回翻译。完整变更见本文末尾。

## 功能

| 功能 | 快捷键 / 入口 | 说明 |
| --- | --- | --- |
| 弹出翻译框 | `Alt+T`（扩展命令）/ 自定义热键 | 页面上弹出悬浮翻译框；有选区时自动带入并翻译（滚动页面时跟随原文选区，**📌 固定**或手动拖动后解除；未固定时点外部空白处自动收起），无选区时自动聚焦输入。支持拖动、`Ctrl+Enter` 翻译、`Esc` 关闭、目标语言快速切换、「重译」（跳过缓存）、复制译文、原文/译文/卡片朗读、★ 收藏 |
| 划词自动翻译 | 选中文本 | 划词后自动弹出并翻译（不抢占页面焦点，不打断 `Ctrl+C`/三击/滚屏；可在设置关闭）；**已打开且正在编辑时不会覆盖输入** |
| 一键提问 AI | `Alt+1` / `Alt+2` / 自定义热键 / 面板芯片 | 0.9.0：默认 `Alt+1`「给我解释解释这个是什么」、`Alt+2`「给我讲解讲解这个词汇」，可在设置页自由增删、录制任意快捷键、自定义提示词（支持 `{text}` 占位符）并指定 LLM 模型（默认自动选用已配置的 LLM），支持 iframe 转发、朗读/复制/收藏与一键切回翻译 |
| 国际化（i18n） | 设置「界面语言」 | 0.8.0：内置 `zh_CN` / `en` 双语 `_locales` 与运行时切换（`auto` / `zh-CN` / `en`），实时同步弹窗、悬浮框、整页翻译、截图遮罩、右键菜单、热键诊断与全部错误提示 |
| 强制选中 | 按住热键修饰键 | 无视页面 `user-select: none` 强制可选中，并尽力拦截 JS 阻止选区；松开后还原 |
| 整页翻译 | `Alt+F`（扩展命令）/ 弹窗按钮 / 右键菜单 | 收集可见文本 → **有限并发批量**翻译 → 就地替换；可开「双语对照」（原文 + 译文同时可见）；再按一次还原，翻译途中再按一次取消 |
| 截图 OCR 识别 | `Alt+S`（扩展命令）/ 右键菜单 / 弹窗顶部「截图识别」按钮 | 截取当前可见标签页 → 全屏闭合 Shadow DOM 框选裁剪（支持 HiDPI 与缩放比例，右键或 `Esc` 取消）→ 调用视觉 LLM 识别文字并自动填入翻译框翻译 |
| 右键菜单 | 选中文本 / 页面 / 图片 | 「用译盒翻译选中文本」「打开译盒翻译框」「译盒：整页翻译 / 还原」「译盒：截图识别文字」 |
| 生词收藏 | 面板内 ★ / 卡片 ★ | 保存原文、译文、服务来源、上下文与来源页面；弹窗中搜索 / 朗读 / 复制 / 打开来源（仅 `http/https`）/ 删除 / **导入**（兼容原「划译助手」JSON）/ **导出 JSON** / 清空 |
| 朗读（TTS） | 原文区 / 顶栏 / 卡片 / 生词本 🔊 | 支持朗读原文（自动识别中/英/日/韩/俄语）、主译文、每张多服务卡片译文与生词本词条（默认开启）。后台代理 `chrome.tts` 并带防竞态序号与 `window.speechSynthesis` 自动降级 |
| 多服务列表并发显示 | 设置「翻译服务」列表 | 0.7.0：直接在统一列表中勾选任意多个服务（支持 Google / Bing / MyMemory / DeepL / 有道 / 百度 / 腾讯 / 多个自定义 LLM），悬浮框**并发请求、先到先显**、纵向堆叠卡片，每张卡支持独立朗读/复制/收藏/重译 |
| 翻译缓存 | 自动 | 7 天 TTL、最多 500 条，命中即跳过网络请求；LLM（含自定义实例）与 DeepLX 按端点/模型/API 形态隔离缓存；设置页可一键清理 |
| LaTeX 公式 | 自动 | 译文、AI 回复和生词本支持行内公式（`$...$`、`\(...\)`）和独立公式（`$$...$$`、`\[...\]`）；复制和导出仍保留原始文本 |
| 数据备份 | 设置 → 数据备份 | 一键导出设置、生词本和有效翻译缓存为带版本的 JSON；导入前确认覆盖。存储空间不足时优先恢复设置和生词本。文件含明文 API 密钥等凭据和翻译内容，请妥善保管，仅导入可信备份。Chrome 管理的扩展快捷键不在备份中 |

**两套快捷键互不影响**（0.3.0 起 UI 明确区分）：

- **扩展快捷键**：Chrome 管理，在 `chrome://extensions/shortcuts` 修改（默认 `Alt+T` / `Alt+F` / `Alt+S`）。
- **自定义热键（0.4.0 录制式）**：页面内脚本接管、松开按键触发，在弹窗「设置」里
  点「录制热键」后**直接按下想要的组合键、松开即完成**，不再填表单。
  - **不局限于 Ctrl/Alt/Shift**：支持 `Win/Cmd(Meta)`、`空格`、`方向键`、`标点`、
    `F1~F12`、`小键盘`，以及**多个普通键和弦**（如先按 `Ctrl+K` 再按 `J`）。
  - 只按修饰键并松开 = **仅修饰键**模式。单独短按 Alt（400 毫秒内松开）才触发；组合键、鼠标操作或失焦会取消。
  - 翻译框快捷键可切换开关：没有新选区时，再按一次关闭翻译框；有新选区时直接翻译。在 AI 模式中会切回翻译。
  - 旧配置（`Ctrl/Alt/Shift + 主键`）会自动兼容并显示，无需重录。
  - 无修饰键的纯键热键在输入框内不会触发（避免打断打字）；按住修饰键期间强制可选中。
  - 「热键诊断」页与内容脚本共用同一套匹配逻辑，录制结果可即时验证是否被浏览器截获。

## 翻译服务（统一列表自由勾选并发显示）

| 服务 | Key / 配置 | 批量方式 |
| --- | --- | --- |
| Google 翻译 | 免 Key | 逐条并发 5（免费 web 接口；编码超 1000 字符自动改用 POST） |
| Bing 翻译 | 免 Key | Web 端 `ttranslatev3`（逐条并发 4），从 `bing.com/translator` 提取并缓存会话令牌、并发合并、401/过期自动刷新 |
| MyMemory 翻译 | 免 Key | 逐条并发 3（本地启发式源语言检测 + 450 字符分片，自动检测配额用尽） |
| DeepL（API / DeepLX） | API Key 或 DeepLX URL | 官方 API（`:fx` 自动走 Free 版）原生批量；自建 DeepLX 逐条并发 5 |
| 有道翻译（智云 API） | App Key + App Secret | 逐条并发 3（`signType=v3` SHA-256 签名） |
| 百度翻译（开放平台） | App ID + 密钥 | 逐条并发 2（UTF-8 MD5 签名，多行自动拼接） |
| 腾讯翻译君（TMT） | SecretId + SecretKey + 地域 | 原生批量（`TextTranslateBatch` TC3-HMAC-SHA256，超 1800 字符自动分批） |
| LLM（OpenAI 兼容，支持多实例） | Base URL + Key + 模型 | `chat/completions` 与 `responses` 二选一，逐条并发 5；默认 LLM 兼作 OCR 视觉后端，可点「+ 添加 LLM」新增任意多个模型并发对比 |
| Mock | — | 占位实现，不联网，调试用 |

架构是 **类 + 注册表**：所有服务继承 `TranslateProvider`，实现一个
`translateBatch(texts, opts)` 即可接入新服务（如 DeepL），详见 `PROVIDER.md`。

**自动回退**：主服务失败时自动改用「备用服务」（默认 Bing，可在设置修改），
面板会提示「已自动回退到备用服务」。可在设置关闭（或由调用方传 `noFallback: true` 显式关闭）；Mock 不参与回退。

**多服务并发显示（0.7.0+）**：在统一服务列表中勾选 2 个及以上服务后自动开启并发显示，
悬浮框先按列表顺序渲染所有服务骨架卡片，并行发起独立的 `TRANSLATE_BATCH` 请求（**先到先显**，互不阻塞），
每张卡片带服务名、缓存标记以及**独立朗读 🔊 / 复制 ⧉ / 收藏 ★ / 重译 ↻** 按钮；
个别服务失败只影响它自己的卡片（显示错误），其余照常显示。
主服务（★ 标星项）卡片高亮，并作为顶栏复制 / 朗读 / 收藏使用的译文。
仅勾选 1 个服务即自动回到单服务模式；同时保留 `TRANSLATE_MULTI` 后台聚合消息并共享同一份翻译缓存
（key = `providerTag|to|from|texts`，其中 LLM 会带上端点、模型与 API 形态）。

普通网络请求带 **15 秒超时**，LLM（翻译与截图 OCR）带 **30 秒超时**，避免某条挂起拖死整页翻译。

## 开发与构建

```bash
npm install
npm run build       # 清空 dist/ → src/*.ts 打包 + 复制静态资源（含 test/popup.css）
npm run build:prod  # 生产构建：NODE_ENV=production，开启代码压缩并关闭内联 sourcemap
npm run watch       # 监听模式（源码 + 静态文件变化都重建）
npm run typecheck   # tsc --noEmit 严格类型检查
npm run zip         # 生产构建（build:prod）+ 打包 dist/ → 项目根目录 TransBox-<ver>.zip
```

安装（开发者模式）：

1. 打开 `chrome://extensions/`，开启「开发者模式」
2. 「加载已解压的扩展程序」→ 选择 **`dist/`** 目录（不是项目根目录）
3. 扩展快捷键可在 `chrome://extensions/shortcuts` 中修改；自定义热键在弹窗「设置」里改

改完代码重新 `npm run build`（或发布前用 `npm run build:prod` / `npm run zip`），然后在扩展卡片上点「重新加载」。
热键不生效时，点设置页「热键诊断」查看按键是否到达页面。

## 目录结构

```
transbox/
├── src/
│   ├── background.ts              Service Worker：命令分发、翻译/OCR/TTS 代理、缓存、自动回退、生词/动态多语言菜单
│   ├── i18n.ts                    运行时双语字典（zh-CN / en）与 DOM / 服务名 / 预设名本地化
│   ├── types.ts                   共享类型 + 消息协议（冻结契约）+ 14 个 LLM 预设 + send() 工具
│   ├── global.d.ts                window 挂载点声明（跨内容脚本通信）
│   ├── hotkey.ts                  共享自定义热键引擎（HotkeyTracker / forceSelectActive 等）
│   ├── content/
│   │   ├── content.ts             悬浮翻译框（Shadow DOM）、选区跟随、固定/外部收起、多服务先到先显、朗读、收藏
│   │   ├── page-translate.ts      整页翻译引擎（收集/批量/替换/还原/双语/取消）
│   │   └── screenshot-ocr.ts      截图框选与 Canvas 裁剪引擎（闭合 Shadow DOM 遮罩）
│   ├── popup/
│   │   ├── popup.ts               生词本管理 + 统一服务列表 / LLM 预设 / i18n / 热键录制 / 主题设置
│   │   ├── popup.html / popup.css
│   ├── provider/
│   │   └── translate-provider.ts  翻译服务类 + 注册表（8 引擎 + 多 LLM 实例）+ llmOCR 视觉识别
│   └── test/
│       ├── hotkey-test.ts/html    热键诊断页
├── static/
│   ├── manifest.json              构建时复制到 dist/（含 default_locale 与 __MSG_*__）
│   └── _locales/                  zh_CN / en Chrome 扩展原生语言包
├── tests/core.test.mjs            Node 单元测试套件（node --test）
├── manifest.json                  根目录 Manifest（与 static/manifest.json 完全同步）
├── build.mjs                      esbuild 构建脚本（支持 NODE_ENV=production 压缩与 _locales 复制）
├── scripts/zip.mjs                打包 dist/（输出在项目根目录 TransBox-<ver>.zip）
├── PROVIDER.md                    接口契约 + 新增服务指南
└── dist/                          构建产物（Chrome 加载这里）
```

## 消息协议（background ↔ content/popup）

以 `src/types.ts` 顶部的「消息清单」为**冻结契约**。

| type | 方向 | 作用 |
| --- | --- | --- |
| `TRANSLATE_BATCH` | → bg | `{ texts, to?, from?, noCache?, noFallback? }` → `{ ok, results, provider, cached }` |
| `TRANSLATE_MULTI` | → bg | `{ texts, providers, to?, from?, noCache? }` → `{ ok, providers }`（多服务并行对照） |
| `OCR` | → bg | `{ dataUrl }` → `{ ok, text }`（调用视觉 LLM 识别图片文字） |
| `ASK_AI` | → bg | `{ text, prompt, provider?, context?, pageTitle? }` → `{ ok, answer, provider }`（一键提问 AI） |
| `transbox-stream` Port | ↔ bg | `STREAM_TRANSLATE` / `STREAM_ASK_AI` → 逐块推送 `chunk` / `done` / `error`（断开端口自动中止后台 `fetch`） |
| `START_OCR_ACTIVE` | → bg | 弹窗「截图识别」按钮触发当前活动标签页截屏框选 |
| `GET_SETTINGS` | → bg | 返回 `{ settings, provider, providers }` |
| `ADD_WORD` / `IMPORT_WORDS` | → bg | 单条收藏 / 批量导入（兼容 `text` 字段） |
| `REMOVE_WORD` / `CLEAR_WORDS` | → bg | 删除 / 清空 |
| `CLEAR_CACHE` | → bg | 清空翻译缓存，返回清掉的条数 |
| `EXPORT_BACKUP` / `RESTORE_BACKUP` | → bg | 仅弹窗：导出全部扩展数据 / 校验并恢复带版本的备份 |
| `OPEN_BOX_ACTIVE` / `OPEN_PAGE_ACTIVE` | → bg | 弹窗按钮兜底（打开翻译框 / 整页翻译） |
| `TTS_SPEAK` / `TTS_STOP` | → bg | 后台 `chrome.tts` 朗读代理 / 停止朗读 |
| `DO_OPEN_BOX` / `DO_TOGGLE_PAGE` | bg → content | 打开翻译框 / 整页翻译切换（仅顶层框架响应） |
| `DO_SCREENSHOT_CROP` | bg → content | `{ dataUrl }` 启动截图框选遮罩（仅顶层框架响应） |
| `TTS_ENDED` | bg → content | 朗读结束、中断或出错时复位面板朗读按钮（仅顶层框架响应） |

## 设计取舍（相对原「划译助手」）

- **能力全面覆盖并超越原「划译助手」**：在 0.6.0 补齐**截图 OCR 识别**（`captureVisibleTab` + 闭合 Shadow DOM Canvas 框选裁剪 + 视觉 LLM 识别并自动翻译）的同时，保留并扩展了原版没有的**整页翻译 / 双语对照**、**多服务并行对照**、**录制式自定义热键**（含和弦与仅修饰键）、**面板选区跟随**、**目标语言快速切换 / 重译**及**后台代理 TTS 朗读**
- 翻译后端 = **可切换的 provider 类注册表**（Google / Bing / MyMemory / LLM / Mock），设置页即选即用并支持失败自动回退
- 生词本可直接**导入原「划译助手」导出的收藏 JSON**（同时兼容 `word` 与 `text` 字段），并做外链协议校验与持久化串行保护
- 整页翻译并发 3 批、遵守批量上限（≤50 条 / ≤4000 字符），超长节点在标点/空白边界自动切分（`SPLIT_AT = 800`，保护 UTF-16 代理对），跳过 `code/pre/textarea` 等元素、隐藏文本与纯标点
- 所有浮窗、进度提示与截图框选遮罩均用 Shadow DOM 隔离样式，双语译文用内联样式，避免被页面 CSS 污染

## 0.9.0 变更

**新功能：一键提问 AI（支持配置 `Alt+1` / `Alt+2` 等自定义热键与提示词）**

- **默认开箱即用**：内置 `Alt+1`（解释一下：「给我解释解释这个是什么」）与 `Alt+2`（词汇讲解：「给我讲解讲解这个词汇」），选中页面任意文本后按快捷键即可弹出悬浮框调用已配置的 LLM 直接作答（自动携带网页上下文消歧义，支持 iframe 转发，且与「仅修饰键」主热键共存不误触）。
- **设置页可视化配置（`src/popup/popup.html` / `popup.css` / `popup.ts`）**：
  - 新增「一键提问 AI（热键直达）」列表：支持启用/停用、增删条目、恢复默认、展开编辑名称 / **录制任意热键**（复用主热键录制器，带冲突提醒与 macOS `Meta` 清理）/ 编辑提示词（支持可选 `{text}` 占位符）/ 指定特定 LLM 或自动选用已配置 LLM / 一键测试。
- **悬浮框快捷切换（`src/content/content.ts`）**：
  - 悬浮框内新增紧凑 AI 快捷芯片栏（`✨ 解释一下 Alt+1`、`✨ 词汇讲解 Alt+2`），可随时点选切换提问或点 `⇄ 译文` 切回普通翻译；AI 模式下支持 `Ctrl+Enter` 重问、朗读、复制与收藏进生词本。
- **后台与后端（`src/types.ts`、`src/provider/translate-provider.ts`、`src/background.ts`）**：
  - 新增 `AIQuickPrompt`、`DEFAULT_AI_PROMPTS`、`ASK_AI` 消息与 `llmAsk()`（自动按「当前主 LLM → 默认 `settings.llm` → 首个已配置自定义 LLM」解析，支持 `chat/completions`、`responses`、推理模型与本地免 Key 服务）。
- **LLM 流式输出（`src/provider/translate-provider.ts`、`src/background.ts`、`src/content/content.ts`）**：
  - 默认开启 `llmStream: true`（设置页「界面与功能」可随时开关），通过 `chrome.runtime.connect` 流式端口同时支持 OpenAI `chat/completions` 与 `responses`（`response.output_text.delta`）SSE 流式响应；兼容非 SSE 代理的 JSON 自动回落。
  - 覆盖**单服务 LLM 翻译**、**多服务并发列表中的任意 LLM 卡片**与**一键提问 AI（`Alt+1`/`Alt+2`）**；关闭面板或发起新请求时断开端口自动 `AbortController.abort()` 取消后台请求，命中翻译缓存时直接瞬显。
- **自定义热键与悬停自动关闭（`src/content/content.ts`、`src/popup/*`）**：
  - 设置页自定义热键行直接外显，并新增一键 **「单按 Alt」** 快捷按钮（与 `Alt+1` / `Alt+2` / `Alt+T` 共存不冲突）；修复按住 `Alt` 强制选中时与划词自动弹出冲突导致的松手即关闭问题，且在有新选区或 AI 模式下按主热键直接翻译而非关闭面板。
  - 新增设置项 **「鼠标离开悬浮框后自动关闭」** 及可调延迟（默认 `0.5s`，支持 `0.1 ~ 10s`），已固定（📌）、拖动中、或聚焦输入框/语言下拉菜单时自动豁免。
- 版本统一升到 0.9.0（`package.json` / `manifest.json` / `static/manifest.json` / 文档）。

## 0.8.0 变更

**新功能：全链路国际化（i18n）、主流 LLM 预设、悬浮框固定与交互打磨**

- **完整国际化（`static/_locales/{zh_CN,en}/messages.json`、`src/i18n.ts`）**：
  - `manifest.json` 启用 `default_locale: "zh_CN"` 与 `__MSG_*__` 扩展名/描述/快捷键本地化。
  - 新增设置项 `uiLang: 'auto' | 'zh-CN' | 'en'`，运行时实时切换弹窗、悬浮翻译框、整页翻译、截图 OCR 遮罩、热键诊断页、右键菜单、LLM 预设名称、热键显示文案、服务描述以及所有后台/翻译后端错误信息（英文模式下零中文残留）。
- **14 个主流 LLM 服务商预设与本地免 Key 支持（`src/types.ts`、`src/popup/popup.ts`、`src/provider/translate-provider.ts`）**：
  - 内置 OpenAI / Google Gemini / DeepSeek / Anthropic Claude / OpenRouter / xAI Grok / Groq / SiliconFlow / Qwen (DashScope) / Zhipu GLM / Kimi (Moonshot) / Doubao (Volcengine Ark) / Ollama (Local) / LM Studio (Local) 预设与推荐模型列表；本地回环端点自动免 API Key；Anthropic 端点自动附加 `anthropic-dangerous-direct-browser-access: true` 请求头。
  - 截图 OCR 的 `pickOCRLLMConfig()` 在默认 `settings.llm` 未配置时自动回退到第一个已配置的自定义 LLM。
- **交互体验与稳定性提升（`src/content/content.ts`、`src/popup/*`、`src/content/page-translate.ts`）**：
  - 悬浮框新增 **📌 固定** 按钮与**点外部空白处自动收起**；划词自动弹出不再抢占页面焦点（避免打断 `Ctrl+C`/三击/空格滚屏），仅主动打开空翻译框时聚焦输入框；原文区改为 Flex 布局避免 🔊 按钮遮挡滚动条；深色模式补全 `color-scheme: dark` 与更高对比度强调色。
  - 弹窗顶部设置高频项置顶、快捷键折入 `<details>`，底部改为常驻状态反馈条（`#toast-bar`）确保抽屉内「测试」与预设反馈始终可见；修复深色模式初始白屏闪动与生词本双滚动条；修复 macOS `Cmd + 键` 热键录制卡住与兜底注入竞态。
- 版本统一升到 0.8.0（`package.json` / `manifest.json` / `static/manifest.json` / 文档）。

## 0.7.0 变更

**新功能：统一服务列表并发显示（先到先显）、新增 4 大翻译引擎 + 多 LLM 实例、全面朗读支持**

- **统一翻译服务列表（`src/popup/popup.html` / `popup.css` / `popup.ts`）**：
  - 将原先分散的「主服务下拉 + 独立多服务总开关」合并为一个直观的**服务列表**：勾选 1 个服务为单服务模式，勾选 2 个及以上服务自动进入多服务并发模式。
  - 每个服务行支持勾选启用、**★ 设为主服务**、**↑/↓ 调整卡片顺序**、**⚙ 展开内联配置与独立「测试」按钮**；支持点击 **「+ 添加 LLM」** 从 **14 个主流 LLM 预设**（OpenAI / Gemini / DeepSeek / Claude / OpenRouter / xAI Grok / Groq / 硅基流动 / 通义千问 / 智谱 GLM / Kimi / 豆包方舟 / 本地 Ollama / LM Studio）一键添加，或在任意 LLM 配置抽屉内套用预设与选择推荐模型（本地回环地址自动免 API Key）。
  - 顺手修复设置页 `.row.check` 复选框继承 `flex: 1` 导致居中错位的排版问题。
- **新增翻译引擎（`src/provider/translate-provider.ts`）**：
  - 新增 **DeepL**（支持官方 Free/Pro 原生批量与自定义 DeepLX 地址）、**有道翻译**（智云 v3 SHA-256）、**百度翻译**（开放平台 UTF-8 MD5）、**腾讯翻译君**（TMT v3 TC3-HMAC-SHA256 原生批量与自动分批），零外部依赖。
- **真·并发先到先显（`src/content/content.ts`、`src/background.ts`）**：
  - `TRANSLATE_BATCH` 支持显式 `provider` 参数；多服务模式下悬浮框先按列表顺序渲染所有服务卡片骨架，并行发起独立请求，**谁先返回就立刻更新哪张卡片**，不再被慢速或超时服务阻塞；每张卡片均提供独立 **🔊 朗读 / ⧉ 复制 / ★ 收藏 / ↻ 重译** 按钮。
  - `TRANSLATE_MULTI` 上限提升至 16 个服务并支持全部新引擎与自定义 LLM，缓存按端点/模型/API 形态隔离。
- **全面朗读（TTS）增强**：
  - 默认开启朗读按钮（`tts: true`），新增悬浮框**原文朗读 🔊**（自动检测中/英/日/韩/俄语）、**多服务单卡独立朗读 🔊**、**生词本词条朗读 🔊**；后台 `TTS_SPEAK` 新增 `ttsSeq` 防切换竞态并透传 `id/error`，`chrome.tts` 不可用时自动降级到 `window.speechSynthesis`。
- 版本统一升到 0.7.0（`package.json` / `manifest.json` / `static/manifest.json` / 文档）。

## 0.6.0 变更

**新功能：截图 OCR 识别、悬浮框快捷控制与生产压缩构建**

- **截图 OCR 识别**（`src/content/screenshot-ocr.ts`、`src/background.ts`、`src/provider/translate-provider.ts`）：
  - 支持 `Alt+S` 扩展命令（`screenshot-ocr`）、右键菜单「译盒：截图识别文字」（`tb-screenshot-ocr`）以及弹窗顶部「截图识别」按钮（`START_OCR_ACTIVE`）。
  - 后台通过 `chrome.tabs.captureVisibleTab` 截屏并下发 `DO_SCREENSHOT_CROP`；前端弹出全屏闭合 Shadow DOM 框选遮罩（`window.__transboxOCR`），实时显示选区像素尺寸，按 HiDPI 与页面缩放比例精准裁剪为 PNG，支持右键或 `Esc` 取消（右键取消时短暂拦截 `contextmenu` 避免弹出浏览器菜单）。
  - 新增 `OCR` 消息与 `llmOCR(dataUrl, settings)`：复用设置中的视觉 LLM（`chat/completions` 的 `image_url` 与 `responses` 的 `input_image`，30s 超时），提取文字后自动填入悬浮框并触发翻译（兼容单服务与多服务对照）。
- **悬浮翻译框与交互增强**（`src/content/content.ts`、`src/background.ts`）：
  - 面板底栏新增**目标语言快速切换**下拉框（`.lang-sel`，切换即触发重译）与**「重译」**按钮（携带 `noCache: true` 跳过缓存重新请求）。
  - 划词打开面板时锚定原选区（`anchorRange`），页面或内层容器滚动时自动跟随原文（`followAnchor`），手动拖动或关闭面板后解除。
  - 后台 `TTS_SPEAK` 监听 `chrome.tts.onEvent`，在朗读结束、中断或出错时发送 `TTS_ENDED` 通知内容脚本自动复位 🔊 按钮高亮状态。
- **生产压缩构建**（`package.json`、`build.mjs`）：
  - 新增 `npm run build:prod`（`NODE_ENV=production`），生产构建自动开启 `minify` 并关闭内联 `sourcemap`。
  - `npm run zip` 改为基于生产构建打包 `dist/`，显著减小 `TransBox-0.6.0.zip` 体积。

**关键修复与稳定性加固**

- **连接测试防误报**（`src/types.ts`、`src/background.ts`、`src/popup/popup.ts`）：`TRANSLATE_BATCH` 新增 `noFallback` 参数；弹窗「测试连接」同时传 `noCache: true` 与 `noFallback: true`，主服务配置有误时不再回退到备用服务误报成功。
- **LLM 缓存隔离与兼容性**（`src/background.ts`、`src/provider/translate-provider.ts`）：
  - `providerCacheTag` 为 `llm` 拼接 `llm:${model}:${api}`，切换模型或 API 形态后不再误命中旧缓存。
  - `LLMProvider` 与 `llmOCR` 超时放宽至 **30 秒**（`LLM_TIMEOUT_MS`）；`resolveLLMUrl()` 在 `baseURL` 已含 `/chat/completions` 或 `/responses` 时自动去重；`isReasoningModel()` 识别 `o1`/`o3`/`o4` 推理模型并省略 `temperature` 参数防 HTTP 400；`extractResponsesText()` 跳过 `reasoning` 项提取输出文本。
- **免 Key 服务加固**（`src/provider/translate-provider.ts`）：
  - **Google**：`encodeURIComponent(text).length > 1000` 时自动改用 `POST` 表单提交，避免超长文本触发 HTTP 414。
  - **Bing**：`getBingToken()` 使用 `bingTokenInFlight` 合并并发鉴权请求、补齐 JWT base64url padding；`mapBingLang()` 正确映射 `zh-Hans` / `zh-Hant` 并省略 `auto` 的 `from` 参数。
  - **MyMemory**：新增本地启发式语言检测 `detectMyMemorySourceLang()`、源/目标语言相同时直接原样返回，超 450 字符按句末/空白/代理对边界分片翻译（`splitMyMemoryText()`）并保留原空白分隔。
- **其他细节修复**：整页翻译 `findSplitOffset` 避免劈开 UTF-16 代理对，双语行内译文对尾部空白补充右外边距防粘连；`HotkeyTracker` 在 macOS 松开 `Meta` 键时清理 `held` 集合避免鬼键残留；生词本外链校验只放行 `http/https`。
- 版本统一升到 0.6.0（`package.json` / `manifest.json` / `static/manifest.json` / 文档）。

## 0.5.0 变更

**新功能：多服务对照（同时显示多个译文）**

- 设置页新增「多服务对照」总开关（`multiEnabled`）与服务多选（`multiProviders`，
  服务列表来自注册表、动态渲染、排除 Mock）。默认关，完全不影响既有单服务体验。
- 新增消息 `TRANSLATE_MULTI { texts, providers, to?, from?, noCache? } →
  TranslateMultiResponse`：后台对多个服务 **Promise.all 并行**调用，返回
  `providers[]`（与请求顺序一致、每个服务含 `id/name/results|error/cached`）。
  - 每个服务独立「查缓存 → 调 provider」，**彼此不做自动回退**；某个服务失败只占一张错误卡片。
  - 与 `TRANSLATE_BATCH` **共用缓存 key**（`provider|to|from|texts`），不重复请求。
  - 入参去重、过滤非字符串 / `mock`、上限 8 个；至少一个成功即整体 `ok=true`。
- 悬浮翻译框：开启时把结果渲染成**纵向堆叠卡片**（`.mcard`），各带服务名、缓存标记、
  **独立复制按钮**；主服务卡片高亮。收藏 / 朗读 / 顶栏复制统一用主服务译文
  （主服务失败时回退到第一个成功的服务）。关闭开关即时通过 `storage.onChanged` 生效。
- 版本统一升到 0.5.0（`package.json` / `manifest.json` / `static/manifest.json` / 文档）。

## 0.4.0 变更

**新功能：录制式自定义热键**

- 弹窗「设置 → 自定义热键」由固定的 `Ctrl/Alt/Shift 复选框 + 单键输入框` 改为**录制器**：
  点「录制热键」→ 按下任意组合 → 松开即存盘，界面实时显示当前组合（如 `Ctrl + K + J`）。
- `HotkeyConfig` 扩展：`meta`（Win/Cmd）与 `codes: string[]`（录制的 `e.code` 集合），
  **任意键**（空格 / 方向键 / 标点 / F 键 / 小键盘 / 多键和弦）都能录；`codes` 为空 = 仅修饰键。
  旧存储（无 `codes`）由 `hotkeyCodes()` 统一转换，向后兼容。
- 新增共享模块 `src/hotkey.ts`：纯函数（`hotkeyCodes/hotkeyLabel/modsFrom*` 在 `types.ts`）
  + `HotkeyTracker`（武装 → 松开触发）+ `forceSelectActive` + `matchHotkeyKeyDown`。
  **内容脚本与热键诊断页共用同一套匹配逻辑**，不再各写一份、避免行为不一致。
- 录制器 8 秒无按键自动取消、`Esc` 取消、录制期间拦截默认键盘行为、峰值键集合定稿，
  支持和弦（按住不放继续加键）；无修饰键纯键热键在输入框内自动跳过。
- `getSettings()` 深合并保留 `meta` / `codes`，录制的 Win/Cmd 组合不会被静默丢弃。
- 版本统一升到 0.4.0（`package.json` / `manifest.json` / `static/manifest.json` / 文档）。

## 0.3.0 变更

**Bug 修复**

- 整页翻译不再把「原文 + 译文」拼接显示：默认只显示译文，双语模式才同时显示两者
- 整页翻译失败批次不再留下「半翻译」状态；全部失败会干净还原并提示
- 单节点超 4000 字符会被切分，不再被后台整批拒绝
- 拖动面板不再「粘手」（pointer capture + 缓存尺寸）
- 同一次按键不会再「开了又关」（顶层 250ms 去重 + iframe 转发 id 去重）
- 翻译请求重入保护（旧响应不会覆盖新结果）、按钮加载态
- 收藏时原文/译文错配会被阻止；上下文改为打开面板时缓存
- 设置持久化串行化 + 防抖，快速切控件不再互相覆盖
- 热键主键支持 F1~F12（`maxlength` 不再截断），热键诊断页同步支持
- Bing `from=auto` 不再报错；token 跨实例缓存、401 自动刷新
- 所有 fetch 加 15s 超时
- `addWord` 入参不再覆盖内部 `id/time`
- `getSettings()` 深合并嵌套对象、补齐所有新字段默认值
- 热键诊断页 CSS 404（构建时复制 `popup.css` 到 `dist/test/`）
- `npm run zip` 不再把上一次的 zip 打进新包、不再残留旧产物到 `dist/`
- 复制 / 导出 / 清空等交互的边界情况（clipboard 降级、`<a>` 入文档、二次确认）

**新功能**

- MyMemory 免 Key 服务、翻译结果缓存（LRU + TTL）、自动回退
- 整页双语对照（运行时切换，不重新请求）、翻译进度可取消、耗时统计
- 朗读译文（TTS）、主题（跟随/浅色/深色）、面板可访问性
- 生词导入 / 复制 / 打开来源、渲染上限、搜索计数
- 右键菜单、弹窗「整页翻译」兜底按钮、清理缓存
- LLM 温度可调、服务切换即时反馈、两套快捷键 UI 区分
