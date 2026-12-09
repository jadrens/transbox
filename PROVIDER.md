# 翻译后端接入文档（PROVIDER.md）

TransBox 的所有翻译能力（选区翻译框、整页翻译、右键菜单翻译、截图 OCR 译前识别）都走统一的异步后端模块。
翻译后端用 **类 + 注册表** 实现，每个服务是一个继承 `TranslateProvider` 的子类，
在注册表中登记后即可在扩展弹窗的「翻译服务」下拉框里选择；视觉 OCR 则由同一模块导出的 `llmOCR` 复用 LLM 配置完成。

> 源码：`src/provider/translate-provider.ts`（构建后打包进 `dist/background.js`）
> 消息协议与设置结构以 `src/types.ts` 顶部的「冻结契约」为准。

## 1. 架构一览

```
TranslateProvider（抽象基类）
├── GoogleProvider     google     Google 免费接口（translate_a/single），无需 Key
├── BingProvider       bing       Bing Web 端免费接口（ttranslatev3），会话缓存 + 自动刷新，无需 Key
├── MyMemoryProvider   mymemory   MyMemory 免费接口，逐条并发，无需 Key
├── DeepLProvider      deepl      DeepL 官方 API（Free/Pro 原生批量）或自定义 DeepLX 地址
├── YoudaoProvider     youdao     有道翻译（智云 API v3，SHA-256 签名）
├── BaiduProvider      baidu      百度翻译（开放平台 API，UTF-8 MD5 签名）
├── TencentProvider    tencent    腾讯翻译君（TMT API v3，TC3-HMAC-SHA256 原生批量）
├── LLMProvider        llm / llm:* OpenAI 兼容接口（chat/completions 与 responses 二选一；支持多自定义 LLM 实例）
└── MockProvider       mock       占位实现，不联网，调试用

视觉 OCR、一键提问与流式输出入口（同一模块导出）
├── llmOCR(dataUrl, settings)                      优先 settings.llm，未配置时回退首个已配置自定义 LLM
├── llmAsk(req, settings) / llmAskStream(...)      一键提问 AI（支持流式 SSE & 指定 provider / 自动选用已配置 LLM）
└── llmTranslateStream(text, opts, settings, ...)  单条 LLM 流式翻译（支持 chat/completions & responses SSE + JSON 回落）
```

设置结构（存于 `chrome.storage.local.settings`）：

```ts
{
  to: 'zh-CN',            // 目标语言
  provider: 'google',     // 当前主服务 id
  autoFallback: true,     // 主服务失败时自动改用备用服务（background 处理）
  fallbackProvider: 'bing',
  uiLang: 'auto',         // 界面与错误提示语言：'auto' | 'zh-CN' | 'en'
  llm: {                  // 默认 LLM 配置块（兼作截图 OCR 首选配置）
    baseURL: 'https://api.openai.com/v1',
    apiKey: 'sk-…',
    model: 'gpt-4o-mini',
    api: 'chat-completions',  // 或 'responses'
    temperature: 0.2,
  },
  customLLMs: [],         // 多自定义 LLM 实例（id 为 'llm:<slug>'，同样可用于 OCR 回退）
  deepl: { apiKey: '', baseURL: '' },
  youdao: { appKey: '', appSecret: '' },
  baidu: { appId: '', secretKey: '' },
  tencent: { secretId: '', secretKey: '', region: 'ap-beijing' },
}
```

> `getSettings()` 负责补默认值并深合并 `autoPopup`、`hotkey`、`tts`、`bilingual`、`theme`、`uiLang`、`multiEnabled`、`multiProviders`、`providerOrder` 及各服务配置块。
> 0.8.0 起所有面向用户的错误文案与服务展示名均按 `settings.uiLang` 自动本地化（简体中文 / English）。

## 2. 核心接口：`translateBatch`

```ts
translateBatch(texts, opts, settings) // → Promise<string[]>
```

| 项 | 说明 |
| --- | --- |
| `texts` | `string[]`，待翻译文本，顺序有意义 |
| `opts.from` | 源语言，默认 `'auto'`；`'auto'` 表示自动检测 |
| `opts.to` | 目标语言 BCP-47 码 |
| `settings` | 全局设置；`settings.provider` 选服务，`settings.<id>` 为其配置 |
| 成功返回 | `Promise<string[]>`，**与 texts 等长、一一对应** |
| 失败 | `reject(Error)`，`error.message` 原样展示给用户（通过 `src/i18n.ts` 的 `t(key, vars, uiLang)` 按 `settings.uiLang` 输出本地化文案） |

