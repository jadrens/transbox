// ============================================================
// TransBox 译盒 - 共享类型与消息工具
//
// 本文件是「冻结契约」：background / content / popup / provider 四方
// 都按这里的类型与消息协议编码。任何改动必须由主 agent 统一进行。
// ============================================================

/** LLM（OpenAI 兼容）服务配置 */
export interface LLMConfig {
  baseURL: string;
  apiKey: string;
  model: string;
  /** OpenAI API 形态：chat/completions 或 responses */
  api: 'chat-completions' | 'responses';
  temperature: number;
}

/** 用户新增的自定义 LLM 服务实例（支持配置多个 LLM 并发对照） */
export interface CustomLLMProfile extends LLMConfig {
  /** 唯一 id，格式 `llm:<slug>` */
  id: string;
  /** 展示名，如 "DeepSeek" / "GPT-4o" / "本地 Ollama" */
  name: string;
}

/** 常见 OpenAI 兼容 LLM 服务商预设 */
export interface LLMPreset {
  id: string;
  /** 中文展示名 */
  name: string;
  /** 英文展示名（缺省与 name 相同） */
  nameEn?: string;
  baseURL: string;
  api: 'chat-completions' | 'responses';
  model: string;
  /** 常用模型候选（用于弹窗 datalist 提示） */
  models: string[];
  /** 本地服务（如 Ollama / LM Studio）无需 API Key */
  noKey?: boolean;
}

export const LLM_PRESETS: readonly LLMPreset[] = [
  {
    id: 'openai',
    name: 'OpenAI',
    baseURL: 'https://api.openai.com/v1',
    api: 'chat-completions',
    model: 'gpt-4o-mini',
    models: ['gpt-4o-mini', 'gpt-4.1-mini', 'gpt-4.1-nano', 'gpt-4o', 'o4-mini'],
  },
  {
    id: 'gemini',
    name: 'Gemini',
    baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
    api: 'chat-completions',
    model: 'gemini-2.5-flash',
    models: ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.5-pro'],
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    baseURL: 'https://api.deepseek.com/v1',
    api: 'chat-completions',
    model: 'deepseek-chat',
    models: ['deepseek-chat', 'deepseek-flash', 'deepseek-reasoner'],
  },
  {
    id: 'anthropic',
    name: 'Claude',
    baseURL: 'https://api.anthropic.com/v1',
    api: 'chat-completions',
    model: 'claude-3-5-haiku-latest',
    models: ['claude-3-5-haiku-latest', 'claude-sonnet-4-20250514', 'claude-3-7-sonnet-latest'],
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    baseURL: 'https://openrouter.ai/api/v1',
    api: 'chat-completions',
    model: 'openai/gpt-4o-mini',
    models: [
      'openai/gpt-4o-mini',
      'google/gemini-2.5-flash',
      'anthropic/claude-sonnet-4',
      'deepseek/deepseek-chat-v3-0324',
    ],
  },
  {
    id: 'xai',
    name: 'xAI (Grok)',
    baseURL: 'https://api.x.ai/v1',
    api: 'chat-completions',
    model: 'grok-3-mini',
    models: ['grok-3-mini', 'grok-3'],
  },
  {
    id: 'groq',
    name: 'Groq',
    baseURL: 'https://api.groq.com/openai/v1',
    api: 'chat-completions',
    model: 'llama-3.3-70b-versatile',
    models: ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant', 'qwen/qwen3-32b'],
  },
  {
    id: 'siliconflow',
    name: '硅基流动',
    nameEn: 'SiliconFlow',
    baseURL: 'https://api.siliconflow.cn/v1',
    api: 'chat-completions',
    model: 'Qwen/Qwen2.5-7B-Instruct',
    models: ['Qwen/Qwen2.5-7B-Instruct', 'deepseek-ai/DeepSeek-V3', 'THUDM/GLM-4-9B-Chat'],
  },
  {
    id: 'dashscope',
    name: '通义千问',
    nameEn: 'Qwen (DashScope)',
    baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    api: 'chat-completions',
    model: 'qwen-plus',
    models: ['qwen-turbo', 'qwen-plus', 'qwen-max', 'qwen-vl-plus'],
  },
  {
    id: 'zhipu',
    name: '智谱 GLM',
    nameEn: 'Zhipu GLM',
    baseURL: 'https://open.bigmodel.cn/api/paas/v4',
    api: 'chat-completions',
    model: 'glm-4-flash',
    models: ['glm-4-flash', 'glm-4-air', 'glm-4-plus', 'glm-4v-flash'],
  },
  {
    id: 'moonshot',
    name: 'Kimi (月之暗面)',
    nameEn: 'Kimi (Moonshot)',
    baseURL: 'https://api.moonshot.cn/v1',
    api: 'chat-completions',
    model: 'moonshot-v1-8k',
    models: ['moonshot-v1-8k', 'kimi-k2-0711-preview'],
  },
  {
    id: 'volcengine',
    name: '豆包 (火山方舟)',
    nameEn: 'Doubao (Volcengine)',
    baseURL: 'https://ark.cn-beijing.volces.com/api/v3',
    api: 'chat-completions',
    model: 'doubao-1-5-pro-32k-250115',
    models: ['doubao-1-5-pro-32k-250115', 'doubao-1-5-lite-32k-250115'],
  },
  {
    id: 'ollama',
    name: 'Ollama 本地',
    nameEn: 'Ollama (Local)',
    baseURL: 'http://127.0.0.1:11434/v1',
    api: 'chat-completions',
    model: 'qwen2.5:7b',
    models: ['qwen2.5:7b', 'llama3.2', 'gemma3:4b', 'deepseek-r1:8b'],
    noKey: true,
  },
  {
    id: 'lmstudio',
    name: 'LM Studio 本地',
    nameEn: 'LM Studio (Local)',
    baseURL: 'http://127.0.0.1:1234/v1',
    api: 'chat-completions',
    model: 'local-model',
    models: ['local-model'],
    noKey: true,
  },
];

