// ============================================================
// TransBox 译盒 - 翻译后端（类 + 注册表）
//
//   所有翻译服务都继承 TranslateProvider，在 PROVIDERS 注册表中登记，
//   设置页（popup）即可选择。新增一个服务 = 新增一个子类 + 一行注册。
//
//   内置：
//     - google   : Google 免费接口（translate_a/single），无需 Key
//     - bing     : Bing（Edge）免费接口，原生支持批量，无需 Key
//     - mymemory : MyMemory 免费接口，无需 Key
//     - deepl    : DeepL 官方 API（Free/Pro 原生批量）或自定义 DeepLX 地址
//     - youdao   : 有道翻译（智云 API v3，SHA-256 签名）
//     - baidu    : 百度翻译（开放平台 API，MD5 签名）
//     - tencent  : 腾讯翻译君（TMT API v3，TC3-HMAC-SHA256 原生批量）
//     - llm      : OpenAI 兼容接口（chat/completions 与 responses 二选一；支持多自定义 LLM 实例 `llm:<slug>`）
//     - mock     : 占位实现，不联网，用于调试 UI
//
//   接口契约与扩展说明见仓库根目录 PROVIDER.md
// ============================================================

import { isLocalLLMUrl } from '../types';
import { providerLabel, resolveUILang, t } from '../i18n';
import type { CustomLLMProfile, LLMConfig, ProviderDesc, ProviderMeta, Settings, UILang } from '../types';

const LANG_NAMES: Record<string, string> = {
  'zh-CN': '简体中文',
  'zh-TW': '繁体中文',
  en: '英语',
  ja: '日语',
  ko: '韩语',
  fr: '法语',
  de: '德语',
  ru: '俄语',
  es: '西班牙语',
};

/** 不支持原生批量的服务，逐条请求时的并发上限 */
const ITEM_CONCURRENCY = 5;
/** 单条网络请求超时（毫秒）：避免某条挂起拖住整页翻译 */
const REQUEST_TIMEOUT_MS = 15_000;
/** LLM 请求超时（毫秒）：推理或视觉 OCR 耗时更长 */
const LLM_TIMEOUT_MS = 30_000;
/** MyMemory 免费额度有限，逐条并发调低以免触发限流 */
const MYMEMORY_CONCURRENCY = 3;
/** MyMemory 单次查询最大字符数限制在 500 以内，留余量取 450 */
const MYMEMORY_MAX_CHUNK = 450;

const OCR_SYSTEM_PROMPT =
  '你是一个 OCR 引擎。请逐字提取图片中的所有文字，按原始阅读顺序和换行输出。只输出提取到的文字本身，不要任何解释、注释或 Markdown 代码块。图片中没有文字时输出空字符串。';

export interface TranslateOpts {
  from?: string;
  to?: string;
  /** 可选上下文与页面标题（用于多义术语/短语消歧，仅参考不翻译） */
  context?: string;
  pageTitle?: string;
}

// ============================================================
// 基类
// ============================================================

abstract class TranslateProvider {
  /** 注册用 id（settings.provider 的取值） */
  static id: string = 'base';
  /** 设置页展示名 */
  static label: string = '未命名服务';
  /** true 时设置页展开该服务的配置块 */
  static needsConfig: boolean = false;

  constructor(
    protected config: Record<string, any> = {},
    protected uiLang?: UILang
  ) {}

  /**
   * 翻译一批文本（子类必须实现）。
   * 契约：返回与 texts 等长、顺序一一对应的译文；失败 reject(Error)，
   * message 直接展示给用户（请写人类可读的中文）。
   */
  abstract translateBatch(texts: string[], opts: TranslateOpts): Promise<string[]>;
}

// ============================================================
// 工具
// ============================================================

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 逐条并发调用单文本函数，返回与输入等长且顺序一致的结果 */
async function mapConcurrent<T>(
  texts: string[],
  fn: (text: string, index: number) => Promise<T>,
  concurrency = ITEM_CONCURRENCY
): Promise<T[]> {
  const results = new Array<T>(texts.length);
  let next = 0;
  async function worker(): Promise<void> {
    while (next < texts.length) {
      const i = next++;
      results[i] = await fn(texts[i], i);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(concurrency, texts.length) }, () => worker())
  );
  return results;
}

/**
 * 统一 fetch 封装：每条请求带超时（AbortController）。
 * 单条 reject 仍会经 Promise.all 让整批失败（由 background 负责回退），
 * 但不会因某条永久挂起而卡住整页翻译。
 */
async function fetchWithTimeout(
  input: string,
  init: RequestInit = {},
  timeoutMs = REQUEST_TIMEOUT_MS,
  uiLang?: UILang
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } catch (err) {
    if (controller.signal.aborted) {
      throw new Error(t('errTimeout', { secs: Math.round(timeoutMs / 1000) }, uiLang));
    }
    throw new Error(
      t('errNetwork', { detail: err instanceof Error ? err.message : String(err) }, uiLang)
    );
  } finally {
    clearTimeout(timer);
  }
}

async function throwHttpError(res: Response, name: string, uiLang?: UILang): Promise<never> {
  const detail = (await res.text().catch(() => '')).slice(0, 300);
  throw new Error(t('errHttp', { name, status: res.status, detail: detail || res.url }, uiLang));
}

function langName(to: string): string {
  return LANG_NAMES[to] || LANG_NAMES[normalizeLang(to)] || to;
}

/** 规范化目标语言：zh / zh-CN 统一为 zh-CN，zh-TW 原样，其余原样返回 */
export function normalizeLang(to: string): string {
  const trimmed = (to || '').trim();
  const lower = trimmed.toLowerCase();
  if (lower === 'zh' || lower === 'zh-cn') return 'zh-CN';
  if (lower === 'zh-tw') return 'zh-TW';
  return trimmed;
}

// ============================================================
// Mock：占位实现，不联网
// ============================================================

class MockProvider extends TranslateProvider {
  static override id = 'mock';
  static override label = 'Mock（占位，不联网）';

  async translateBatch(texts: string[], { to = 'zh-CN' }: TranslateOpts): Promise<string[]> {
    if (texts.length === 0) return [];
    await sleep(250); // 模拟网络延迟，让加载态可见
    return texts.map((t) => `[mock→${to}] ${t}`);
  }
}

// ============================================================
// Google：免费 web 接口，无需 Key
// ============================================================

class GoogleProvider extends TranslateProvider {
  static override id = 'google';
  static override label = 'Google 翻译（免 Key）';

  async translateBatch(texts: string[], opts: TranslateOpts): Promise<string[]> {
    if (texts.length === 0) return [];
    const { from = 'auto', to = 'zh-CN' } = opts;
    return mapConcurrent(texts, (text) => this.translateOne(text, from, to));
  }

  private async translateOne(text: string, from: string, to: string): Promise<string> {
    const baseUrl =
      'https://translate.googleapis.com/translate_a/single' +
      `?client=gtx&sl=${encodeURIComponent(from)}&tl=${encodeURIComponent(to)}&dt=t`;
    const encoded = encodeURIComponent(text);
    // 超长文本改用 POST 表单提交，避免 GET URL 过长触发 HTTP 414
    const res =
      encoded.length > 1000
        ? await fetchWithTimeout(
            baseUrl,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
              body: new URLSearchParams({ q: text }).toString(),
            },
            REQUEST_TIMEOUT_MS,
            this.uiLang
          )
        : await fetchWithTimeout(`${baseUrl}&q=${encoded}`, {}, REQUEST_TIMEOUT_MS, this.uiLang);
    if (!res.ok) await throwHttpError(res, 'Google', this.uiLang);
    const data = await res.json();
    // 响应形如 [[["译文","原文",...],...],...], 检测语言]
    const out: string = (data?.[0] || []).map((seg: unknown[]) => seg?.[0] ?? '').join('');
    if (!out) throw new Error(t('errGoogleEmpty', undefined, this.uiLang));
    return out;
  }
}