调用方保证：每条非空、已 `trim()`；单次 ≤ **50 条** / ≤ **4000 字符**
（上限在 `src/background.ts` 的 `MAX_BATCH_ITEMS` / `MAX_BATCH_CHARS`，可调）。

各内置服务的批量策略、兼容处理与超时：

| 服务 | 批量方式与关键实现 | 超时 |
| --- | --- | --- |
| Google | 逐条请求，并发 5（`ITEM_CONCURRENCY`）；`encodeURIComponent(text).length > 1000` 时自动改用 `POST` 表单提交，避免 HTTP 414 | 15s / 条 (`REQUEST_TIMEOUT_MS`) |
| Bing | 逐条并发 4（`BING_CONCURRENCY`），调用 Bing Web 端 `ttranslatev3`；`getBingSession()` 从 `https://www.bing.com/translator` 提取 `IG` / `IID` / `params_AbusePreventionHelper` 会话令牌并跨实例缓存、并发合并，遇 `401/403/205` 自动刷新重试一次 | 15s / 条 (`REQUEST_TIMEOUT_MS`) |
| MyMemory | 逐条请求，并发 3（`MYMEMORY_CONCURRENCY`）；`detectMyMemorySourceLang()` 本地启发式检测源语言、同语种直接返回、超 **450 字符**（`MYMEMORY_MAX_CHUNK`）由 `splitMyMemoryText()` 分片翻译；自动识别 `quotaFinished` | 15s / 条 (`REQUEST_TIMEOUT_MS`) |
| DeepL | 官方 API（`:fx` 自动走 `api-free.deepl.com`，否则 `api.deepl.com`）原生数组批量；自定义 DeepLX 地址逐条并发 5 | 15s (`REQUEST_TIMEOUT_MS`) |
| 有道智云 | 逐条并发 3，`signType=v3`（WebCrypto SHA-256 签名） | 15s / 条 (`REQUEST_TIMEOUT_MS`) |
| 百度开放平台 | 逐条并发 2，纯 TS UTF-8 MD5 签名，多行结果自动按 `\n` 拼接 | 15s / 条 (`REQUEST_TIMEOUT_MS`) |
| 腾讯翻译君 | 原生批量（`TextTranslateBatch` TC3-HMAC-SHA256 签名），超 1800 字符自动分批 | 15s / 批 (`REQUEST_TIMEOUT_MS`) |
| LLM / `llm:*` | 逐条请求，并发 5；`resolveLLMUrl()` 防路径重复拼接；本地回环地址（Ollama/LM Studio）免 API Key；Anthropic 端点自动附加 `anthropic-dangerous-direct-browser-access: true`；`isReasoningModel()` 对 `o1`/`o3`/`o4` 省略 `temperature` | **30s / 条** (`LLM_TIMEOUT_MS`) |
| Mock | 不联网，延迟 250ms 模拟 | — |

所有 `fetch` 统一走 `fetchWithTimeout(input, init, timeoutMs, uiLang)`（`AbortController`，默认 `15_000`ms，LLM 与 `llmOCR` 传入 `LLM_TIMEOUT_MS = 30_000`ms），某条挂起不会拖垮整批。
`mapConcurrent()` 保证结果与输入**等长且保序**。

### 内置服务实现细节（0.6.0 ~ 0.8.0）

- **Google 长文本 `POST` 回退**：`GoogleProvider.translateOne()` 在 URL 编码长度 `> 1000` 时改为 `POST https://translate.googleapis.com/translate_a/single?...`（`Content-Type: application/x-www-form-urlencoded;charset=UTF-8`，请求体 `URLSearchParams({ q: text })`），防止长段落触发 `414 URI Too Long`。
- **Bing Web 会话（`ttranslatev3`）与语言映射**：
  - 由于 Microsoft 已下线旧版 `edge.microsoft.com/translate/auth`（返回 HTTP 404），`BingProvider` 改为从 `https://www.bing.com/translator`（自动跟随区域域名跳转如 `cn.bing.com`）提取 `IG`、`data-iid` 与 `params_AbusePreventionHelper = [key, token, ttlMs]`，通过 `bingSessionInFlight` 合并并发获取并缓存至过期前 60 秒；请求 `POST {origin}/ttranslatev3` 遇 `401/403` 或 `{ statusCode: 205 }` 时自动清会话并重试一次。
  - `mapBingLang(lang)` 将 `zh` / `zh-CN` 映射为 `zh-Hans`、`zh-TW` 映射为 `zh-Hant`、空串或 `auto` 映射为 `'auto-detect'`。