/** 判断 LLM 接口地址是否为本地回环地址（Ollama / LM Studio 等本地服务免 API Key） */
export function isLocalLLMUrl(baseURL: string): boolean {
  try {
    const host = new URL(baseURL.trim()).hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]' || host === '0.0.0.0';
  } catch {
    return false;
  }
}

/** DeepL（官方 API / 自建 DeepLX）配置 */
export interface DeepLConfig {
  /** 官方 API Key（含 :fx 后缀自动走 api-free.deepl.com）；使用 DeepLX 可留空或填 token */
  apiKey: string;
  /** 可选自定义接口地址（例如 DeepLX: http://127.0.0.1:1188/translate） */
  baseURL: string;
}

/** 有道翻译（智云 API）配置 */
export interface YoudaoConfig {
  appKey: string;
  appSecret: string;
}

/** 百度翻译（开放平台 API）配置 */
export interface BaiduConfig {
  appId: string;
  secretKey: string;
}

/** 腾讯翻译君（TMT API v3）配置 */
export interface TencentConfig {
  secretId: string;
  secretKey: string;
  /** 腾讯云地域，默认 ap-beijing */
  region: string;
}

/**
 * 自定义快捷键（内容脚本接管，松开按键触发）。
 *
 * 由弹窗「录制」产生，**不限制按键种类**：任意 e.code 都能录，包括
 * Ctrl/Alt/Shift/Win(Cmd) 修饰键、空格、方向键、标点、F 键、小键盘，
 * 甚至多个普通键同时按下（如 Ctrl+K+J）。
 *
 * 两种表示方式，向后兼容旧存储：
 *  - 旧格式：ctrl/alt/shift + key（单个字母/数字或 F1~F12），无 codes 字段。
 *  - 新格式：ctrl/alt/shift/meta + codes[]（录制的非修饰键 e.code 集合）。
 *    codes 存在且非空时优先用它匹配、忽略 key；
 *    codes 为空 = 「仅修饰键」模式（单独按住、松开即触发）。
 */
export interface HotkeyConfig {
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  /** Win / Cmd（旧格式无此字段，缺省 false） */
  meta?: boolean;
  /** 旧格式主键；新格式留空（用 codes） */
  key: string;
  /** 录制得到的一组非修饰键 e.code；任意键、可多个 */
  codes?: string[];
}

/** 四个修饰键的布尔状态 */
export interface HotkeyMods {
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  meta: boolean;
}