// ============================================================
// Bing 翻译（免 Key）：Web 端 ttranslatev3 接口
//   （原 edge.microsoft.com/translate/auth 已被微软下线返回 404）
//   1. GET https://www.bing.com/translator 提取 IG / IID / params_AbusePreventionHelper(key, token, ttl)
//   2. POST {origin}/ttranslatev3?isVertical=1&IG=...&IID=...
//      form-urlencoded: fromLang / to / text / token / key
// ============================================================

interface BingSession {
  origin: string;
  ig: string;
  iid: string;
  key: string;
  token: string;
  exp: number;
  count: number;
}

// 会话为模块级共享缓存：provider 实例每次 translateBatch 都会新建，
// 若存为实例字段，每次请求都要重新抓网页。
let bingSession: BingSession | null = null;
let bingSessionInFlight: Promise<BingSession> | null = null;

/** 将通用语言码映射为 Bing Translator 所需的语言码 */
export function mapBingLang(lang: string): string {
  const trimmed = (lang || '').trim();
  const lower = trimmed.toLowerCase();
  if (!trimmed || lower === 'auto') return '';
  if (lower === 'zh' || lower === 'zh-cn') return 'zh-Hans';
  if (lower === 'zh-tw') return 'zh-Hant';
  return trimmed;
}

/** 清空会话缓存，token 失效或 401 时调用以强制下次重新获取 */
function clearBingSession(): void {
  bingSession = null;
}

/** 从 bing.com/translator 页面解析会话题权参数并写入模块级缓存 */
async function fetchBingSession(uiLang?: UILang): Promise<BingSession> {
  const res = await fetchWithTimeout(
    'https://www.bing.com/translator',
    {
      credentials: 'include',
      redirect: 'follow',
    },
    REQUEST_TIMEOUT_MS,
    uiLang
  );
  if (!res.ok) await throwHttpError(res, t('errBingAuth', undefined, uiLang), uiLang);
  let origin = 'https://www.bing.com';
  try {
    if (res.url) origin = new URL(res.url).origin;
  } catch {
    /* 测试环境 mock Response 无 url 时回落默认域名 */
  }
  const html = await res.text();
  const ig = html.match(/IG\s*:\s*"([^"]+)"/)?.[1];
  const iid = html.match(/data-iid="(translator\.[^"]+)"/)?.[1] || 'translator.5023';
  const abuse = html.match(/params_AbusePreventionHelper\s*=\s*\[(\d+)\s*,\s*"([^"]+)"\s*,\s*(\d+)\]/);
  if (!ig || !abuse) {
    throw new Error(t('errBingAuthToken', undefined, uiLang));
  }
  const ttlMs = Number(abuse[3]);
  const safeTtl = Number.isFinite(ttlMs) && ttlMs > 120_000 ? Math.min(ttlMs, 30 * 60_000) : 10 * 60_000;
  const session: BingSession = {
    origin,
    ig,
    iid,
    key: abuse[1],
    token: abuse[2],
    exp: Date.now() + safeTtl,
    count: 1,
  };
  bingSession = session;
  return session;
}

/** 读取缓存会话；为空或临近过期时合并并发获取请求 */
async function getBingSession(uiLang?: UILang): Promise<BingSession> {
  if (bingSession && Date.now() < bingSession.exp - 60_000) return bingSession;
  if (!bingSessionInFlight) {
    bingSessionInFlight = fetchBingSession(uiLang).finally(() => {
      bingSessionInFlight = null;
    });
  }
  return bingSessionInFlight;
}

class BingProvider extends TranslateProvider {
  static override id = 'bing';
  static override label = 'Bing 翻译（免 Key）';

  async translateBatch(texts: string[], { from = '', to = 'zh-CN' }: TranslateOpts): Promise<string[]> {
    if (texts.length === 0) return [];
    const effectiveFrom = mapBingLang(from) || 'auto-detect';
    const effectiveTo = mapBingLang(to) || 'zh-Hans';
    return mapConcurrent(texts, (text) => this.translateOne(text, effectiveFrom, effectiveTo), 4);
  }

  private async translateOne(text: string, fromLang: string, toLang: string): Promise<string> {
    const request = (s: BingSession): Promise<Response> => {
      const url =
        `${s.origin}/ttranslatev3?isVertical=1` +
        `&IG=${encodeURIComponent(s.ig)}` +
        `&IID=${encodeURIComponent(`${s.iid}.${s.count++}`)}`;
      const body = new URLSearchParams({
        fromLang,
        to: toLang,
        text,
        token: s.token,
        key: s.key,
        tryFetchingGenderDebiasedTranslations: 'true',
      }).toString();
      return fetchWithTimeout(
        url,
        {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
          body,
        },
        REQUEST_TIMEOUT_MS,
        this.uiLang
      );
    };

    let res = await request(await getBingSession(this.uiLang));
    if (res.status === 401 || res.status === 403) {
      // 会话提前失效：清缓存、重新抓页面令牌、重试一次
      clearBingSession();
      res = await request(await getBingSession(this.uiLang));
    }
    if (!res.ok) await throwHttpError(res, 'Bing', this.uiLang);
    let data = (await res.json()) as
      | Array<{ translations?: Array<{ text?: string }> }>
      | { statusCode?: number; errorMessage?: string; ShowCaptcha?: boolean };

    // 部分 token 过期场景返回 HTTP 200 + { statusCode: 205 }，自动刷新重试一次
    if (!Array.isArray(data) && (data?.statusCode === 205 || data?.ShowCaptcha === false)) {
      clearBingSession();
      res = await request(await getBingSession(this.uiLang));
      if (!res.ok) await throwHttpError(res, 'Bing', this.uiLang);
      data = (await res.json()) as
        | Array<{ translations?: Array<{ text?: string }> }>
        | { statusCode?: number; errorMessage?: string; ShowCaptcha?: boolean };
    }

    if (!Array.isArray(data)) {
      if (data?.ShowCaptcha) {
        throw new Error(t('errBingCaptcha', undefined, this.uiLang));
      }
      throw new Error(
        t('errBingStatus', { detail: data?.errorMessage || String(data?.statusCode ?? '?') }, this.uiLang)
      );
    }
    const out = data[0]?.translations?.[0]?.text;
    if (typeof out !== 'string') throw new Error(t('errBingEmpty', undefined, this.uiLang));
    return out;
  }
}

// ============================================================
// MyMemory：免费接口，无需 Key
//   GET https://api.mymemory.translated.net/get?q=<text>&langpair=<from>|<to>
//   逐条调用（保序），并发调低以免触发免费额度限流。
// ============================================================

/** 基于字符集的轻量启发式语言检测，避免 MyMemory 对 autodetect 报错 */
export function detectMyMemorySourceLang(text: string): string {
  if (/[\u3040-\u30ff]/.test(text)) return 'ja';
  if (/[\uac00-\ud7af\u1100-\u11ff]/.test(text)) return 'ko';
  if (/[\u4e00-\u9fff]/.test(text)) return 'zh-CN';
  if (/[\u0400-\u04ff]/.test(text)) return 'ru';
  return 'en';
}

interface TextChunk {
  chunk: string;
  sep: string;
}

/** 将超长文本切分为 <= maxLen 的片段并保留分隔空白，保证代理对不被拆断 */
function splitMyMemoryText(text: string, maxLen = MYMEMORY_MAX_CHUNK): TextChunk[] {
  const result: TextChunk[] = [];
  let pos = 0;

  while (pos < text.length) {
    if (text.length - pos <= maxLen) {
      result.push({ chunk: text.slice(pos), sep: '' });
      break;
    }

    const window = text.slice(pos, pos + maxLen);
    let splitLen = findSentenceSplit(text, pos, window, maxLen);
    if (splitLen === 0) splitLen = findWhitespaceSplit(text, pos, window, maxLen);
    if (splitLen === 0) {
      splitLen = maxLen;
      const prevCode = text.charCodeAt(pos + splitLen - 1);
      const nextCode = text.charCodeAt(pos + splitLen);
      if (
        prevCode >= 0xd800 &&
        prevCode <= 0xdbff &&
        nextCode >= 0xdc00 &&
        nextCode <= 0xdfff &&
        splitLen > 1
      ) {
        splitLen -= 1;
      }
    }

    const chunk = text.slice(pos, pos + splitLen);
    let sepEnd = pos + splitLen;
    while (sepEnd < text.length && /\s/.test(text[sepEnd])) {
      sepEnd++;
    }
    result.push({ chunk, sep: text.slice(pos + splitLen, sepEnd) });
    pos = sepEnd;
  }

  return result;
}