- **MyMemory 本地语言检测与 450 字符分片**：
  - 当 `from` 为空或 `'auto'` 时，不传服务端易报错的 `autodetect`，而是由 `detectMyMemorySourceLang(text)` 按字符集启发式识别（假名 → `ja`、谚文 → `ko`、汉字 → `zh-CN`、西里尔字母 → `ru`、默认 `en`）；经 `normalizeLang()` 规范化后若 `src` 与 `dst` 相同则直接原样返回，避免 MyMemory 报 `"PLEASE SELECT TWO DISTINCT LANGUAGES"`。
  - 文本超过 `MYMEMORY_MAX_CHUNK`（`450`）时，由 `splitMyMemoryText()` 按句末换行/标点 → 空白字符 → 硬切分（且保护 UTF-16 代理对不被劈开）拆片逐段翻译，并保留原始空白分隔符 `sep`。
- **LLM 多实例、本地免 Key、Anthropic 头与推理模型兼容**：
  - `resolveLLMUrl(baseURL, api)` 先去除末尾斜杠，若 `baseURL` 已以 `/chat/completions` 或 `/responses` 结尾则直接复用，不再重复拼接端点路径。
  - `isLocalLLMUrl(baseURL)` 识别 `localhost` / `127.0.0.1` / `::1` / `0.0.0.0`，允许省略 API Key（不发送 `Authorization` 头），适配 Ollama / LM Studio。
  - 当请求 URL 指向 `https://api.anthropic.com/` 时自动附带 `anthropic-dangerous-direct-browser-access: true` 请求头。
  - `isReasoningModel(model)` 匹配 `/^o[134](-|$)/i`（如 `o1`、`o3-mini`、`o4-mini` 等），命中时 `callLLM()` 不传 `body.temperature`，避免 OpenAI 推理模型返回 HTTP 400。
  - `extractCompletionsText()` 同时兼容字符串与内容段数组格式；`extractResponsesText()` 支持 `output_text`，并在遍历 `output` 时跳过 `reasoning` 等非 `message` 项提取输出文本。

### 与 background 的协作（0.3.0 ~ 0.6.0）

```
content / popup
  └─ chrome.runtime.sendMessage({ type: 'TRANSLATE_BATCH', texts, to, from?, noCache?, noFallback? })
       └─ background.ts
            ├─ cleanTexts()：过滤 / trim / 校验批量上限（≤50 条 / ≤4000 字符）
            ├─ 查缓存（providerCacheTag(id, s)|to|from|texts，TTL 7 天，LRU 500 条）→ 命中直接返回
            ├─ createProvider(settings).translateBatch(...)
            └─ 失败且 !noFallback && autoFallback!==false && !mock → 用 fallbackProvider 再试一次
                 （结果带 provider.fallback=true，面板会提示「已自动回退」）
```

- **`noFallback` 选项**：`TRANSLATE_BATCH` 支持传入 `noFallback: true` 显式禁止回退到 `fallbackProvider`（例如弹窗「测试连接」同时携带 `noCache: true` 与 `noFallback: true`，确保主服务配置错误时直接报错而不被备用服务掩盖）。
- **LLM 缓存 key 隔离**：`background.ts` 的 `providerCacheTag(id, s)` 在 `id === 'llm'` 时生成 `llm:${s.llm?.model || ''}:${s.llm?.api || 'chat-completions'}`，切换 LLM 模型或 API 形态后自动隔离缓存，不会命中旧配置的结果；其它服务直接使用服务 `id`。

> `provider` 文件只负责「真正翻译（与视觉 OCR）」；缓存、回退、批量校验、消息分发都在 background。
> 放在 background（Service Worker）统一代理的原因：内容脚本跨域请求受页面 CSP 限制；
> 集中一处也便于加缓存 / 限流。

**多服务对照（0.5.0）**：`TRANSLATE_MULTI { texts, providers, to, from, noCache }`
会对 `providers` 里每个 id 用 `Promise.all` 并行跑一次「查缓存 →
`createProvider({ ...settings, provider: id }).translateBatch(...)`」，彼此独立、不回退。
`describeProviderById(id, settings)` 让非主服务也能拿到正确的展示名
（LLM 会带模型与 API 形态）。缓存 key 与 `TRANSLATE_BATCH` 完全相同（同样走 `providerCacheTag()`），两个入口共享缓存。

## 3. 视觉 OCR 接口：`llmOCR`（0.6.0）

```ts
llmOCR(dataUrl, settings) // → Promise<string>
```