/** 一键提问 AI 预设项（支持自定义热键、提示词与指定 LLM） */
export interface AIQuickPrompt {
  /** 唯一 id，例如 'explain' | 'vocab' | 'ask:<slug>' */
  id: string;
  /** 短标签，显示在设置列表与悬浮框快捷按钮，如 "解释一下" / "词汇讲解" */
  name: string;
  /** 提问指令；支持可选 `{text}` 占位符，不含 `{text}` 时自动将选中文本附在下方 */
  prompt: string;
  /** 触发热键（复用 HotkeyConfig，支持任意组合键录制，如 Alt+1 / Alt+2） */
  hotkey: HotkeyConfig;
  /** 是否启用（默认 true） */
  enabled?: boolean;
  /** 指定使用的 LLM id（空字符串表示自动选用已配置的 LLM） */
  provider?: string;
}

/** 默认一键提问 AI 预设：Alt+1 解释概念，Alt+2 讲解词汇 */
export const DEFAULT_AI_PROMPTS: readonly AIQuickPrompt[] = [
  {
    id: 'explain',
    name: '解释一下',
    prompt: '给我解释解释这个是什么',
    hotkey: { ctrl: false, alt: true, shift: false, meta: false, key: '', codes: ['Digit1'] },
    enabled: true,
    provider: '',
  },
  {
    id: 'vocab',
    name: '词汇讲解',
    prompt: '给我讲解讲解这个词汇',
    hotkey: { ctrl: false, alt: true, shift: false, meta: false, key: '', codes: ['Digit2'] },
    enabled: true,
    provider: '',
  },
];

// ---------------- 热键工具（types.ts 被所有入口 import，纯函数放这里复用）----------------

/** 修饰键的 e.code（左右各一） */
export const MODIFIER_CODES: ReadonlySet<string> = new Set([
  'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight',
  'ShiftLeft', 'ShiftRight', 'MetaLeft', 'MetaRight',
]);

export function isModifierCode(code: string): boolean {
  return MODIFIER_CODES.has(code);
}

/** 有效配置：有主键 / codes，或至少一个修饰键 */
export function isHotkeyValid(hk: HotkeyConfig | null | undefined): boolean {
  if (!hk) return false;
  return (
    !!(hk.key && hk.key.trim()) ||
    !!(hk.codes && hk.codes.length) ||
    !!(hk.ctrl || hk.alt || hk.shift || hk.meta)
  );
}

/** 统一新旧格式：返回需要同时按下的非修饰键 e.code 集合 */
export function hotkeyCodes(hk: HotkeyConfig): string[] {
  if (hk.codes && hk.codes.length) return hk.codes.slice();
  const k = (hk.key || '').trim();
  if (!k) return [];
  if (/^F([1-9]|1[0-2])$/i.test(k)) return [k.toUpperCase()];
  if (/^[A-Z]$/i.test(k)) return ['Key' + k.toUpperCase()];
  if (/^[0-9]$/.test(k)) return ['Digit' + k];
  return [k]; // 已经是 e.code（Space / Backquote / ArrowUp …）
}

/** 是否「仅修饰键」模式（无主键、无 codes，但有修饰键） */
export function isModifierOnlyHotkey(hk: HotkeyConfig | null | undefined): boolean {
  return isHotkeyValid(hk) && hotkeyCodes(hk as HotkeyConfig).length === 0;
}

export function hotkeyMods(hk: HotkeyConfig): HotkeyMods {
  return { ctrl: !!hk.ctrl, alt: !!hk.alt, shift: !!hk.shift, meta: !!hk.meta };
}

/** keydown：修饰键自身的 keydown 在部分平台不带自身标志，用 e.code 补全 */
export function modsFromKeyDown(e: KeyboardEvent): HotkeyMods {
  return {
    ctrl: !!(e.ctrlKey || e.code === 'ControlLeft' || e.code === 'ControlRight'),
    alt: !!(e.altKey || e.code === 'AltLeft' || e.code === 'AltRight'),
    shift: !!(e.shiftKey || e.code === 'ShiftLeft' || e.code === 'ShiftRight'),
    meta: !!(e.metaKey || e.code === 'MetaLeft' || e.code === 'MetaRight'),
  };
}

/** keyup：已释放的修饰键标志为 false，直接用事件状态即可 */
export function modsFromKeyUp(e: KeyboardEvent): HotkeyMods {
  return { ctrl: !!e.ctrlKey, alt: !!e.altKey, shift: !!e.shiftKey, meta: !!e.metaKey };
}