function findSentenceSplit(text: string, pos: number, window: string, maxLen: number): number {
  for (let i = maxLen - 1; i >= 0; i--) {
    const ch = window[i];
    if (ch === '\n') {
      let wsStart = i;
      while (wsStart > 0 && /\s/.test(window[wsStart - 1])) wsStart--;
      return wsStart > 0 ? wsStart : i + 1;
    }
    if ('。！？；'.includes(ch)) return i + 1;
    if ('.!?;'.includes(ch) && /\s/.test(text[pos + i + 1])) return i + 1;
  }
  return 0;
}

function findWhitespaceSplit(text: string, pos: number, window: string, maxLen: number): number {
  if (/\s/.test(text[pos + maxLen])) {
    let wsStart = maxLen;
    while (wsStart > 0 && /\s/.test(window[wsStart - 1])) wsStart--;
    if (wsStart > 0) return wsStart;
  }
  for (let i = maxLen - 1; i > 0; i--) {
    if (/\s/.test(window[i])) {
      let wsStart = i;
      while (wsStart > 0 && /\s/.test(window[wsStart - 1])) wsStart--;
      return wsStart > 0 ? wsStart : i + 1;
    }
  }
  return 0;
}

class MyMemoryProvider extends TranslateProvider {
  static override id = 'mymemory';
  static override label = 'MyMemory 翻译（免 Key）';

  async translateBatch(texts: string[], { from = 'auto', to = 'zh-CN' }: TranslateOpts): Promise<string[]> {
    if (texts.length === 0) return [];
    return mapConcurrent(
      texts,
      (text) => this.translateOne(text, from, to),
      MYMEMORY_CONCURRENCY
    );
  }

  private async translateOne(text: string, from: string, to: string): Promise<string> {
    const trimmedFrom = (from || '').trim();
    const rawSrc =
      trimmedFrom && trimmedFrom.toLowerCase() !== 'auto'
        ? trimmedFrom
        : detectMyMemorySourceLang(text);
    const src = normalizeLang(rawSrc);
    const dst = normalizeLang((to || 'zh-CN').trim());
    // 源语言与目标语言相同时直接原样返回，避免 MyMemory 报 "PLEASE SELECT TWO DISTINCT LANGUAGES"
    if (src.toLowerCase() === dst.toLowerCase()) return text;

    if (text.length > MYMEMORY_MAX_CHUNK) {
      const chunks = splitMyMemoryText(text, MYMEMORY_MAX_CHUNK);
      const translated: string[] = [];
      for (const { chunk, sep } of chunks) {
        const part = chunk.trim() ? await this.translateOne(chunk, src, dst) : chunk;
        translated.push(part + sep);
      }
      return translated.join('');
    }

    const langpair = `${src}|${dst}`;
    const url =
      'https://api.mymemory.translated.net/get' +
      `?q=${encodeURIComponent(text)}&langpair=${encodeURIComponent(langpair)}`;
    const res = await fetchWithTimeout(url, {}, REQUEST_TIMEOUT_MS, this.uiLang);
    if (!res.ok) await throwHttpError(res, 'MyMemory', this.uiLang);
    const data = (await res.json()) as {
      responseData?: { translatedText?: string };
      responseStatus?: number | string;
      quotaFinished?: boolean;
      responseDetails?: string;
    };
    if (data.quotaFinished === true) {
      throw new Error(t('errMyMemoryQuota', undefined, this.uiLang));
    }
    if (Number(data.responseStatus) !== 200) {
      const detail = data.responseDetails || `HTTP ${String(data.responseStatus)}`;
      throw new Error(t('errMyMemoryStatus', { detail }, this.uiLang));
    }
    const out = data.responseData?.translatedText;
    if (!out) throw new Error(t('errMyMemoryEmpty', undefined, this.uiLang));
    return out;
  }
}

// ============================================================
// LLM：OpenAI 兼容接口 + 视觉 OCR
//   api: 'chat-completions' → POST {baseURL}/chat/completions
//   api: 'responses'        → POST {baseURL}/responses
//   逐条调用（保序），按 ITEM_CONCURRENCY 并发。
// ============================================================

interface ValidatedLLMConfig {
  baseURL: string;
  apiKey: string;
  model: string;
  api: 'chat-completions' | 'responses';
  temperature: number;
}

/** 规范化 LLM 接口地址，避免用户已填完整端点路径时重复拼接后缀 */
export function resolveLLMUrl(
  baseURL: string,
  api: 'chat-completions' | 'responses'
): string {
  const clean = baseURL.trim().replace(/\/+$/, '');
  if (clean.endsWith('/chat/completions') || clean.endsWith('/responses')) {
    return clean;
  }
  return clean + (api === 'responses' ? '/responses' : '/chat/completions');
}

function isReasoningModel(model: string): boolean {
  return /^(o[134]|gpt-5)(-|$)/i.test(model.trim());
}

function validateLLMConfig(raw: unknown, defaultTemp = 0.2, uiLang?: UILang): ValidatedLLMConfig {
  if (!raw || typeof raw !== 'object') {
    throw new Error(t('errLlmNoConfig', undefined, uiLang));
  }
  const cfg = raw as Record<string, unknown>;
  const baseURL = typeof cfg.baseURL === 'string' ? cfg.baseURL.trim() : '';
  const apiKey = typeof cfg.apiKey === 'string' ? cfg.apiKey.trim() : '';
  const model = typeof cfg.model === 'string' ? cfg.model.trim() : '';
  if (!baseURL) throw new Error(t('errLlmNoUrl', undefined, uiLang));
  if (!apiKey && !isLocalLLMUrl(baseURL)) {
    throw new Error(t('errLlmNoKey', undefined, uiLang));
  }
  if (!model) throw new Error(t('errLlmNoModel', undefined, uiLang));
  const api: 'chat-completions' | 'responses' =
    cfg.api === 'responses' ? 'responses' : 'chat-completions';
  const temperature =
    typeof cfg.temperature === 'number' && Number.isFinite(cfg.temperature)
      ? cfg.temperature
      : defaultTemp;
  return { baseURL, apiKey, model, api, temperature };
}

function extractApiError(data: any): string | null {
  if (!data || typeof data !== 'object' || !data.error) return null;
  if (typeof data.error === 'string') return data.error;
  if (typeof data.error?.message === 'string' && data.error.message) {
    return data.error.message;
  }
  try {
    return JSON.stringify(data.error);
  } catch {
    return String(data.error);
  }
}

function extractContentParts(content: unknown): string {
  if (typeof content === 'string') return content;
  // 某些兼容实现返回内容段数组
  if (Array.isArray(content)) {
    return content.map((c: any) => (typeof c === 'string' ? c : c?.text || '')).join('');
  }
  return '';
}

/** chat/completions 响应 → choices[0].message.content */
function extractCompletionsText(data: any): string {
  return extractContentParts(data?.choices?.[0]?.message?.content);
}

/** responses 响应 → output_text（或遍历 output 拼接 output_text 段） */
function extractResponsesText(data: any): string {
  if (typeof data?.output_text === 'string' && data.output_text) return data.output_text;
  const parts: string[] = [];
  for (const item of data?.output ?? []) {
    if (item?.type !== 'message') continue; // 跳过 reasoning 等非输出项
    for (const c of item?.content ?? []) {
      if ((c?.type === 'output_text' || c?.type === 'text') && c?.text) parts.push(c.text);
    }
  }
  return parts.join('');
}

function buildLLMRequestBody(
  cfg: ValidatedLLMConfig,
  sys: string,
  userContent: unknown,
  stream: boolean
): Record<string, unknown> {
  const body: Record<string, unknown> =
    cfg.api === 'responses'
      ? {
          model: cfg.model,
          input: [
            { role: 'system', content: sys },
            { role: 'user', content: userContent },
          ],
        }
      : {
          model: cfg.model,
          messages: [
            { role: 'system', content: sys },
            { role: 'user', content: userContent },
          ],
        };
  // OpenAI o1/o3/o4 推理模型不支持 temperature 参数，传入会返回 HTTP 400
  if (!isReasoningModel(cfg.model)) {
    body.temperature = cfg.temperature;
  }
  if (stream) {
    body.stream = true;
  }
  return body;
}