截图框选（`screenshot-ocr.ts`）裁剪出 PNG DataURL 后，内容脚本发送 `OCR { dataUrl }` 给 `background.ts`，由后台调用 `llmOCR(dataUrl, settings)` 识别文字，再由面板自动触发 `TRANSLATE_BATCH` / `TRANSLATE_MULTI` 翻译：

- **配置校验与自定义 LLM 回退**：`pickOCRLLMConfig(settings)` 优先读取默认 `settings.llm`，若未配置则自动回退到 `settings.customLLMs` 中第一个已配置的实例（含免 Key 本地端点），再经 `validateLLMConfig(..., 0, uiLang)` 校验；未传温度时默认 `0`（推理模型同样自动省略 `temperature`）。
- **双 API 形态多模态请求体**：
  - `api: 'chat-completions'`：`[{ type: 'image_url', image_url: { url: dataUrl } }, { type: 'text', text: '提取这张图片中的所有文字。' }]`
  - `api: 'responses'`：`[{ type: 'input_image', image_url: dataUrl }, { type: 'input_text', text: '提取这张图片中的所有文字。' }]`
- **系统提示与超时**：使用 `OCR_SYSTEM_PROMPT` 约束模型按原始阅读顺序逐字输出纯文本；底层走 `callLLM()`，享有 **30 秒超时**（`LLM_TIMEOUT_MS`）、`resolveLLMUrl()` 地址去重与 `o1`/`o3`/`o4` 兼容处理。
- **返回值**：`trim()` 后的提取文本；若内容为空或字面量 `'""'` / `"''"` 则返回 `''`（前端提示「未在图片中识别到文字」）。

## 4. 新增一个翻译服务（三步）

继承基类 → 实现一个方法 → 注册：

```ts
// src/provider/translate-provider.ts
class DeepLProvider extends TranslateProvider {
  static override id = 'deepl';                    // settings.provider 的取值
  static override label = 'DeepL API';             // 设置页展示名
  static override needsConfig = true;              // true → 设置页展开配置块

  async translateBatch(texts: string[], { from = 'auto', to = 'zh-CN' }: TranslateOpts) {
    // 用 fetchWithTimeout 而非裸 fetch，保持统一的超时控制（默认 15s，可传第 3 参数自定义）
    const res = await fetchWithTimeout('https://api-free.deepl.com/v2/translate', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `DeepL-Auth-Key ${this.config.apiKey}`,
      },
      body: JSON.stringify({ text: texts, target_lang: to }), // 原生批量
    });
    if (!res.ok) await throwHttpError(res, 'DeepL');
    const data = await res.json();
    return data.translations.map((t: any) => t.text);       // 等长、保序
  }
}

// 注册表里加一行
const PROVIDERS = {
  // …
  [DeepLProvider.id]: DeepLProvider,
};
```

设置页下拉框、「备用服务」下拉与「多服务对照」复选框都由 `listProviders()` 驱动，自动出现新服务；
`needsConfig: true` 时需要在 `popup.html` 加一个配置块、并在 `popup.ts` 的
`doSave()` 里把 `settings.<id>` 一并持久化。

**实现要点**

- `from === 'auto'` / 空 = 自动检测：Bing 经 `mapBingLang()` 映射为空后**省略** `from` 参数，MyMemory 用 `detectMyMemorySourceLang()` 做本地启发式检测（避免传 `autodetect`），Google / LLM 用 `auto`（LLM 在 `from` 为 `auto` 时不限源语言）。
- 返回数组必须与 `texts` 等长，条数不符会触发整批失败 / 重试。
- 面向用户的错误信息统一通过 `t(key, vars, this.uiLang)` 走 `src/i18n.ts` 双语字典，避免硬编码单语文本。
- 复用 `fetchWithTimeout` / `throwHttpError` / `mapConcurrent` / `normalizeLang` 这些现成工具。

## 5. 生词收藏与缓存

- 收藏与翻译接口无关：content 直接发 `ADD_WORD` / `IMPORT_WORDS` 给 background，
  存入 `chrome.storage.local`（上限 `MAX_WORDS = 5000` 条，超出丢弃最旧）。任何 provider 下都可用。
- 翻译缓存 key = `providerCacheTag(id, s) | to | from | texts.join('\u0001')`，其中 `llm` 会带模型与 API 形态（`llm:<model>:<api>`）。TTL `CACHE_TTL` 为 7 天、上限 `CACHE_MAX` 为 500 条，按写入时间淘汰最旧；`TRANSLATE_BATCH` / `TRANSLATE_MULTI` 带 `noCache: true` 可绕过读取但仍写入。
- 弹窗「清理缓存」发 `CLEAR_CACHE`，返回清掉的条数。