export function modsEqual(a: HotkeyMods, b: HotkeyMods): boolean {
  return a.ctrl === b.ctrl && a.alt === b.alt && a.shift === b.shift && a.meta === b.meta;
}

/** 把 e.code 转成人能读的短标签（支持 zh-CN / en） */
export function codeLabel(code: string, lang: 'zh-CN' | 'en' = 'zh-CN'): string {
  const en = lang === 'en';
  const named: Record<string, string> = {
    Space: en ? 'Space' : '空格',
    Enter: en ? 'Enter' : '回车',
    Tab: 'Tab',
    Backspace: en ? 'Backspace' : '退格',
    Delete: 'Delete',
    ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→',
    Backquote: '`', Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']',
    Backslash: '\\', Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/',
    Escape: 'Esc', CapsLock: 'CapsLock',
    ContextMenu: en ? 'Menu' : '菜单键',
  };
  if (named[code]) return named[code];
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^Numpad[0-9]$/.test(code)) return (en ? 'Numpad ' : '小键盘 ') + code.slice(6);
  if (/^F([1-9]|1[0-2])$/.test(code)) return code;
  return code;
}

/** 人类可读标签，如 "Ctrl + K"、"Win/Cmd + 空格"、"Alt（按住后松开）" */
export function hotkeyLabel(
  hk: HotkeyConfig | null | undefined,
  lang: 'zh-CN' | 'en' = 'zh-CN'
): string {
  const en = lang === 'en';
  if (!isHotkeyValid(hk)) return en ? 'Not set' : '未设置';
  const m = hotkeyMods(hk as HotkeyConfig);
  const parts: string[] = [];
  if (m.ctrl) parts.push('Ctrl');
  if (m.alt) parts.push('Alt');
  if (m.shift) parts.push('Shift');
  if (m.meta) parts.push('Win/Cmd');
  const codes = hotkeyCodes(hk as HotkeyConfig);
  parts.push(...codes.map((c) => codeLabel(c, lang)));
  if (codes.length === 0) return parts.join(' + ') + (en ? ' (Hold & release)' : '（按住后松开）');
  return parts.join(' + ');
}

/** 根据文本字符集轻量检测朗读语言（用于原文与生词本 TTS） */
export function detectSpeakLang(text: string): string {
  if (/[\u3040-\u30ff]/.test(text)) return 'ja-JP';
  if (/[\uac00-\ud7af\u1100-\u11ff]/.test(text)) return 'ko-KR';
  if (/[\u4e00-\u9fff]/.test(text)) return 'zh-CN';
  if (/[\u0400-\u04ff]/.test(text)) return 'ru-RU';
  return 'en-US';
}

/** 判断文本主要语言是否为中文（排除含假名/谚文的日韩文本，且汉字数不少于拉丁词数） */
export function isChineseText(text: string): boolean {
  if (!text) return false;
  if (/[\u3040-\u30ff\uac00-\ud7af\u1100-\u11ff]/.test(text)) return false;
  const hanMatches = text.match(/[\u3400-\u4dbf\u4e00-\u9fff]/g);
  if (!hanMatches || hanMatches.length === 0) return false;
  const latinWords = text.match(/[A-Za-z]+/g);
  return hanMatches.length >= (latinWords ? latinWords.length : 0);
}

/** 解析实际目标语言：当目标语言为中文（zh / zh-CN / zh-TW）而原文为中文时，自动切换为英文（en） */
export function resolveTargetLang(text: string, targetLang: string): string {
  const clean = (targetLang || 'zh-CN').trim() || 'zh-CN';
  const lower = clean.toLowerCase();
  if ((lower === 'zh' || lower === 'zh-cn' || lower === 'zh-tw') && isChineseText(text)) {
    return 'en';
  }
  return clean;
}

/** 面板主题 */
export type ThemeMode = 'auto' | 'light' | 'dark';

/** 界面显示语言（auto 跟随浏览器 chrome.i18n） */
export type UILang = 'auto' | 'zh-CN' | 'en';

/** 全局设置。每个服务的配置块放在 settings.<providerId> 下 */
export interface Settings {
  to: string;
  /** 主服务 id（用于整页翻译、单服务翻译、收藏/默认朗读；可为内置 id 或自定义 LLM id `llm:<slug>`） */
  provider: string;
  /** 划词后自动弹出翻译框 */
  autoPopup: boolean;
  /** 鼠标离开悬浮翻译框后自动关闭（未固定且未编辑时生效） */
  autoCloseOnLeave?: boolean;
  /** 鼠标离开悬浮翻译框后延迟关闭毫秒数（默认 500ms） */
  autoCloseDelayMs?: number;
  /** 弹出翻译框的自定义快捷键 */
  hotkey: HotkeyConfig;