function buildLLMHeaders(cfg: ValidatedLLMConfig, url: string, stream: boolean): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (stream) headers.Accept = 'text/event-stream, application/json';
  if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
  try {
    if (new URL(url).hostname.toLowerCase() === 'api.anthropic.com') {
      headers['anthropic-dangerous-direct-browser-access'] = 'true';
    }
  } catch {
    /* ignore */
  }
  return headers;
}

async function callLLM(
  cfg: ValidatedLLMConfig,
  sys: string,
  userContent: unknown,
  errorLabel = `LLM (${cfg.api})`,
  uiLang?: UILang
): Promise<string> {
  const url = resolveLLMUrl(cfg.baseURL, cfg.api);
  const body = buildLLMRequestBody(cfg, sys, userContent, false);
  const headers = buildLLMHeaders(cfg, url, false);
  const res = await fetchWithTimeout(
    url,
    {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    },
    LLM_TIMEOUT_MS,
    uiLang
  );
  if (!res.ok) await throwHttpError(res, errorLabel, uiLang);
  const data = await res.json();
  const apiErr = extractApiError(data);
  if (apiErr) throw new Error(apiErr);
  return cfg.api === 'responses'
    ? extractResponsesText(data)
    : extractCompletionsText(data);
}

export interface LLMStreamOptions {
  onDelta: (delta: string) => void;
  /** 推理模型处于思考阶段（尚未输出正文）时触发一次 */
  onThinking?: () => void;
  signal?: AbortSignal;
}

function extractStreamDelta(api: 'chat-completions' | 'responses', data: any): {
  delta?: string;
  completedText?: string;
  thinking?: boolean;
  error?: string;
} {
  if (!data || typeof data !== 'object') return {};
  const apiErr = extractApiError(data);
  if (apiErr) return { error: apiErr };
  if (api === 'responses') {
    if (data.type === 'response.output_text.delta' && typeof data.delta === 'string') {
      return { delta: data.delta };
    }
    if (
      (data.type === 'response.reasoning_summary_text.delta' ||
        data.type === 'response.reasoning_text.delta') &&
      typeof data.delta === 'string' &&
      data.delta
    ) {
      return { thinking: true };
    }
    if (data.type === 'response.output_text.done' && typeof data.text === 'string' && data.text) {
      return { completedText: data.text };
    }
    if (data.type === 'response.failed') {
      const msg = data.response?.error?.message || 'Responses stream failed';
      return { error: String(msg) };
    }
    if (data.type === 'response.completed' && data.response) {
      const text = extractResponsesText(data.response);
      if (text) return { completedText: text };
    }
    return {};
  }
  const choice = data.choices?.[0];
  const deltaText = extractContentParts(choice?.delta?.content);
  if (deltaText) return { delta: deltaText };
  const reasoning =
    extractContentParts(choice?.delta?.reasoning_content) ||
    extractContentParts(choice?.delta?.reasoning);
  if (reasoning) return { thinking: true };
  const msgText = extractContentParts(choice?.message?.content);
  if (msgText) return { completedText: msgText };
  return {};
}

/** 流式调用 LLM（支持 OpenAI chat/completions & responses SSE，兼容非 SSE JSON 响应与空闲超时/外部中止） */
async function callLLMStream(
  cfg: ValidatedLLMConfig,
  sys: string,
  userContent: unknown,
  opts: LLMStreamOptions & { errorLabel?: string; uiLang?: UILang }
): Promise<string> {
  const { onDelta, onThinking, signal: extSignal, errorLabel = `LLM (${cfg.api})`, uiLang } = opts;
  const url = resolveLLMUrl(cfg.baseURL, cfg.api);
  const body = buildLLMRequestBody(cfg, sys, userContent, true);
  const headers = buildLLMHeaders(cfg, url, true);

  const ac = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const resetIdleTimer = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      ac.abort();
    }, LLM_TIMEOUT_MS);
  };
  const onExtAbort = (): void => ac.abort();
  if (extSignal) {
    if (extSignal.aborted) {
      ac.abort();
    } else {
      extSignal.addEventListener('abort', onExtAbort, { once: true });
    }
  }

  let res: Response;
  resetIdleTimer();
  try {
    res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: ac.signal,
    });
  } catch (e) {
    if (timer !== undefined) clearTimeout(timer);
    extSignal?.removeEventListener('abort', onExtAbort);
    if (timedOut) {
      throw new Error(t('errTimeout', { secs: Math.round(LLM_TIMEOUT_MS / 1000) }, uiLang));
    }
    if ((e as Error)?.name === 'AbortError') throw e;
    throw new Error(t('errNetwork', { detail: (e as Error)?.message || String(e) }, uiLang));
  }

  if (!res.ok) {
    if (timer !== undefined) clearTimeout(timer);
    extSignal?.removeEventListener('abort', onExtAbort);
    await throwHttpError(res, errorLabel, uiLang);
  }

  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('application/json') || !res.body) {
    try {
      const data = await res.json();
      const apiErr = extractApiError(data);
      if (apiErr) throw new Error(apiErr);
      const text =
        cfg.api === 'responses' ? extractResponsesText(data) : extractCompletionsText(data);
      if (text) onDelta(text);
      return text;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      extSignal?.removeEventListener('abort', onExtAbort);
    }
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let fullText = '';
  let notifiedThinking = false;
  let sawSseData = false;
  let rawFallback = '';

  const processLine = (rawLine: string): boolean => {
    const line = rawLine.trim();
    if (!line || line.startsWith(':') || line.startsWith('event:')) return false;
    if (!line.startsWith('data:')) return false;
    sawSseData = true;
    const payload = line.slice(5).trim();
    if (!payload) return false;
    if (payload === '[DONE]') return true;
    let parsed: any;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return false;
    }
    const { delta, completedText, thinking, error } = extractStreamDelta(cfg.api, parsed);
    if (error) throw new Error(error);
    if (delta) {
      fullText += delta;
      onDelta(delta);
    } else if (thinking && !fullText && !notifiedThinking) {
      notifiedThinking = true;
      onThinking?.();
    } else if (completedText && !fullText) {
      fullText = completedText;
      onDelta(completedText);
    }
    return false;
  };

  try {
    let finished = false;
    while (!finished) {
      resetIdleTimer();
      const { value, done } = await reader.read();
      if (done) break;
      const chunk = decoder.decode(value, { stream: true });
      if (!sawSseData && rawFallback.length < 65536) rawFallback += chunk;
      buffer += chunk;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (processLine(line)) {
          finished = true;
          break;
        }
      }
    }
    if (!finished) {
      const tail = decoder.decode();
      if (!sawSseData && rawFallback.length < 65536) rawFallback += tail;
      buffer += tail;
      if (buffer.trim()) processLine(buffer);
    }
    if (!fullText && !sawSseData && rawFallback.trim().startsWith('{')) {
      let parsed: any;
      try {
        parsed = JSON.parse(rawFallback);
      } catch {
        parsed = null;
      }
      if (parsed && typeof parsed === 'object') {
        const apiErr = extractApiError(parsed);
        if (apiErr) throw new Error(apiErr);
        const text =
          cfg.api === 'responses' ? extractResponsesText(parsed) : extractCompletionsText(parsed);
        if (text) {
          fullText = text;
          onDelta(text);
        }
      }
    }
    return fullText;
  } catch (e) {
    if (timedOut) {
      throw new Error(t('errTimeout', { secs: Math.round(LLM_TIMEOUT_MS / 1000) }, uiLang));
    }
    if ((e as Error)?.name === 'AbortError') throw e;
    throw e instanceof Error ? e : new Error(String(e));
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    extSignal?.removeEventListener('abort', onExtAbort);
    try {
      await reader.cancel();
    } catch {
      /* ignore */
    }
  }
}