  // ---- 0.3.0 新增（可选字段，缺省值由 background.getSettings() 填充）----
  /** 主服务失败时自动回退到备用服务 */
  autoFallback?: boolean;
  /** 回退目标服务 id（默认 'google'） */
  fallbackProvider?: string;
  /** 面板显示朗读按钮（0.7.0 起默认 true，支持原文/译文/多卡片朗读） */
  tts?: boolean;
  /** 整页翻译：双语对照（原文 + 译文同时可见） */
  bilingual?: boolean;
  /** 面板主题 */
  theme?: ThemeMode;
  /** 0.8.0 新增：界面语言（auto | zh-CN | en） */
  uiLang?: UILang;
  /** LLM 流式输出（逐字显示，默认 true） */
  llmStream?: boolean;
  /** 0.9.0 新增：一键提问 AI（支持配置 Alt+1 / Alt+2 等热键与提示词） */
  aiPrompts?: AIQuickPrompt[];

  // ---- 0.5.0 / 0.7.0：统一服务列表与多服务并发显示 ----
  /** 开启多服务并发显示（勾选 >= 2 个服务时自动为 true） */
  multiEnabled?: boolean;
  /** 在列表里勾选的服务 id 列表（按列表顺序并发渲染） */
  multiProviders?: string[];
  /** 列表显示顺序（包含未勾选的服务 id，用于保存自定义排序） */
  providerOrder?: string[];

  // ---- 各服务配置块 ----
  llm?: LLMConfig;
  /** 0.7.0 新增：多个自定义 OpenAI 兼容 LLM 实例 */
  customLLMs?: CustomLLMProfile[];
  deepl?: DeepLConfig;
  youdao?: YoudaoConfig;
  baidu?: BaiduConfig;
  tencent?: TencentConfig;
  [providerId: string]: unknown;
}

/** 收藏生词时的入参 */
export interface WordItem {
  word: string;
  translation: string;
  provider?: string;
  context?: string;
  url?: string;
  title?: string;
}

/** 生词本中的一条记录 */
export interface StoredWord extends WordItem {
  id: string;
  time: number;
}

/** 设置页展示用的后端描述 */
export interface ProviderDesc {
  name: string;
  mock: boolean;
  id?: string;
  /** 本次结果来自自动回退的备用服务 */
  fallback?: boolean;
}

/** 注册表条目（供设置页渲染服务列表 / 下拉框） */
export interface ProviderMeta {
  id: string;
  label: string;
  /** true 时设置页展开该服务的配置块 */
  needsConfig: boolean;
  /** true 表示用户新增的自定义 LLM 实例（可重命名 / 删除） */
  customLLM?: boolean;
}

// ---------------- 消息协议 ----------------

/** TRANSLATE_BATCH 响应 */
export interface TranslateResponse {
  ok: boolean;
  results?: string[];
  provider?: ProviderDesc;
  /** 本次命中的缓存条目数 */
  cached?: number;
  detected?: string;
  error?: string;
}

/** OCR 响应 */
export interface OCRResponse {
  ok: boolean;
  text?: string;
  error?: string;
}

/** ASK_AI 响应 */
export interface AskAIResponse {
  ok: boolean;
  answer?: string;
  provider?: ProviderDesc;
  error?: string;
}

/** 流式端口名（chrome.runtime.connect） */
export const STREAM_PORT_NAME = 'transbox-stream';

/** background → content 流式端口推送消息 */
export type StreamServerEvent =
  | { type: 'ping' }
  | { type: 'thinking' }
  | { type: 'chunk'; delta: string }
  | { type: 'done'; text: string; provider?: ProviderDesc; cached?: boolean }
  | { type: 'error'; error: string; provider?: ProviderDesc };

/** 多服务对照里单个服务的结果（成功或失败都占位，保证顺序稳定） */
export interface MultiProviderResult {
  /** 服务 id */
  id: string;
  /** 服务展示名（失败时也带，便于标题显示） */
  name: string;
  /** 是否命中缓存 */
  cached?: boolean;
  /** 成功时与 texts 等长的译文 */
  results?: string[];
  /** 失败时的错误信息（此时 results 缺省） */
  error?: string;
}