function buildTranslateSystemPrompt(opts: TranslateOpts): string {
  const { to = 'zh-CN' } = opts;
  const fromLang = opts.from?.trim();
  const direction =
    fromLang && fromLang.toLowerCase() !== 'auto'
      ? `把用户发来的${langName(fromLang)}内容翻译成${langName(to)}。`
      : `把用户发来的内容翻译成${langName(to)}。`;
  return (
    `你是一个专业的翻译引擎。${direction}` +
    '只输出翻译结果本身，不要任何解释、前缀或 Markdown 代码块。' +
    '如果内容本身已经是目标语言，则原样输出。保留原文的格式与换行。'
  );
}

/**
 * 组装翻译的 system prompt 与 user message。
 * 当提供 context 或 pageTitle 时附加消歧语境，明确指示仅翻译目标片段；
 * 二者均为空时原样返回 { sys, userMsg: text }，保持提示词与缓存行为兼容。
 */
function buildTranslateInput(text: string, opts: TranslateOpts): { sys: string; userMsg: string } {
  const baseSys = buildTranslateSystemPrompt(opts);
  const title = opts.pageTitle?.trim();
  const ctx = opts.context?.trim();
  if (!title && !ctx) return { sys: baseSys, userMsg: text };

  const refLines: string[] = [];
  if (title) refLines.push(`页面标题：${title}`);
  if (ctx) refLines.push(`所在上下文：${ctx}`);
  return {
    sys:
      baseSys +
      '用户消息中的[参考上下文]仅用于判断术语或缩写的领域含义，只翻译[待翻译文本]部分，绝对不要翻译、重复或输出参考上下文和标签本身。',
    userMsg: `[参考上下文]\n${refLines.join('\n')}\n\n[待翻译文本]\n${text}`,
  };
}

function buildAskMessages(req: AskAIRequest, uiLang?: UILang): { sys: string; userMsg: string } {
  const text = typeof req.text === 'string' ? req.text.trim() : '';
  const prompt = typeof req.prompt === 'string' ? req.prompt.trim() : '';
  if (!text) throw new Error(t('errAskMissingText', undefined, uiLang));
  if (!prompt) throw new Error(t('errAskMissingPrompt', undefined, uiLang));

  const sys =
    '你是一个高效、清晰、准确的阅读与学习助手。' +
    '请直接响应用户的提问指令，使用与用户指令相同的语言作答，条理清晰、简明扼要，不要寒暄或废话。' +
    '如附带网页上下文，仅用于消歧义，不必重复上下文内容。';

  let userMsg = prompt.includes('{text}')
    ? prompt.replace(/\{text\}/g, text)
    : `${prompt}\n\n${text}`;

  const ctx = typeof req.context === 'string' ? req.context.trim() : '';
  const title = typeof req.pageTitle === 'string' ? req.pageTitle.trim() : '';
  if (ctx && ctx !== text) {
    userMsg += `\n\n[上下文 / Context]: ${ctx.slice(0, 240)}`;
  } else if (title) {
    userMsg += `\n\n[页面标题 / Page]: ${title.slice(0, 120)}`;
  }
  return { sys, userMsg };
}

function isLLMConfigured(cfg: LLMConfig | undefined): cfg is LLMConfig {
  return !!(
    cfg &&
    cfg.baseURL?.trim() &&
    cfg.model?.trim() &&
    (cfg.apiKey?.trim() || isLocalLLMUrl(cfg.baseURL))
  );
}

/** 解析截图 OCR 使用的 LLM 配置：优先默认 settings.llm，未配置时回落首个已配置的自定义 LLM */
function pickOCRLLMConfig(settings: Settings): unknown {
  if (isLLMConfigured(settings?.llm)) return settings.llm;
  if (Array.isArray(settings?.customLLMs)) {
    const alt = settings.customLLMs.find((c) => isLLMConfigured(c));
    if (alt) return alt;
  }
  return settings?.llm;
}

/** 解析一键提问 AI 使用的 LLM 配置：支持指定 provider，否则优先当前主 LLM → 默认 LLM → 首个已配置自定义 LLM */
function pickAskLLMConfig(
  settings: Settings,
  providerId?: string
): { id: string; config: unknown } {
  const uiLang = settings?.uiLang;
  const reqId = typeof providerId === 'string' ? providerId.trim() : '';
  if (reqId && reqId !== 'auto') {
    if (reqId === 'llm') return { id: 'llm', config: settings?.llm };
    if (isCustomLLMId(reqId)) {
      const profile = findCustomLLM(reqId, settings);
      if (!profile) throw new Error(t('errCustomLlmNotFound', { id: reqId }, uiLang));
      return { id: profile.id, config: profile };
    }
  }
  if (settings?.provider === 'llm' && isLLMConfigured(settings.llm)) {
    return { id: 'llm', config: settings.llm };
  }
  if (isCustomLLMId(settings?.provider)) {
    const primaryCustom = findCustomLLM(settings.provider, settings);
    if (primaryCustom && isLLMConfigured(primaryCustom)) {
      return { id: primaryCustom.id, config: primaryCustom };
    }
  }
  if (isLLMConfigured(settings?.llm)) {
    return { id: 'llm', config: settings.llm };
  }
  if (Array.isArray(settings?.customLLMs)) {
    const alt = settings.customLLMs.find((c) => isLLMConfigured(c));
    if (alt) return { id: alt.id, config: alt };
  }
  return { id: 'llm', config: settings?.llm };
}

export interface AskAIRequest {
  text: string;
  prompt: string;
  provider?: string;
  context?: string;
  pageTitle?: string;
}

/** 一键提问 AI：按自定义指令向已配置 LLM 提问选中内容 */
export async function llmAsk(
  req: AskAIRequest,
  settings: Settings
): Promise<{ answer: string; provider: ProviderDesc }> {
  const uiLang = settings?.uiLang;
  const { sys, userMsg } = buildAskMessages(req, uiLang);
  const picked = pickAskLLMConfig(settings, req.provider);
  const cfg = validateLLMConfig(picked.config, 0.3, uiLang);

  const content = await callLLM(cfg, sys, userMsg, `LLM Ask (${cfg.api})`, uiLang);
  const trimmed = content.trim();
  if (!trimmed) throw new Error(t('errLlmEmpty', undefined, uiLang));
  return {
    answer: trimmed,
    provider: describeProviderById(picked.id, settings),
  };
}

/** 一键提问 AI（流式模式）：逐块回调 onDelta，返回完整结果 */
export async function llmAskStream(
  req: AskAIRequest,
  settings: Settings,
  streamOpts: LLMStreamOptions
): Promise<{ answer: string; provider: ProviderDesc }> {
  const uiLang = settings?.uiLang;
  const { sys, userMsg } = buildAskMessages(req, uiLang);
  const picked = pickAskLLMConfig(settings, req.provider);
  const cfg = validateLLMConfig(picked.config, 0.3, uiLang);

  const content = await callLLMStream(cfg, sys, userMsg, {
    ...streamOpts,
    errorLabel: `LLM Ask (${cfg.api})`,
    uiLang,
  });
  const trimmed = content.trim();
  if (!trimmed) throw new Error(t('errLlmEmpty', undefined, uiLang));
  return {
    answer: trimmed,
    provider: describeProviderById(picked.id, settings),
  };
}

/** 单条 LLM 翻译（流式模式）：支持默认 llm 及自定义 llm:<slug> 实例 */
export async function llmTranslateStream(
  text: string,
  opts: TranslateOpts,
  settings: Settings,
  streamOpts: LLMStreamOptions
): Promise<{ text: string; provider: ProviderDesc }> {
  const uiLang = settings?.uiLang;
  const id = settings?.provider || 'llm';
  let rawCfg: unknown = settings?.llm;
  if (isCustomLLMId(id)) {
    const profile = findCustomLLM(id, settings);
    if (!profile) throw new Error(t('errCustomLlmNotFound', { id }, uiLang));
    rawCfg = profile;
  }
  const cfg = validateLLMConfig(rawCfg, 0.2, uiLang);
  const { sys, userMsg } = buildTranslateInput(text, opts);
  const content = await callLLMStream(cfg, sys, userMsg, {
    ...streamOpts,
    errorLabel: `LLM (${cfg.api})`,
    uiLang,
  });
  const trimmed = content.trim();
  if (!trimmed) throw new Error(t('errLlmEmpty', undefined, uiLang));
  return {
    text: trimmed,
    provider: describeProviderById(id, settings),
  };
}

/** 使用已配置的视觉 LLM 识别截图中的文字；无文字时返回空字符串 */
export async function llmOCR(dataUrl: string, settings: Settings): Promise<string> {
  const uiLang = settings?.uiLang;
  if (typeof dataUrl !== 'string' || !dataUrl.trim()) {
    throw new Error(t('errOcrInvalidImage', undefined, uiLang));
  }
  const cfg = validateLLMConfig(pickOCRLLMConfig(settings), 0, uiLang);
  const userContent =
    cfg.api === 'responses'
      ? [
          { type: 'input_image', image_url: dataUrl },
          { type: 'input_text', text: '提取这张图片中的所有文字。' },
        ]
      : [
          { type: 'image_url', image_url: { url: dataUrl } },
          { type: 'text', text: '提取这张图片中的所有文字。' },
        ];
  const content = await callLLM(cfg, OCR_SYSTEM_PROMPT, userContent, `LLM OCR (${cfg.api})`, uiLang);
  const trimmed = content.trim();
  if (!trimmed || trimmed === '""' || trimmed === "''") return '';
  return trimmed;
}

class LLMProvider extends TranslateProvider {
  static override id = 'llm';
  static override label = 'LLM（OpenAI 兼容）';
  static override needsConfig = true;

  async translateBatch(texts: string[], opts: TranslateOpts): Promise<string[]> {
    if (texts.length === 0) return [];
    const cfg = validateLLMConfig(this.config, 0.2, this.uiLang);
    return mapConcurrent(texts, (text) => this.translateOne(text, opts, cfg));
  }

  private async translateOne(
    text: string,
    opts: TranslateOpts,
    cfg: ValidatedLLMConfig
  ): Promise<string> {
    const { sys, userMsg } = buildTranslateInput(text, opts);
    const content = await callLLM(cfg, sys, userMsg, `LLM (${cfg.api})`, this.uiLang);
    const trimmed = content.trim();
    if (!trimmed) throw new Error(t('errLlmEmpty', undefined, this.uiLang));
    return trimmed;
  }
}

// ============================================================
// 签名工具（MD5 / SHA-256 / HMAC-SHA256，零外部依赖）
// ============================================================

const UTF8_ENCODER = new TextEncoder();

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

/** SHA-256 小写十六进制摘要（有道 v3 / 腾讯 TC3 签名用） */
export async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', UTF8_ENCODER.encode(text));
  return bytesToHex(new Uint8Array(buf));
}

async function hmacSha256(key: string | Uint8Array, message: string): Promise<Uint8Array> {
  const keyBytes = typeof key === 'string' ? UTF8_ENCODER.encode(key) : key;
  const keyBuf = keyBytes.buffer.slice(
    keyBytes.byteOffset,
    keyBytes.byteOffset + keyBytes.byteLength
  ) as ArrayBuffer;
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyBuf,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', cryptoKey, UTF8_ENCODER.encode(message));
  return new Uint8Array(sig);
}

/** RFC 1321 标准 UTF-8 MD5（百度翻译 API 签名用） */
export function md5Hex(input: string): string {
  const msg = UTF8_ENCODER.encode(input);
  const bitLen = msg.length * 8;
  const paddedLen = (((msg.length + 8) >> 6) + 1) << 6;
  const buf = new Uint8Array(paddedLen);
  buf.set(msg);
  buf[msg.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, bitLen >>> 0, true);
  view.setUint32(paddedLen - 4, Math.floor(bitLen / 0x100000000) >>> 0, true);

  const shifts = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ];
  const k = new Uint32Array(64);
  for (let i = 0; i < 64; i++) {
    k[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;
  }

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  const m = new Uint32Array(16);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) m[i] = view.getUint32(offset + i * 4, true);
    let A = a0;
    let B = b0;
    let C = c0;
    let D = d0;
    for (let i = 0; i < 64; i++) {
      let F: number;
      let g: number;
      if (i < 16) {
        F = (B & C) | (~B & D);
        g = i;
      } else if (i < 32) {
        F = (D & B) | (~D & C);
        g = (5 * i + 1) & 15;
      } else if (i < 48) {
        F = B ^ C ^ D;
        g = (3 * i + 5) & 15;
      } else {
        F = C ^ (B | ~D);
        g = (7 * i) & 15;
      }
      const sum = (A + F + k[i] + m[g]) >>> 0;
      const s = shifts[i];
      const rot = ((sum << s) | (sum >>> (32 - s))) >>> 0;
      A = D;
      D = C;
      C = B;
      B = (B + rot) >>> 0;
    }
    a0 = (a0 + A) >>> 0;
    b0 = (b0 + B) >>> 0;
    c0 = (c0 + C) >>> 0;
    d0 = (d0 + D) >>> 0;
  }

  const out = new Uint8Array(16);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, a0, true);
  outView.setUint32(4, b0, true);
  outView.setUint32(8, c0, true);
  outView.setUint32(12, d0, true);
  return bytesToHex(out);
}

// ============================================================
// DeepL：官方 API（Free/Pro 原生批量）或自定义 DeepLX 地址
// ============================================================

export function mapDeepLLang(lang: string, isTarget = true, deeplx = false): string {
  const trimmed = (lang || '').trim();
  const lower = trimmed.toLowerCase();
  if (!trimmed || lower === 'auto') return '';
  if (lower === 'zh' || lower === 'zh-cn') {
    if (!isTarget || deeplx) return 'ZH';
    return 'ZH-HANS';
  }
  if (lower === 'zh-tw') return isTarget ? 'ZH-HANT' : 'ZH';
  if (lower === 'en' || lower === 'en-us' || lower === 'en-gb') return 'EN';
  return trimmed.toUpperCase();
}

class DeepLProvider extends TranslateProvider {
  static override id = 'deepl';
  static override label = 'DeepL（API / DeepLX）';
  static override needsConfig = true;

  async translateBatch(texts: string[], { from = 'auto', to = 'zh-CN' }: TranslateOpts): Promise<string[]> {
    if (texts.length === 0) return [];
    const apiKey = typeof this.config.apiKey === 'string' ? this.config.apiKey.trim() : '';
    const customUrl = typeof this.config.baseURL === 'string' ? this.config.baseURL.trim().replace(/\/+$/, '') : '';

    if (!apiKey && !customUrl) {
      throw new Error(t('errDeeplNoConfig', undefined, this.uiLang));
    }

    // 自定义地址且非 /v2/translate 视为 DeepLX 协议（逐条并发）
    if (customUrl && !customUrl.endsWith('/v2/translate')) {
      const src = mapDeepLLang(from, false, true) || 'auto';
      const dst = mapDeepLLang(to, true, true) || 'ZH';
      return mapConcurrent(texts, async (text) => {
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
        const res = await fetchWithTimeout(
          customUrl,
          {
            method: 'POST',
            headers,
            body: JSON.stringify({ text, source_lang: src, target_lang: dst }),
          },
          REQUEST_TIMEOUT_MS,
          this.uiLang
        );
        if (!res.ok) await throwHttpError(res, 'DeepLX', this.uiLang);
        const data = (await res.json()) as {
          code?: number;
          data?: string;
          message?: string;
          translations?: Array<{ text?: string }>;
        };
        if (typeof data.data === 'string' && data.data) return data.data;
        if (data.translations?.[0]?.text) return data.translations[0].text;
        throw new Error(
          t('errDeeplxFail', { detail: data.message || t('panelCardEmpty', undefined, this.uiLang) }, this.uiLang)
        );
      });
    }

    // 官方 DeepL v2 原生批量接口
    const url =
      customUrl ||
      (apiKey.endsWith(':fx')
        ? 'https://api-free.deepl.com/v2/translate'
        : 'https://api.deepl.com/v2/translate');
    const src = mapDeepLLang(from, false, false);
    const dst = mapDeepLLang(to, true, false) || 'ZH-HANS';
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `DeepL-Auth-Key ${apiKey}`;
    const payload: Record<string, unknown> = { text: texts, target_lang: dst };
    if (src) payload.source_lang = src;

    const res = await fetchWithTimeout(
      url,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      },
      REQUEST_TIMEOUT_MS,
      this.uiLang
    );
    if (!res.ok) await throwHttpError(res, 'DeepL', this.uiLang);
    const data = (await res.json()) as { translations?: Array<{ text?: string }> };
    if (!Array.isArray(data.translations) || data.translations.length !== texts.length) {
      throw new Error(t('errDeeplCount', undefined, this.uiLang));
    }
    return data.translations.map((t) => t.text ?? '');
  }
}