/** TRANSLATE_MULTI 响应：并行请求多个服务，逐个返回结果 */
export interface TranslateMultiResponse {
  ok: boolean;
  /** 与请求的 providers 顺序一致，每个服务一项（含失败项） */
  providers?: MultiProviderResult[];
  error?: string;
}

/** GET_SETTINGS 响应 */
export interface SettingsResponse {
  ok: boolean;
  settings?: Settings;
  provider?: ProviderDesc;
  providers?: ProviderMeta[];
  error?: string;
}

/** 通用响应（ADD_WORD / REMOVE_WORD / CLEAR_WORDS / CLEAR_CACHE / OPEN_*_ACTIVE） */
export interface SimpleResponse {
  ok: boolean;
  duplicated?: boolean;
  count?: number;
  error?: string;
}

/** IMPORT_WORDS 响应 */
export interface ImportResponse {
  ok: boolean;
  added?: number;
  skipped?: number;
  error?: string;
}

// ---------------- 消息清单（供实现方对照）----------------
//
//  → background：
//    TRANSLATE_BATCH  { texts: string[], provider?, to?, from?, noCache?, noFallback? } → TranslateResponse
//    TRANSLATE_MULTI  { texts: string[], providers: string[], to?, from?, noCache? } → TranslateMultiResponse
//    OCR              { dataUrl: string }                                     → OCRResponse
//    ASK_AI           { text: string, prompt: string, provider?, context?, pageTitle?, to? } → AskAIResponse
//    START_OCR_ACTIVE {}                                                      → SimpleResponse
//    GET_SETTINGS     {}                                                      → SettingsResponse
//    ADD_WORD         { item: WordItem }                                      → SimpleResponse
//    REMOVE_WORD      { id: string }                                          → SimpleResponse
//    CLEAR_WORDS      {}                                                      → SimpleResponse
//    IMPORT_WORDS     { items: WordItem[] }                                   → ImportResponse
//    CLEAR_CACHE      {}                                                      → SimpleResponse
//    OPEN_BOX_ACTIVE  {}                                                      → SimpleResponse
//    OPEN_PAGE_ACTIVE {}                                                      → SimpleResponse
//    TTS_SPEAK        { text: string, lang?: string, id?: string }            → SimpleResponse
//    TTS_STOP         {}                                                      → SimpleResponse
//
// 注：chrome.tts 只能在后台 Service Worker 使用，内容脚本不能直接调用，
//     因此朗读统一由 background 代理（见 background.ts 的 TTS_SPEAK/TTS_STOP）。
//
//  background → content（tabs.sendMessage，发到所有框架）：
//    DO_OPEN_BOX        打开/关闭翻译框（仅顶层框架响应）
//    DO_TOGGLE_PAGE     整页翻译 开/还原（仅顶层框架响应）
//    DO_SCREENSHOT_CROP { dataUrl: string } 启动截图框选（仅顶层框架响应）
//    TTS_ENDED          { id?: string, error?: string } 朗读结束或出错时复位面板按钮
//
//  流式端口（chrome.runtime.connect({ name: STREAM_PORT_NAME })）：
//    content → bg: STREAM_TRANSLATE { text, provider?, to?, from?, noCache?, noFallback? }
//                  STREAM_ASK_AI    { text, prompt, provider?, context?, pageTitle? }
//    bg → content: StreamServerEvent ('chunk' | 'done' | 'error')
//    disconnect:   自动中止后台 in-flight fetch
//
//  iframe → 顶层（window.postMessage）：
//    { __transboxHotkey: true, id: string, selectionText?: string, aiPromptId?: string } 内容脚本自定义热键转发
// --------------------------------------------------------

/** 给 background 发消息并等待响应（异常不抛出，统一通过 ok/error 字段传递） */
export function send<T>(msg: Record<string, unknown>): Promise<T | undefined> {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(msg, (r: T) => {
        const lastErr = chrome.runtime.lastError?.message;
        if (r === undefined && lastErr) {
          resolve({ ok: false, error: lastErr } as unknown as T);
          return;
        }
        resolve(r as T);
      });
    } catch (e) {
      const msgText = e instanceof Error ? e.message : '';
      resolve(msgText ? ({ ok: false, error: msgText } as unknown as T) : undefined);
    }
  });
}