// ============================================================
// 有道翻译（智云 API v3，SHA-256 签名）
// ============================================================

export function mapYoudaoLang(lang: string): string {
  const trimmed = (lang || '').trim();
  const lower = trimmed.toLowerCase();
  if (!trimmed || lower === 'auto') return 'auto';
  if (lower === 'zh' || lower === 'zh-cn') return 'zh-CHS';
  if (lower === 'zh-tw') return 'zh-CHT';
  return trimmed;
}

function truncateYoudaoInput(q: string): string {
  return q.length <= 20 ? q : q.slice(0, 10) + q.length + q.slice(-10);
}

class YoudaoProvider extends TranslateProvider {
  static override id = 'youdao';
  static override label = '有道翻译（智云 API）';
  static override needsConfig = true;

  async translateBatch(texts: string[], { from = 'auto', to = 'zh-CN' }: TranslateOpts): Promise<string[]> {
    if (texts.length === 0) return [];
    const appKey = typeof this.config.appKey === 'string' ? this.config.appKey.trim() : '';
    const appSecret = typeof this.config.appSecret === 'string' ? this.config.appSecret.trim() : '';
    if (!appKey || !appSecret) {
      throw new Error(t('errYoudaoNoConfig', undefined, this.uiLang));
    }
    const src = mapYoudaoLang(from);
    const dst = mapYoudaoLang(to);
    return mapConcurrent(
      texts,
      async (q) => {
        const curtime = Math.floor(Date.now() / 1000).toString();
        const salt =
          typeof crypto.randomUUID === 'function'
            ? crypto.randomUUID()
            : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
        const sign = await sha256Hex(appKey + truncateYoudaoInput(q) + salt + curtime + appSecret);
        const body = new URLSearchParams({
          q,
          from: src,
          to: dst,
          appKey,
          salt,
          sign,
          signType: 'v3',
          curtime,
        });
        const res = await fetchWithTimeout(
          'https://openapi.youdao.com/api',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
            body: body.toString(),
          },
          REQUEST_TIMEOUT_MS,
          this.uiLang
        );
        if (!res.ok) await throwHttpError(res, 'Youdao', this.uiLang);
        const data = (await res.json()) as { errorCode?: string; translation?: string[] };
        if (data.errorCode !== '0') {
          throw new Error(t('errYoudaoCode', { code: data.errorCode || '?' }, this.uiLang));
        }
        const out = Array.isArray(data.translation) ? data.translation.join('\n') : '';
        if (!out) throw new Error(t('errYoudaoEmpty', undefined, this.uiLang));
        return out;
      },
      3
    );
  }
}

// ============================================================
// 百度翻译（开放平台通用文本 API，MD5 签名）
// ============================================================

export function mapBaiduLang(lang: string): string {
  const trimmed = (lang || '').trim();
  const lower = trimmed.toLowerCase();
  if (!trimmed || lower === 'auto') return 'auto';
  if (lower === 'zh' || lower === 'zh-cn') return 'zh';
  if (lower === 'zh-tw') return 'cht';
  if (lower === 'ja') return 'jp';
  if (lower === 'ko') return 'kor';
  if (lower === 'fr') return 'fra';
  if (lower === 'es') return 'spa';
  return trimmed;
}

class BaiduProvider extends TranslateProvider {
  static override id = 'baidu';
  static override label = '百度翻译（开放平台）';
  static override needsConfig = true;

  async translateBatch(texts: string[], { from = 'auto', to = 'zh-CN' }: TranslateOpts): Promise<string[]> {
    if (texts.length === 0) return [];
    const appId = typeof this.config.appId === 'string' ? this.config.appId.trim() : '';
    const secretKey = typeof this.config.secretKey === 'string' ? this.config.secretKey.trim() : '';
    if (!appId || !secretKey) {
      throw new Error(t('errBaiduNoConfig', undefined, this.uiLang));
    }
    const src = mapBaiduLang(from);
    const dst = mapBaiduLang(to);
    return mapConcurrent(
      texts,
      async (q) => {
        const salt = `${Date.now()}${Math.floor(Math.random() * 10000)}`;
        const sign = md5Hex(appId + q + salt + secretKey);
        const body = new URLSearchParams({
          q,
          from: src,
          to: dst,
          appid: appId,
          salt,
          sign,
        });
        const res = await fetchWithTimeout(
          'https://fanyi-api.baidu.com/api/trans/vip/translate',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
            body: body.toString(),
          },
          REQUEST_TIMEOUT_MS,
          this.uiLang
        );
        if (!res.ok) await throwHttpError(res, 'Baidu', this.uiLang);
        const data = (await res.json()) as {
          error_code?: string;
          error_msg?: string;
          trans_result?: Array<{ src?: string; dst?: string }>;
        };
        if (data.error_code) {
          throw new Error(
            t('errBaiduCode', { code: data.error_code, detail: data.error_msg || '' }, this.uiLang)
          );
        }
        const out = Array.isArray(data.trans_result)
          ? data.trans_result.map((x) => x.dst ?? '').join('\n')
          : '';
        if (!out) throw new Error(t('errBaiduEmpty', undefined, this.uiLang));
        return out;
      },
      2
    );
  }
}

// ============================================================
// 腾讯翻译君（腾讯云 TMT API v3，TC3-HMAC-SHA256 原生批量）
// ============================================================

export function mapTencentLang(lang: string): string {
  const trimmed = (lang || '').trim();
  const lower = trimmed.toLowerCase();
  if (!trimmed || lower === 'auto') return 'auto';
  if (lower === 'zh' || lower === 'zh-cn') return 'zh';
  if (lower === 'zh-tw') return 'zh-TW';
  return trimmed;
}

const TENCENT_BATCH_MAX_CHARS = 1800;

class TencentProvider extends TranslateProvider {
  static override id = 'tencent';
  static override label = '腾讯翻译君（TMT）';
  static override needsConfig = true;

  async translateBatch(texts: string[], { from = 'auto', to = 'zh-CN' }: TranslateOpts): Promise<string[]> {
    if (texts.length === 0) return [];
    const secretId = typeof this.config.secretId === 'string' ? this.config.secretId.trim() : '';
    const secretKey = typeof this.config.secretKey === 'string' ? this.config.secretKey.trim() : '';
    const region =
      typeof this.config.region === 'string' && this.config.region.trim()
        ? this.config.region.trim()
        : 'ap-beijing';
    if (!secretId || !secretKey) {
      throw new Error(t('errTencentNoConfig', undefined, this.uiLang));
    }

    const src = mapTencentLang(from) || 'auto';
    const dst = mapTencentLang(to) || 'zh';

    // TMT TextTranslateBatch 单次总字符上限 2000，这里按 1800 自动分批
    const chunks: string[][] = [];
    let cur: string[] = [];
    let chars = 0;
    for (const t of texts) {
      if (cur.length > 0 && chars + t.length > TENCENT_BATCH_MAX_CHARS) {
        chunks.push(cur);
        cur = [];
        chars = 0;
      }
      cur.push(t);
      chars += t.length;
    }
    if (cur.length > 0) chunks.push(cur);

    const out: string[] = [];
    for (const chunk of chunks) {
      const part = await this.requestChunk(chunk, src, dst, secretId, secretKey, region);
      out.push(...part);
    }
    return out;
  }

  private async requestChunk(
    sourceList: string[],
    source: string,
    target: string,
    secretId: string,
    secretKey: string,
    region: string
  ): Promise<string[]> {
    const host = 'tmt.tencentcloudapi.com';
    const service = 'tmt';
    const contentType = 'application/json; charset=utf-8';
    const payload = JSON.stringify({
      Source: source,
      Target: target,
      ProjectId: 0,
      SourceTextList: sourceList,
    });
    const timestamp = Math.floor(Date.now() / 1000);
    const date = new Date(timestamp * 1000).toISOString().slice(0, 10);

    const hashedPayload = await sha256Hex(payload);
    const canonicalHeaders = `content-type:${contentType}\nhost:${host}\n`;
    const signedHeaders = 'content-type;host';
    const canonicalRequest = `POST\n/\n\n${canonicalHeaders}\n${signedHeaders}\n${hashedPayload}`;

    const credentialScope = `${date}/${service}/tc3_request`;
    const stringToSign =
      `TC3-HMAC-SHA256\n${timestamp}\n${credentialScope}\n${await sha256Hex(canonicalRequest)}`;

    const secretDate = await hmacSha256(`TC3${secretKey}`, date);
    const secretService = await hmacSha256(secretDate, service);
    const secretSigning = await hmacSha256(secretService, 'tc3_request');
    const signature = bytesToHex(await hmacSha256(secretSigning, stringToSign));

    const authorization =
      `TC3-HMAC-SHA256 Credential=${secretId}/${credentialScope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const res = await fetchWithTimeout(
      `https://${host}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': contentType,
          Authorization: authorization,
          'X-TC-Action': 'TextTranslateBatch',
          'X-TC-Version': '2018-03-21',
          'X-TC-Region': region,
          'X-TC-Timestamp': String(timestamp),
        },
        body: payload,
      },
      REQUEST_TIMEOUT_MS,
      this.uiLang
    );
    if (!res.ok) await throwHttpError(res, 'Tencent TMT', this.uiLang);
    const data = (await res.json()) as {
      Response?: {
        TargetTextList?: string[];
        Error?: { Code?: string; Message?: string };
      };
    };
    if (data.Response?.Error) {
      const err = data.Response.Error;
      throw new Error(
        t('errTencentCode', { code: err.Code || 'Error', detail: err.Message || '' }, this.uiLang)
      );
    }
    const list = data.Response?.TargetTextList;
    if (!Array.isArray(list) || list.length !== sourceList.length) {
      throw new Error(t('errTencentCount', undefined, this.uiLang));
    }
    return list;
  }
}

// ============================================================
// 注册表与对外接口（支持内置服务 + 多个自定义 LLM 实例）
// ============================================================

export function isCustomLLMId(id: string): boolean {
  return typeof id === 'string' && id.startsWith('llm:') && id.length > 4;
}

export function findCustomLLM(id: string, settings?: Settings): CustomLLMProfile | undefined {
  if (!isCustomLLMId(id) || !Array.isArray(settings?.customLLMs)) return undefined;
  return settings!.customLLMs!.find((c) => c && c.id === id);
}

interface ProviderCtor {
  /** 注册用 id（settings.provider 的取值） */
  id: string;
  /** 设置页展示名 */
  label: string;
  /** true 时设置页展开该服务的配置块 */
  needsConfig: boolean;
  new (config?: Record<string, any>, uiLang?: UILang): TranslateProvider;
}

const PROVIDERS: Record<string, ProviderCtor> = {
  [GoogleProvider.id]: GoogleProvider,
  [BingProvider.id]: BingProvider,
  [MyMemoryProvider.id]: MyMemoryProvider,
  [DeepLProvider.id]: DeepLProvider,
  [YoudaoProvider.id]: YoudaoProvider,
  [BaiduProvider.id]: BaiduProvider,
  [TencentProvider.id]: TencentProvider,
  [LLMProvider.id]: LLMProvider,
  [MockProvider.id]: MockProvider,
};

/** 列出所有可用服务（含内置服务 + settings.customLLMs 自定义 LLM 实例） */
export function listProviders(settings?: Settings): ProviderMeta[] {
  const uiLang = settings?.uiLang;
  const builtIn: ProviderMeta[] = Object.values(PROVIDERS)
    .filter((C) => C.id !== MockProvider.id)
    .map((C) => ({
      id: C.id,
      label: providerLabel(C.id, C.label, uiLang),
      needsConfig: C.needsConfig,
    }));

  const custom: ProviderMeta[] = Array.isArray(settings?.customLLMs)
    ? settings!.customLLMs!
        .filter((c) => c && isCustomLLMId(c.id))
        .map((c) => ({
          id: c.id,
          label: (c.name || '').trim() || (c.model || '').trim() || t('provCustomDefault', undefined, uiLang),
          needsConfig: true,
          customLLM: true,
        }))
    : [];

  return [
    ...builtIn,
    ...custom,
    {
      id: MockProvider.id,
      label: providerLabel(MockProvider.id, MockProvider.label, uiLang),
      needsConfig: MockProvider.needsConfig,
    },
  ];
}

/** 按设置构造 provider 实例；支持内置服务及自定义 LLM (`llm:<slug>`) */
export function createProvider(
  settings: Settings = { to: 'zh-CN', provider: 'google', autoPopup: true, hotkey: { ctrl: false, alt: true, shift: false, key: 'T' } }
): TranslateProvider {
  const id = settings.provider || 'google';
  const uiLang = settings.uiLang;
  if (isCustomLLMId(id)) {
    const profile = findCustomLLM(id, settings);
    if (!profile) throw new Error(t('errCustomLlmNotFound', { id }, uiLang));
    return new LLMProvider(profile, uiLang);
  }
  const Cls = PROVIDERS[id];
  if (!Cls) throw new Error(t('errUnknownProvider', { id }, uiLang));
  return new Cls((settings[id] as Record<string, any>) || {}, uiLang);
}

/**
 * 核心异步接口（整个扩展唯一的翻译入口）。
 * 契约：texts 非空且已 trim，单次 ≤50 条 / ≤4000 字符；
 * 返回 Promise<string[]>，与 texts 等长、顺序一一对应。
 */
export async function translateBatch(
  texts: string[],
  opts: TranslateOpts = {},
  settings: Settings = { to: 'zh-CN', provider: 'google', autoPopup: true, hotkey: { ctrl: false, alt: true, shift: false, key: 'T' } }
): Promise<string[]> {
  if (!Array.isArray(texts) || texts.length === 0) return [];
  return createProvider(settings).translateBatch(texts, { from: 'auto', ...opts });
}

/** 供设置页展示的当前后端描述 */
export function describeProvider(settings: Settings): ProviderDesc {
  return describeProviderById(settings.provider || 'google', settings);
}

/**
 * 按服务 id 生成展示描述（多服务对照用）：不依赖 settings.provider，
 * 便于为「非主服务」与自定义 LLM 拿到正确的本地化展示名。
 */
export function describeProviderById(
  id: string,
  settings: Settings = { to: 'zh-CN', provider: 'google', autoPopup: true, hotkey: { ctrl: false, alt: true, shift: false, key: 'T' } }
): ProviderDesc {
  const uiLang = settings.uiLang;
  const isEn = resolveUILang(uiLang) === 'en';
  const wrapApi = (apiName: string): string => (isEn ? ` (${apiName})` : `（${apiName}）`);

  if (isCustomLLMId(id)) {
    const profile = findCustomLLM(id, settings);
    if (!profile) return { name: t('provUnknownLlm', { id }, uiLang), mock: false, id };
    const title = (profile.name || '').trim() || t('provCustomDefault', undefined, uiLang);
    const model = (profile.model || '').trim() || t('provNoModel', undefined, uiLang);
    const apiName = profile.api === 'responses' ? 'Responses API' : 'Chat Completions';
    return { name: `${title} · ${model}${wrapApi(apiName)}`, mock: false, id };
  }
  const Cls = PROVIDERS[id];
  if (!Cls) return { name: t('provUnknown', { id }, uiLang), mock: false, id };
  const mock = id === 'mock';
  let name = providerLabel(id, Cls.label, uiLang);
  if (id === 'llm') {
    const llm: Partial<NonNullable<Settings['llm']>> = settings.llm || {};
    const apiName = llm.api === 'responses' ? 'Responses API' : 'Chat Completions';
    name += ` · ${llm.model || t('provNoModel', undefined, uiLang)}${wrapApi(apiName)}`;
  }
  return { name, mock, id };
}
