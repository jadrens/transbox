// ============================================================
// TransBox 译盒 - 后台 Service Worker
// 职责：快捷键分发、翻译接口调用（provider 注册表见 src/provider/）、生词存储、
//       翻译结果缓存（LRU + TTL）、自动回退、右键菜单
//       消息协议以 src/types.ts 顶部的「消息清单」为准（冻结契约）
// ============================================================

import {
  translateBatch,
  describeProvider,
  describeProviderById,
  listProviders,
  llmOCR,
  llmAsk,
  llmAskStream,
  llmTranslateStream,
  isCustomLLMId,
  findCustomLLM,
} from './provider/translate-provider';
import { BACKUP_FORMAT, BACKUP_VERSION, CACHE_MAX, MAX_WORDS, isBackup } from './backup';
import type { Backup, BackupData, CacheEntry } from './backup';
import { t } from './i18n';
import { DEFAULT_AI_PROMPTS, STREAM_PORT_NAME, resolveTargetLang } from './types';
import type { TranslateOpts } from './provider/translate-provider';
import type {
  Settings,
  StoredWord,
  WordItem,
  ProviderDesc,
  LLMConfig,
  CustomLLMProfile,
  AIQuickPrompt,
  DeepLConfig,
  YoudaoConfig,
  BaiduConfig,
  TencentConfig,
  HotkeyConfig,
  ThemeMode,
  UILang,
  SimpleResponse,
  SettingsResponse,
  TranslateResponse,
  TranslateMultiResponse,
  MultiProviderResult,
  ImportResponse,
  OCRResponse,
  AskAIResponse,
  StreamServerEvent,
} from './types';

// ============================================================
// 默认配置与常量
// ============================================================

// 快捷键默认值（旧版本存储缺字段时逐项合并）：松开 Alt+T 触发
const DEFAULT_HOTKEY: HotkeyConfig = { ctrl: false, alt: true, shift: false, key: 'T' };

const DEFAULT_LLM: LLMConfig = {
  baseURL: 'https://api.openai.com/v1',
  apiKey: '',
  model: 'gpt-4o-mini',
  api: 'chat-completions', // 'chat-completions' | 'responses'
  temperature: 0.2,
};

function cloneDefaultAIPrompts(): AIQuickPrompt[] {
  return DEFAULT_AI_PROMPTS.map((p) => ({
    ...p,
    hotkey: { ...p.hotkey, codes: p.hotkey.codes ? [...p.hotkey.codes] : [] },
  }));
}

const DEFAULT_DEEPL: DeepLConfig = { apiKey: '', baseURL: '' };
const DEFAULT_YOUDAO: YoudaoConfig = { appKey: '', appSecret: '' };
const DEFAULT_BAIDU: BaiduConfig = { appId: '', secretKey: '' };
const DEFAULT_TENCENT: TencentConfig = { secretId: '', secretKey: '', region: 'ap-beijing' };

/**
 * 顶层默认值集中在一处。用具体形状（而非直接标注 Settings）保存，
 * 是为了读取时字段都是「必填、类型明确」，不受 Settings 的
 * `[providerId: string]: unknown` 索引签名 / 可选字段干扰。
 */
const DEFAULT_FIELDS = {
  to: 'zh-CN',
  provider: 'google', // 'google' | 'bing' | 'mymemory' | 'deepl' | 'youdao' | 'baidu' | 'tencent' | 'llm' | 'llm:*' | 'mock'
  autoPopup: true, // 划词后自动弹出翻译框
  autoCloseOnLeave: false, // 鼠标离开悬浮框后自动关闭
  autoCloseDelayMs: 500, // 鼠标离开后延迟关闭毫秒数（默认 0.5s）
  autoFallback: true, // 主服务失败时自动回退到备用服务
  fallbackProvider: 'bing',
  tts: true, // 0.7.0：默认开启朗读按钮（支持原文 / 译文 / 多卡片朗读）
  bilingual: false, // 整页翻译双语对照
  theme: 'auto' as ThemeMode,
  uiLang: 'auto' as UILang, // 0.8.0：界面语言（auto | zh-CN | en）
  llmStream: true, // LLM 流式输出（翻译与一键提问逐字显示）
  multiEnabled: false, // 多服务并发显示（勾选 >= 2 个服务时自动为 true）
  multiProviders: [] as string[], // 勾选并发显示的服务 id 列表（有序）
  providerOrder: [] as string[], // 0.7.0：服务列表自定义排序
  hotkey: DEFAULT_HOTKEY,
  aiPrompts: cloneDefaultAIPrompts(),
  llm: DEFAULT_LLM,
  customLLMs: [] as CustomLLMProfile[],
  deepl: DEFAULT_DEEPL,
  youdao: DEFAULT_YOUDAO,
  baidu: DEFAULT_BAIDU,
  tencent: DEFAULT_TENCENT,
};

const DEFAULT_SETTINGS: Settings = { ...DEFAULT_FIELDS };

/** onMessage 的入参：字段松散，取值时逐项校验 */
type Message = Record<string, any> | undefined;

// 批量翻译的上限（接口契约见 PROVIDER.md）
const MAX_BATCH_ITEMS = 50;
const MAX_BATCH_CHARS = 4000;

// ---------------- 小工具：安全取值 / 错误信息 ----------------

function asRecord(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

/** 字符串原样取（允许空串，如 hotkey.key = '' 表示「仅修饰键」） */
function strOr(v: unknown, fallback: string): string {
  return typeof v === 'string' ? v : fallback;
}

/** 非空字符串才取，否则回落默认 */
function nonEmptyStr(v: unknown, fallback: string): string {
  return typeof v === 'string' && v.trim() ? v : fallback;
}

function boolOr(v: unknown, fallback: boolean): boolean {
  return typeof v === 'boolean' ? v : fallback;
}

function numberOr(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function pickTheme(v: unknown, fallback: ThemeMode): ThemeMode {
  return v === 'auto' || v === 'light' || v === 'dark' ? v : fallback;
}

function pickUILang(v: unknown, fallback: UILang): UILang {
  return v === 'auto' || v === 'zh-CN' || v === 'en' ? v : fallback;
}

function pickApi(v: unknown, fallback: LLMConfig['api']): LLMConfig['api'] {
  return v === 'chat-completions' || v === 'responses' ? v : fallback;
}

let cachedUiLang: UILang = 'auto';

function errMsg(e: unknown, uiLang: UILang = cachedUiLang): string {
  return (e instanceof Error ? e.message : String(e)) || t('unknownError', undefined, uiLang);
}

// ============================================================
// 设置
// ============================================================

/**
 * 读取设置并补齐缺省值。
 * - 先整体浅复制，保留 settings.<providerId> 等服务自定义配置块（provider 会读取）；
 * - 再逐项显式补齐顶层字段（旧版本存储缺字段时填默认），避免索引签名把类型吞成 unknown；
 * - 对 hotkey / llm 两个嵌套对象做深合并。
 */
async function getSettings(): Promise<Settings> {
  const { settings } = (await chrome.storage.local.get('settings')) as {
    settings?: Record<string, unknown> | null;
  };
  const merged = normalizeSettings(settings || {});
  cachedUiLang = merged.uiLang ?? 'auto';
  return merged;
}

function normalizeSettings(s: Record<string, unknown>): Settings {
  // 保留服务配置块等额外键
  const merged = { ...s } as Settings;

  // ---- 顶层字段逐项补齐（显式列出，勿改成整体 spread）----
  merged.to = nonEmptyStr(s.to, DEFAULT_FIELDS.to);
  merged.provider = nonEmptyStr(s.provider, DEFAULT_FIELDS.provider);
  merged.autoPopup = boolOr(s.autoPopup, DEFAULT_FIELDS.autoPopup);
  merged.autoCloseOnLeave = boolOr(s.autoCloseOnLeave, DEFAULT_FIELDS.autoCloseOnLeave);
  const rawDelay = numberOr(s.autoCloseDelayMs, DEFAULT_FIELDS.autoCloseDelayMs);
  merged.autoCloseDelayMs = Math.min(10000, Math.max(100, Math.round(rawDelay)));
  merged.autoFallback = boolOr(s.autoFallback, DEFAULT_FIELDS.autoFallback);
  merged.fallbackProvider = nonEmptyStr(s.fallbackProvider, DEFAULT_FIELDS.fallbackProvider);
  merged.tts = boolOr(s.tts, DEFAULT_FIELDS.tts);
  merged.bilingual = boolOr(s.bilingual, DEFAULT_FIELDS.bilingual);
  merged.theme = pickTheme(s.theme, DEFAULT_FIELDS.theme);
  merged.uiLang = pickUILang(s.uiLang, DEFAULT_FIELDS.uiLang);
  merged.llmStream = boolOr(s.llmStream, DEFAULT_FIELDS.llmStream);
  // 0.5.0 / 0.7.0：统一服务列表与多服务并发显示
  merged.multiEnabled = boolOr(s.multiEnabled, DEFAULT_FIELDS.multiEnabled);
  merged.multiProviders = Array.isArray(s.multiProviders)
    ? [...new Set(s.multiProviders.filter((p): p is string => typeof p === 'string' && !!p))]
    : [];
  merged.providerOrder = Array.isArray(s.providerOrder)
    ? [...new Set(s.providerOrder.filter((p): p is string => typeof p === 'string' && !!p))]
    : [];

  // ---- 嵌套对象深合并 ----
  const hk = asRecord(s.hotkey);
  merged.hotkey = {
    ctrl: boolOr(hk.ctrl, DEFAULT_HOTKEY.ctrl),
    alt: boolOr(hk.alt, DEFAULT_HOTKEY.alt),
    shift: boolOr(hk.shift, DEFAULT_HOTKEY.shift),
    // 0.4.0：录制式热键新增 Win/Cmd(meta) 与任意键 codes[]，
    // 必须逐字段保留，否则用户录的组合会被静默丢弃。
    meta: boolOr(hk.meta, DEFAULT_HOTKEY.meta ?? false),
    key: strOr(hk.key, DEFAULT_HOTKEY.key),
    codes: Array.isArray(hk.codes)
      ? hk.codes.filter((c): c is string => typeof c === 'string')
      : [],
  } satisfies HotkeyConfig;

  if (Array.isArray(s.aiPrompts)) {
    const seenAi = new Set<string>();
    merged.aiPrompts = [];
    for (const item of s.aiPrompts) {
      const rec = asRecord(item);
      const id = strOr(rec.id, '').trim();
      if (!id || seenAi.has(id)) continue;
      seenAi.add(id);
      const ahk = asRecord(rec.hotkey);
      merged.aiPrompts.push({
        id,
        name: strOr(rec.name, '').trim() || id,
        prompt: strOr(rec.prompt, ''),
        hotkey: {
          ctrl: boolOr(ahk.ctrl, false),
          alt: boolOr(ahk.alt, false),
          shift: boolOr(ahk.shift, false),
          meta: boolOr(ahk.meta, false),
          key: strOr(ahk.key, ''),
          codes: Array.isArray(ahk.codes)
            ? ahk.codes.filter((c): c is string => typeof c === 'string')
            : [],
        },
        enabled: boolOr(rec.enabled, true),
        provider: strOr(rec.provider, '').trim(),
      });
    }
  } else {
    merged.aiPrompts = cloneDefaultAIPrompts();
  }

  const llm = asRecord(s.llm);
  merged.llm = {
    baseURL: nonEmptyStr(llm.baseURL, DEFAULT_LLM.baseURL),
    apiKey: strOr(llm.apiKey, DEFAULT_LLM.apiKey),
    model: nonEmptyStr(llm.model, DEFAULT_LLM.model),
    api: pickApi(llm.api, DEFAULT_LLM.api),
    temperature: numberOr(llm.temperature, DEFAULT_LLM.temperature),
  } satisfies LLMConfig;

  const rawCustomLLMs = Array.isArray(s.customLLMs) ? s.customLLMs : [];
  const seenCustom = new Set<string>();
  merged.customLLMs = [];
  for (const item of rawCustomLLMs) {
    const rec = asRecord(item);
    const id = strOr(rec.id, '').trim();
    if (!isCustomLLMId(id) || seenCustom.has(id)) continue;
    seenCustom.add(id);
    merged.customLLMs.push({
      id,
      name: strOr(rec.name, '').trim() || t('provCustomDefault', undefined, merged.uiLang),
      baseURL: nonEmptyStr(rec.baseURL, DEFAULT_LLM.baseURL),
      apiKey: strOr(rec.apiKey, ''),
      model: strOr(rec.model, ''),
      api: pickApi(rec.api, DEFAULT_LLM.api),
      temperature: numberOr(rec.temperature, DEFAULT_LLM.temperature),
    });
  }

  const deepl = asRecord(s.deepl);
  merged.deepl = {
    apiKey: strOr(deepl.apiKey, DEFAULT_DEEPL.apiKey),
    baseURL: strOr(deepl.baseURL, DEFAULT_DEEPL.baseURL),
  } satisfies DeepLConfig;

  const youdao = asRecord(s.youdao);
  merged.youdao = {
    appKey: strOr(youdao.appKey, DEFAULT_YOUDAO.appKey),
    appSecret: strOr(youdao.appSecret, DEFAULT_YOUDAO.appSecret),
  } satisfies YoudaoConfig;

  const baidu = asRecord(s.baidu);
  merged.baidu = {
    appId: strOr(baidu.appId, DEFAULT_BAIDU.appId),
    secretKey: strOr(baidu.secretKey, DEFAULT_BAIDU.secretKey),
  } satisfies BaiduConfig;

  const tencent = asRecord(s.tencent);
  merged.tencent = {
    secretId: strOr(tencent.secretId, DEFAULT_TENCENT.secretId),
    secretKey: strOr(tencent.secretKey, DEFAULT_TENCENT.secretKey),
    region: nonEmptyStr(tencent.region, DEFAULT_TENCENT.region),
  } satisfies TencentConfig;

  return merged;
}

// ============================================================
// 翻译结果缓存（LRU + TTL）
//
//   内存对象 cacheMap 在首次访问时从 storage 懒加载一次；之后读写都在内存。
//   所有持久化写入接到模块级 Promise 链 cacheChain 上串行执行，避免
//   Service Worker 在 await 之间穿插其它消息导致「读-改-写」互相覆盖。
//   t 为写入时间戳：超过 CACHE_TTL 视为过期，超过 CACHE_MAX 时按 t 升序淘汰最旧。
// ============================================================

const CACHE_KEY = 'transboxCache';
const CACHE_TTL = 7 * 24 * 60 * 60 * 1000; // 7 天
type CacheStore = BackupData['transboxCache'];

let cacheMap: Record<string, CacheEntry> | null = null; // null = 尚未从 storage 加载
let cacheLoad: Promise<Record<string, CacheEntry>> | null = null;
let cacheChain: Promise<void> = Promise.resolve();

/** 容量上限：按 t 升序淘汰最旧的条目 */
function enforceLimit(m: Record<string, CacheEntry>): Record<string, CacheEntry> {
  const keys = Object.keys(m);
  if (keys.length <= CACHE_MAX) return m;
  keys.sort((a, b) => m[a].t - m[b].t);
  for (const k of keys.slice(0, keys.length - CACHE_MAX)) delete m[k];
  return m;
}

/** 从 storage 加载一次；顺带丢弃过期 / 旧版 / 损坏结构的条目 */
async function loadCache(): Promise<Record<string, CacheEntry>> {
  const { transboxCache } = (await chrome.storage.local.get(CACHE_KEY)) as {
    transboxCache?: CacheStore | null;
  };
  const raw = (transboxCache?.entries ?? {}) as Record<string, unknown>;
  return currentCacheEntries(raw);
}

function currentCacheEntries(raw: Record<string, unknown>): Record<string, CacheEntry> {
  const out: Record<string, CacheEntry> = Object.create(null);
  const now = Date.now();
  for (const [k, e] of Object.entries(raw)) {
    const entry = e as Partial<CacheEntry> | null;
    if (!k.includes('|') || !entry || !Array.isArray(entry.v) ||
      typeof entry.t !== 'number' || !Number.isFinite(entry.t) || entry.t < 0) continue;
    if (now - entry.t >= CACHE_TTL) continue;
    if (!(entry.v as unknown[]).every((x) => typeof x === 'string')) continue;
    out[k] = { v: (entry.v as string[]).slice(), t: entry.t };
  }
  return enforceLimit(out);
}

/** 懒加载：并发的首次访问共用同一个 Promise，保证只读一次 */
function ensureCache(): Promise<Record<string, CacheEntry>> {
  if (cacheMap) return Promise.resolve(cacheMap);
  if (!cacheLoad) {
    cacheLoad = loadCache()
      .then((m) => {
        cacheMap = m;
        return m;
      })
      .catch((e) => {
        // 读失败时退化为纯内存缓存，不阻塞翻译；下次仍可重试
        console.warn('[TransBox] 缓存读取失败：', e);
        cacheLoad = null;
        cacheMap = {};
        return cacheMap;
      });
  }
  return cacheLoad;
}

let cachePersistTimer: ReturnType<typeof setTimeout> | undefined;

/** 把当前内存快照排队写入 storage（永远 resolve，不毒化链） */
function persistCache(m: Record<string, CacheEntry>): Promise<void> {
  cacheChain = cacheChain
    .then(() => {
      if (m !== cacheMap || typeof chrome === 'undefined' || !chrome?.storage?.local) return;
      return chrome.storage.local.set({ [CACHE_KEY]: { entries: { ...m } } satisfies CacheStore });
    })
    .catch((e) => {
      console.warn('[TransBox] 缓存持久化失败：', e);
    });
  return cacheChain;
}

/** 250ms 防抖落盘：缓存更新先在内存即时生效，避免连续命中或并发写重复序列化整表 */
function schedulePersistCache(m: Record<string, CacheEntry>): void {
  if (cachePersistTimer !== undefined) clearTimeout(cachePersistTimer);
  cachePersistTimer = setTimeout(() => {
    cachePersistTimer = undefined;
    void persistCache(m);
  }, 250);
  (cachePersistTimer as { unref?: () => void }).unref?.();
}

async function readCache(key: string): Promise<string[] | null> {
  const m = await ensureCache();
  const e = m[key];
  if (!e) return null;
  const now = Date.now();
  if (now - e.t >= CACHE_TTL) {
    delete m[key];
    schedulePersistCache(m); // 过期条目延迟从 storage 移除
    return null;
  }
  // True LRU：命中时刷新访问时间戳，降低高频词条被容量淘汰的概率
  e.t = now;
  schedulePersistCache(m);
  return e.v.slice();
}

async function writeCache(key: string, v: string[]): Promise<void> {
  try {
    const m = await ensureCache();
    m[key] = { v: v.slice(), t: Date.now() };
    enforceLimit(m);
    schedulePersistCache(m);
  } catch (e) {
    console.warn('[TransBox] 写缓存失败：', e);
  }
}

/** 清空内存与 storage，返回清掉的条目数 */
async function clearCache(): Promise<number> {
  let count = 0;
  cacheChain = cacheChain
    .then(async () => {
      const m = await ensureCache();
      count = Object.keys(m).length;
      cacheMap = Object.create(null);
      if (typeof chrome === 'undefined' || !chrome?.storage?.local) return;
      return chrome.storage.local.remove(CACHE_KEY);
    })
    .catch((e) => {
      console.warn('[TransBox] 清空缓存失败：', e);
    });
  await cacheChain;
  return count;
}

/** 生成缓存 key 的服务标识：LLM（含自定义实例）与自定义 DeepLX 需区分端点/模型，避免切换配置后误命中旧缓存 */
function providerCacheTag(id: string, s: Settings): string {
  if (id === 'llm') {
    return `llm:${s.llm?.baseURL || ''}:${s.llm?.model || ''}:${s.llm?.api || 'chat-completions'}`;
  }
  if (isCustomLLMId(id)) {
    const c = findCustomLLM(id, s);
    return `${id}:${c?.baseURL || ''}:${c?.model || ''}:${c?.api || 'chat-completions'}`;
  }
  if (id === 'deepl' && s.deepl?.baseURL) {
    return `deepl:${s.deepl.baseURL}`;
  }
  return id;
}

/** 缓存 key：providerTag | to | from | 全部文本（已 trim）[|ctx:上下文] */
function cacheKey(
  provider: string,
  to: string,
  from: string,
  texts: string[],
  context = ''
): string {
  const base = provider + '|' + to + '|' + from + '|' + texts.join('\u0001');
  return context ? base + '|ctx:' + context : base;
}

// ============================================================
// 生词收藏
// ============================================================

// 串行化所有生词写操作，防止并发 addWord / removeWord / clearWords / importWords 互相覆盖
let wordsChain: Promise<void> = Promise.resolve();

/** 在串行队列中执行生词写操作（单次失败不会毒化后续队列） */
function withWordsLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = wordsChain.then(fn);
  wordsChain = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

async function listWords(): Promise<StoredWord[]> {
  const { words = [] } = (await chrome.storage.local.get('words')) as { words?: StoredWord[] };
  return words;
}

/** 归一化一条生词：过滤非对象、word/translation 补 ''，只保留可信的可选字段 */
function normalizeWord(raw: unknown): WordItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const item: WordItem = {
    word: strOr(o.word, strOr(o.text, '')),
    translation: strOr(o.translation, ''),
  };
  if (typeof o.provider === 'string' && o.provider) item.provider = o.provider;
  if (typeof o.context === 'string') item.context = o.context;
  if (typeof o.url === 'string') item.url = o.url;
  if (typeof o.title === 'string') item.title = o.title;
  return item;
}

/**
 * 去重后插入一条（原地修改数组），返回是否真的插入。
 * 注意展开顺序：...item 在前、id/time 在后，避免入参里的同名字段覆盖内部字段。
 */
function insertWord(words: StoredWord[], item: WordItem): boolean {
  const key = (item.word || '') + '||' + (item.translation || '');
  if (words.some((w) => (w.word || '') + '||' + (w.translation || '') === key)) return false;
  words.unshift({
    ...item,
    id: Date.now() + '-' + Math.random().toString(36).slice(2, 8),
    time: Date.now(),
  });
  return true;
}

async function addWord(raw: unknown): Promise<SimpleResponse> {
  return withWordsLock(async () => {
    const words = await listWords();
    const norm = normalizeWord(raw);
    // 空条目：不写入，但仍回 ok（保持与原调用方契约一致）
    if (!norm || (!norm.word && !norm.translation)) {
      return { ok: true, duplicated: true };
    }
    if (!insertWord(words, norm)) return { ok: true, duplicated: true };
    await chrome.storage.local.set({ words: words.slice(0, MAX_WORDS) });
    return { ok: true, duplicated: false };
  });
}

async function removeWord(id: string): Promise<SimpleResponse> {
  return withWordsLock(async () => {
    const words = await listWords();
    await chrome.storage.local.set({ words: words.filter((w) => w.id !== id) });
    return { ok: true };
  });
}

async function clearWords(): Promise<SimpleResponse> {
  return withWordsLock(async () => {
    await chrome.storage.local.set({ words: [] });
    return { ok: true };
  });
}

/** 批量导入：与 addWord 共用去重逻辑，一次性写回 */
async function importWords(items: unknown[]): Promise<ImportResponse> {
  return withWordsLock(async () => {
    const words = await listWords();
    let added = 0;
    let skipped = 0;
    for (const raw of items) {
      const item = normalizeWord(raw);
      // 非对象、空条目、重复、超出上限都记为 skipped
      if (!item || (!item.word && !item.translation) || words.length >= MAX_WORDS) {
        skipped++;
        continue;
      }
      if (insertWord(words, item)) added++;
      else skipped++;
    }
    if (added > 0) await chrome.storage.local.set({ words: words.slice(0, MAX_WORDS) });
    return { ok: true, added, skipped };
  });
}

async function exportBackup(): Promise<Backup> {
  return withWordsLock(async () => {
    const { settings, words } = (await chrome.storage.local.get(['settings', 'words'])) as
      Partial<Pick<BackupData, 'settings' | 'words'>>;
    const cache = await ensureCache();
    return {
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      data: {
        settings: settings ?? {},
        words: words ?? [],
        transboxCache: { entries: currentCacheEntries(cache) },
      },
    };
  });
}

async function restoreBackup(data: BackupData): Promise<boolean> {
  return withWordsLock(async () => {
    const restore = cacheChain.then(async () => {
      await ensureCache();
      const entries = currentCacheEntries(data.transboxCache.entries);
      const restored = {
        settings: normalizeSettings(data.settings),
        words: data.words,
        [CACHE_KEY]: { entries } satisfies CacheStore,
      };
      try {
        await chrome.storage.local.set(restored);
        cacheMap = entries;
        return true;
      } catch (err) {
        if (!(err instanceof Error) || !/(?:QUOTA_BYTES|Resource::kQuotaBytes) quota exceeded/.test(err.message) ||
          Object.keys(entries).length === 0) throw err;
        const empty: Record<string, CacheEntry> = Object.create(null);
        await chrome.storage.local.set({ ...restored, [CACHE_KEY]: { entries: empty } });
        cacheMap = empty;
        return false;
      }
    });
    cacheChain = restore.then(() => undefined, () => undefined);
    return restore;
  });
}

// ============================================================
// 页面消息发送（content script 兜底注入）
// ============================================================

// 这些页面无法注入 content script，直接给出中文提示，避免无意义的注入尝试
const RESTRICTED_PREFIXES = [
  'chrome://',
  'edge://',
  'about:',
  'chrome-extension://',
  'devtools://',
  'chrome-search://',
  'view-source:',
];

function isRestrictedUrl(url?: string): boolean {
  return !!url && RESTRICTED_PREFIXES.some((p) => url.startsWith(p));
}

/**
 * 向标签页广播消息。默认取当前活动标签页；右键菜单可传入被点击的 tab。
 * 保留向所有框架广播（content 侧自行去重）与兜底注入的内容脚本文件。
 */
async function sendToTab(
  payload: Record<string, unknown>,
  target?: { id?: number; url?: string }
): Promise<void> {
  const s = await getSettings();
  let tabId: number | undefined;
  let url: string | undefined;
  if (target?.id !== undefined) {
    tabId = target.id;
    url = target.url;
  } else {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    tabId = tab?.id;
    url = tab?.url;
  }
  if (tabId === undefined) throw new Error(t('errNoActiveTab', undefined, s.uiLang));
  if (isRestrictedUrl(url)) {
    throw new Error(t('errRestrictedPage', undefined, s.uiLang));
  }
  try {
    await chrome.tabs.sendMessage(tabId, payload);
  } catch {
    // content script 尚未注入（刚安装 / 扩展刷新前），尝试即时注入
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ['content/page-translate.js', 'content/screenshot-ocr.js', 'content/content.js'],
      });
      await chrome.tabs.sendMessage(tabId, payload);
    } catch {
      throw new Error(t('errInjectFailed', undefined, s.uiLang));
    }
  }
}

/** 截取标签页可见区域并发送给内容脚本进行框选 OCR */
async function doScreenshot(
  target?: { id?: number; url?: string; windowId?: number }
): Promise<void> {
  const s = await getSettings();
  let tabId: number | undefined;
  let url: string | undefined;
  let windowId: number | undefined;
  if (target?.id !== undefined) {
    tabId = target.id;
    url = target.url;
    windowId = target.windowId;
  } else {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    tabId = tab?.id;
    url = tab?.url;
    windowId = tab?.windowId;
  }
  if (tabId === undefined) throw new Error(t('errNoActiveTab', undefined, s.uiLang));
  if (isRestrictedUrl(url)) {
    throw new Error(t('errRestrictedOcr', undefined, s.uiLang));
  }
  if (windowId === undefined) {
    try {
      const tab = await chrome.tabs.get(tabId);
      windowId = tab?.windowId;
      if (!url) url = tab?.url;
    } catch {
      // 获取失败时在下面回退到 WINDOW_ID_CURRENT
    }
    if (isRestrictedUrl(url)) {
      throw new Error(t('errRestrictedOcr', undefined, s.uiLang));
    }
  }
  const winId = windowId ?? chrome.windows.WINDOW_ID_CURRENT;
  const dataUrl = await chrome.tabs.captureVisibleTab(winId, { format: 'png' });
  await sendToTab({ type: 'DO_SCREENSHOT_CROP', dataUrl }, { id: tabId, url });
}

// ============================================================
// 错误上报 / 快捷键 / 右键菜单
// ============================================================

let badgeTimer: ReturnType<typeof setTimeout> | undefined;

/** 失败时在扩展图标上短暂显示 "!"，并在 SW 控制台记录 */
function reportError(message: string): void {
  console.warn('[TransBox]', message);
  if (typeof chrome !== 'undefined' && chrome?.action) {
    void chrome.action.setBadgeBackgroundColor({ color: '#cf222e' });
    void chrome.action.setBadgeText({ text: '!' });
  }
  // MV3 Service Worker 可能被挂起，setTimeout 清 badge 并不绝对可靠；
  // 这里保留固定 4s 延时（无需额外权限），并用模块级 timer 避免多次错误互相覆盖。
  if (badgeTimer !== undefined) clearTimeout(badgeTimer);
  badgeTimer = setTimeout(() => {
    badgeTimer = undefined;
    if (typeof chrome !== 'undefined' && chrome?.action) {
      void chrome.action.setBadgeText({ text: '' });
    }
  }, 4000);
  (badgeTimer as { unref?: () => void }).unref?.();
}

chrome.commands.onCommand.addListener((command) => {
  void (async () => {
    try {
      console.info('[TransBox] 快捷键触发：', command);
      if (command === 'open-translate-box') {
        await sendToTab({ type: 'DO_OPEN_BOX', toggle: true });
      } else if (command === 'toggle-page-translate') {
        await sendToTab({ type: 'DO_TOGGLE_PAGE' });
      } else if (command === 'screenshot-ocr') {
        await doScreenshot();
      }
    } catch (e) {
      reportError(errMsg(e));
    }
  })();
});

function rebuildContextMenus(uiLang: UILang = 'auto'): void {
  chrome.contextMenus.removeAll(() => {
    void chrome.runtime.lastError;
    const ignoreLastError = (): void => {
      void chrome.runtime.lastError;
    };
    chrome.contextMenus.create(
      {
        id: 'tb-translate',
        title: t('menuTranslateSelection', undefined, uiLang),
        contexts: ['selection'],
      },
      ignoreLastError
    );
    chrome.contextMenus.create(
      {
        id: 'tb-open-box',
        title: t('menuOpenBox', undefined, uiLang),
        contexts: ['page', 'selection'],
      },
      ignoreLastError
    );
    chrome.contextMenus.create(
      {
        id: 'tb-page-translate',
        title: t('menuPageTranslate', undefined, uiLang),
        contexts: ['page', 'selection'],
      },
      ignoreLastError
    );
    chrome.contextMenus.create(
      {
        id: 'tb-screenshot-ocr',
        title: t('menuScreenshotOcr', undefined, uiLang),
        contexts: ['page', 'selection', 'image'],
      },
      ignoreLastError
    );
  });
}

chrome.runtime.onInstalled.addListener(() => {
  // 仅在无 settings 时初始化默认设置，避免覆盖用户已有配置
  void (async () => {
    try {
      const { settings } = await chrome.storage.local.get('settings');
      if (!settings) await chrome.storage.local.set({ settings: DEFAULT_SETTINGS });
      const s = await getSettings();
      rebuildContextMenus(s.uiLang);
    } catch (e) {
      reportError(errMsg(e));
      rebuildContextMenus('auto');
    }
  })();
});

// 切换界面语言时自动刷新右键菜单文案
chrome.storage.onChanged?.addListener((changes, area) => {
  if (area !== 'local' || !changes.settings?.newValue) return;
  const oldLang = (changes.settings.oldValue as Partial<Settings> | undefined)?.uiLang;
  const newLang = (changes.settings.newValue as Partial<Settings>).uiLang;
  if (newLang && newLang !== oldLang) {
    cachedUiLang = pickUILang(newLang, 'auto');
    rebuildContextMenus(cachedUiLang);
  }
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  void (async () => {
    try {
      const target =
        tab?.id !== undefined
          ? { id: tab.id, url: tab.url, windowId: tab.windowId }
          : undefined;
      switch (info.menuItemId) {
        case 'tb-translate':
          // content 侧会读取 msg.selectionText 预填并翻译，这里只负责发送
          await sendToTab({ type: 'DO_OPEN_BOX', selectionText: info.selectionText || '' }, target);
          break;
        case 'tb-open-box':
          await sendToTab({ type: 'DO_OPEN_BOX' }, target);
          break;
        case 'tb-page-translate':
          await sendToTab({ type: 'DO_TOGGLE_PAGE' }, target);
          break;
        case 'tb-screenshot-ocr':
          await doScreenshot(target);
          break;
        default:
          break;
      }
    } catch (e) {
      reportError(errMsg(e));
    }
  })();
});

// ============================================================
// 翻译（缓存 + 自动回退）
// ============================================================

/** 调一次 provider，把异常转成可判定的结果，避免多层 try/catch 嵌套 */
type ProviderCallResult = { ok: true; results: string[] } | { ok: false; error: string };

const inFlightTranslates = new Map<string, Promise<ProviderCallResult>>();

function trimOptText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  const clean = raw.replace(/\s+/g, ' ').trim();
  return clean.length > maxLen ? clean.slice(0, maxLen) : clean;
}

function isLlmProvider(id: string): boolean {
  return id === 'llm' || isCustomLLMId(id);
}

function buildProviderOpts(
  id: string,
  from: string,
  to: string,
  context: string,
  pageTitle: string
): { opts: TranslateOpts; ctxKey: string } {
  if (!isLlmProvider(id) || (!context && !pageTitle)) {
    return { opts: { from, to }, ctxKey: '' };
  }
  const ctxKey =
    context && pageTitle ? `${pageTitle}\u0002${context}` : context || pageTitle;
  return {
    opts: {
      from,
      to,
      context: context || undefined,
      pageTitle: pageTitle || undefined,
    },
    ctxKey,
  };
}

async function callProvider(
  texts: string[],
  opts: TranslateOpts,
  settings: Settings
): Promise<ProviderCallResult> {
  try {
    return { ok: true, results: await translateBatch(texts, opts, settings) };
  } catch (e) {
    return { ok: false, error: errMsg(e) };
  }
}

/** 并发请求合并：相同 cacheKey 且允许缓存的在途请求复用同一 Promise，避免重复扣费与限流 */
async function callProviderCoalesced(
  key: string,
  noCache: boolean,
  texts: string[],
  opts: TranslateOpts,
  settings: Settings
): Promise<ProviderCallResult> {
  if (noCache) return callProvider(texts, opts, settings);
  const existing = inFlightTranslates.get(key);
  if (existing) {
    const res = await existing;
    return res.ok ? { ok: true, results: res.results.slice() } : { ok: false, error: res.error };
  }
  const pending = callProvider(texts, opts, settings).finally(() => {
    if (inFlightTranslates.get(key) === pending) {
      inFlightTranslates.delete(key);
    }
  });
  inFlightTranslates.set(key, pending);
  const res = await pending;
  return res.ok ? { ok: true, results: res.results.slice() } : { ok: false, error: res.error };
}

async function handleTranslate(msg: Message): Promise<TranslateResponse> {
  const s = await getSettings();
  const cleaned = cleanTexts(msg, s.uiLang);
  if (cleaned.error) return { ok: false, error: cleaned.error };
  const texts = cleaned.texts!;
  if (texts.length === 0) return { ok: true, results: [] };

  const explicitProvider = nonEmptyStr(msg?.provider, '');
  const targetId = explicitProvider || s.provider;
  const effectiveSettings: Settings = targetId === s.provider ? s : { ...s, provider: targetId };
  const to = nonEmptyStr(msg?.to, '') || resolveTargetLang(texts.join(' '), s.to);
  const from = nonEmptyStr(msg?.from, 'auto');
  const rawContext = trimOptText(msg?.context, 240);
  const rawPageTitle = trimOptText(msg?.pageTitle, 120);
  const noCache = msg?.noCache === true;
  const noFallback = msg?.noFallback === true;
  const mainDesc = describeProviderById(targetId, s);
  const mainBuilt = buildProviderOpts(targetId, from, to, rawContext, rawPageTitle);
  const mainKey = cacheKey(providerCacheTag(targetId, s), to, from, texts, mainBuilt.ctxKey);

  // 命中缓存：跳过 provider 调用（条数须与请求一致，脏数据视为未命中）
  if (!noCache) {
    const hit = await readCache(mainKey);
    if (hit && hit.length === texts.length) {
      return { ok: true, results: hit, provider: mainDesc, cached: texts.length };
    }
  }

  const primary = await callProviderCoalesced(
    mainKey,
    noCache,
    texts,
    mainBuilt.opts,
    effectiveSettings
  );
  if (primary.ok) {
    await writeCache(mainKey, primary.results);
    return { ok: true, results: primary.results, provider: mainDesc, cached: 0 };
  }

  // ---- 主服务失败：自动回退 ----
  if (noFallback || s.autoFallback === false || mainDesc.mock) {
    return { ok: false, error: primary.error, provider: mainDesc };
  }
  const fbId = nonEmptyStr(s.fallbackProvider, DEFAULT_FIELDS.fallbackProvider);
  if (fbId === targetId || fbId === 'mock') {
    return {
      ok: false,
      error: t('errFallbackSkipped', { primary: primary.error, fb: fbId }, s.uiLang),
      provider: mainDesc,
    };
  }

  const fbSettings: Settings = { ...s, provider: fbId };
  const fbDesc = describeProvider(fbSettings);
  const fbProvider: ProviderDesc = {
    ...fbDesc,
    fallback: true,
    name: fbDesc.name + t('provFallbackSuffix', undefined, s.uiLang),
  };
  const fbBuilt = buildProviderOpts(fbId, from, to, rawContext, rawPageTitle);
  const fbKey = cacheKey(providerCacheTag(fbId, fbSettings), to, from, texts, fbBuilt.ctxKey);
  if (!noCache) {
    const hit = await readCache(fbKey);
    if (hit && hit.length === texts.length) {
      return { ok: true, results: hit, provider: fbProvider, cached: texts.length };
    }
  }

  const secondary = await callProviderCoalesced(fbKey, noCache, texts, fbBuilt.opts, fbSettings);
  if (!secondary.ok) {
    return {
      ok: false,
      error: t(
        'errFallbackBothFailed',
        { primary: primary.error, secondary: secondary.error },
        s.uiLang
      ),
    };
  }
  await writeCache(fbKey, secondary.results);
  return { ok: true, results: secondary.results, provider: fbProvider, cached: 0 };
}

/** 校验并清洗 TRANSLATE_BATCH / TRANSLATE_MULTI 的 texts 入参 */
function cleanTexts(msg: Message, uiLang: UILang = cachedUiLang): { texts?: string[]; error?: string } {
  const texts = (Array.isArray(msg?.texts) ? (msg.texts as unknown[]) : [])
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean);
  if (texts.length === 0) return { texts: [] };
  if (texts.length > MAX_BATCH_ITEMS) {
    return { error: t('errBatchMaxItems', { max: MAX_BATCH_ITEMS }, uiLang) };
  }
  if (texts.reduce((n, item) => n + item.length, 0) > MAX_BATCH_CHARS) {
    return { error: t('errBatchMaxChars', undefined, uiLang) };
  }
  return { texts };
}

/** 单个服务：查缓存（可选）→ 调 provider；返回该服务的结果或错误 */
async function callOneProvider(
  id: string,
  texts: string[],
  baseOpts: { from: string; to: string; context?: string; pageTitle?: string },
  s: Settings,
  noCache: boolean
): Promise<MultiProviderResult> {
  const desc = describeProviderById(id, s);
  const built = buildProviderOpts(
    id,
    baseOpts.from,
    baseOpts.to,
    baseOpts.context ?? '',
    baseOpts.pageTitle ?? ''
  );
  const key = cacheKey(
    providerCacheTag(id, s),
    baseOpts.to,
    baseOpts.from,
    texts,
    built.ctxKey
  );
  if (!noCache) {
    const hit = await readCache(key);
    if (hit && hit.length === texts.length) {
      return { id, name: desc.name, results: hit, cached: true };
    }
  }
  const res = await callProviderCoalesced(key, noCache, texts, built.opts, {
    ...s,
    provider: id,
  });
  if (!res.ok) return { id, name: desc.name, error: res.error };
  await writeCache(key, res.results);
  return { id, name: desc.name, results: res.results, cached: false };
}

async function handleTranslateMulti(msg: Message): Promise<TranslateMultiResponse> {
  const s = await getSettings();
  const cleaned = cleanTexts(msg, s.uiLang);
  if (cleaned.error) return { ok: false, error: cleaned.error };
  const texts = cleaned.texts!;
  if (texts.length === 0) return { ok: true, providers: [] };

  const raw = Array.isArray(msg?.providers) ? (msg.providers as unknown[]) : [];
  const ids = [...new Set(raw.filter((p): p is string => typeof p === 'string' && !!p))]
    .filter((id) => id !== 'mock')
    .slice(0, 16);
  if (ids.length === 0) return { ok: false, error: t('errMultiNoProviders', undefined, s.uiLang) };

  const to = nonEmptyStr(msg?.to, '') || resolveTargetLang(texts.join(' '), s.to);
  const from = nonEmptyStr(msg?.from, 'auto');
  const rawContext = trimOptText(msg?.context, 240);
  const rawPageTitle = trimOptText(msg?.pageTitle, 120);
  const opts = {
    from,
    to,
    context: rawContext || undefined,
    pageTitle: rawPageTitle || undefined,
  };
  const noCache = msg?.noCache === true;

  const results = await Promise.all(
    ids.map((id) => callOneProvider(id, texts, opts, s, noCache))
  );
  const anyOk = results.some((r) => Array.isArray(r.results));
  return { ok: anyOk, providers: results };
}

// ============================================================
// TTS 朗读序号（避免切换朗读目标时旧语音的 interrupted 误清空新按钮高亮）
// ============================================================

let ttsSeq = 0;

function notifyTTSEnded(
  tabId: number | undefined,
  id: string,
  error?: string
): void {
  const payload: Record<string, unknown> = { type: 'TTS_ENDED' };
  if (id) payload.id = id;
  if (error) payload.error = error;
  if (tabId !== undefined) {
    void chrome.tabs.sendMessage(tabId, payload).catch(() => undefined);
  } else {
    try {
      chrome.runtime.sendMessage(payload, () => {
        void chrome.runtime.lastError;
      });
    } catch {
      /* 弹窗已关闭时忽略 */
    }
  }
}

// ============================================================
// 内容脚本 / 弹窗消息处理
// ============================================================

chrome.runtime.onMessage.addListener((msg: Message, sender, sendResponse) => {
  void (async () => {
    try {
      switch (msg?.type) {
        case 'TRANSLATE_BATCH': {
          sendResponse(await handleTranslate(msg));
          break;
        }
        case 'TRANSLATE_MULTI': {
          sendResponse(await handleTranslateMulti(msg));
          break;
        }
        case 'OCR': {
          const s = await getSettings();
          const dataUrl = nonEmptyStr(msg?.dataUrl, '');
          if (!dataUrl) {
            sendResponse({ ok: false, error: t('errMissingOcrData', undefined, s.uiLang) } satisfies OCRResponse);
            break;
          }
          const text = await llmOCR(dataUrl, s);
          sendResponse({ ok: true, text } satisfies OCRResponse);
          break;
        }
        case 'ASK_AI': {
          const s = await getSettings();
          const text = typeof msg?.text === 'string' ? msg.text.trim() : '';
          const prompt = typeof msg?.prompt === 'string' ? msg.prompt.trim() : '';
          if (!text) {
            sendResponse({ ok: false, error: t('errAskMissingText', undefined, s.uiLang) } satisfies AskAIResponse);
            break;
          }
          if (text.length > MAX_BATCH_CHARS) {
            sendResponse({ ok: false, error: t('errBatchMaxChars', undefined, s.uiLang) } satisfies AskAIResponse);
            break;
          }
          if (!prompt) {
            sendResponse({ ok: false, error: t('errAskMissingPrompt', undefined, s.uiLang) } satisfies AskAIResponse);
            break;
          }
          const res = await llmAsk(
            {
              text,
              prompt,
              provider: typeof msg?.provider === 'string' ? msg.provider : undefined,
              context: typeof msg?.context === 'string' ? msg.context : undefined,
              pageTitle: typeof msg?.pageTitle === 'string' ? msg.pageTitle : undefined,
            },
            s
          );
          sendResponse({
            ok: true,
            answer: res.answer,
            provider: res.provider,
          } satisfies AskAIResponse);
          break;
        }
        case 'START_OCR_ACTIVE': {
          await doScreenshot();
          sendResponse({ ok: true } satisfies SimpleResponse);
          break;
        }
        case 'GET_SETTINGS': {
          const s = await getSettings();
          const r: SettingsResponse = {
            ok: true,
            settings: s,
            provider: describeProvider(s),
            providers: listProviders(s),
          };
          sendResponse(r);
          break;
        }
        case 'ADD_WORD': {
          sendResponse(await addWord(msg.item));
          break;
        }
        case 'REMOVE_WORD': {
          sendResponse(await removeWord(String(msg.id)));
          break;
        }
        case 'CLEAR_WORDS': {
          sendResponse(await clearWords());
          break;
        }
        case 'IMPORT_WORDS': {
          sendResponse(await importWords(Array.isArray(msg.items) ? msg.items : []));
          break;
        }
        case 'EXPORT_BACKUP':
        case 'RESTORE_BACKUP': {
          if (sender.url !== chrome.runtime.getURL('popup/popup.html') || sender.tab) {
            sendResponse({ ok: false, error: t('errUnknownMessage', undefined, cachedUiLang) });
          } else if (msg.type === 'RESTORE_BACKUP' && !isBackup(msg.backup)) {
            sendResponse({ ok: false, error: t('backupInvalid', undefined, cachedUiLang) });
          } else {
            try {
              if (msg.type === 'EXPORT_BACKUP') {
                sendResponse({ ok: true, backup: await exportBackup() });
              } else {
                const cacheRestored = await restoreBackup(msg.backup.data);
                sendResponse({ ok: true, cacheRestored });
              }
            } catch {
              sendResponse({
                ok: false,
                error: t(msg.type === 'EXPORT_BACKUP' ? 'backupExportFailed' : 'backupRestoreFailed',
                  undefined, cachedUiLang),
              });
            }
          }
          break;
        }
        case 'CLEAR_CACHE': {
          sendResponse({ ok: true, count: await clearCache() } satisfies SimpleResponse);
          break;
        }
        case 'OPEN_BOX_ACTIVE': {
          // 弹窗按钮兜底：不依赖任何快捷键，直接在活动标签页打开翻译框
          await sendToTab({ type: 'DO_OPEN_BOX' });
          sendResponse({ ok: true } satisfies SimpleResponse);
          break;
        }
        case 'OPEN_PAGE_ACTIVE': {
          // 弹窗按钮兜底：等价 DO_TOGGLE_PAGE
          await sendToTab({ type: 'DO_TOGGLE_PAGE' });
          sendResponse({ ok: true } satisfies SimpleResponse);
          break;
        }
        // chrome.tts 只在 Service Worker 可用；内容脚本通过消息代理朗读，
        // 避免 content.ts 里直接调 chrome.tts 得到 undefined。
        case 'TTS_SPEAK': {
          const text = typeof msg.text === 'string' ? msg.text.trim() : '';
          if (!text) {
            sendResponse({ ok: false, error: t('errNoTtsText', undefined, cachedUiLang) } satisfies SimpleResponse);
            break;
          }
          const mySeq = ++ttsSeq;
          const reqId = typeof msg.id === 'string' ? msg.id : '';
          const tabId = sender.tab?.id;
          chrome.tts.stop(); // 先停掉上一段，避免叠音
          chrome.tts.speak(
            text,
            {
              lang: nonEmptyStr(msg.lang, DEFAULT_FIELDS.to),
              rate: 1,
              onEvent: (ev) => {
                if (mySeq !== ttsSeq) return; // 已被新朗读或 TTS_STOP 取代，忽略过期事件
                if (
                  ev.type === 'end' ||
                  ev.type === 'interrupted' ||
                  ev.type === 'cancelled' ||
                  ev.type === 'error'
                ) {
                  const err =
                    ev.type === 'error'
                      ? ev.errorMessage || t('errTtsFailed', undefined, cachedUiLang)
                      : undefined;
                  notifyTTSEnded(tabId, reqId, err);
                }
              },
            },
            () => {
              void chrome.runtime.lastError;
            }
          );
          sendResponse({ ok: true } satisfies SimpleResponse);
          break;
        }
        case 'TTS_STOP': {
          ttsSeq++;
          chrome.tts.stop();
          sendResponse({ ok: true } satisfies SimpleResponse);
          break;
        }
        default:
          sendResponse({ ok: false, error: t('errUnknownMessage', undefined, cachedUiLang) });
      }
    } catch (e) {
      const message = errMsg(e);
      reportError(message);
      sendResponse({ ok: false, error: message } satisfies SimpleResponse);
    }
  })();
  return true; // 保持消息通道以支持异步响应
});

// ============================================================
// 流式端口（chrome.runtime.onConnect）：LLM 翻译 & 一键提问逐字推送
// ============================================================

chrome.runtime.onConnect?.addListener((port) => {
  if (port.name !== STREAM_PORT_NAME) return;
  let disconnected = false;
  let activeAbort: AbortController | null = null;
  let keepaliveTimer: ReturnType<typeof setInterval> | undefined;

  const stopKeepalive = (): void => {
    if (keepaliveTimer !== undefined) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = undefined;
    }
  };

  const emit = (ev: StreamServerEvent): void => {
    if (disconnected) return;
    try {
      port.postMessage(ev);
    } catch {
      disconnected = true;
      stopKeepalive();
      activeAbort?.abort();
    }
  };

  const startKeepalive = (): void => {
    stopKeepalive();
    keepaliveTimer = setInterval(() => {
      if (disconnected) {
        stopKeepalive();
        return;
      }
      emit({ type: 'ping' });
      try {
        chrome.runtime.getPlatformInfo?.(() => {
          void chrome.runtime.lastError;
        });
      } catch {
        /* ignore */
      }
    }, 15_000);
  };

  port.onDisconnect.addListener(() => {
    disconnected = true;
    stopKeepalive();
    activeAbort?.abort();
  });

  port.onMessage.addListener((msg: Message) => {
    activeAbort?.abort();
    const ac = new AbortController();
    activeAbort = ac;
    startKeepalive();

    void (async () => {
      let uiLang: UILang = cachedUiLang;
      try {
        const s = await getSettings();
        uiLang = s.uiLang ?? cachedUiLang;
        if (disconnected || ac.signal.aborted) return;

        if (msg?.type === 'STREAM_TRANSLATE') {
          const text = typeof msg.text === 'string' ? msg.text.trim() : '';
          if (!text) {
            emit({ type: 'done', text: '' });
            return;
          }
          if (text.length > MAX_BATCH_CHARS) {
            emit({ type: 'error', error: t('errBatchMaxChars', undefined, s.uiLang) });
            return;
          }

          const providerId = nonEmptyStr(msg.provider, s.provider);
          const effectiveSettings: Settings =
            providerId === s.provider ? s : { ...s, provider: providerId };
          const desc = describeProviderById(providerId, effectiveSettings);
          const to = nonEmptyStr(msg.to, '') || resolveTargetLang(text, s.to);
          const from = nonEmptyStr(msg.from, 'auto');
          const rawContext = trimOptText(msg.context, 240);
          const rawPageTitle = trimOptText(msg.pageTitle, 120);
          const noCache = msg.noCache === true;
          const noFallback = msg.noFallback === true;
          const built = buildProviderOpts(providerId, from, to, rawContext, rawPageTitle);
          const cKey = cacheKey(
            providerCacheTag(providerId, effectiveSettings),
            to,
            from,
            [text],
            built.ctxKey
          );

          if (!noCache) {
            const hit = await readCache(cKey);
            if (disconnected || ac.signal.aborted) return;
            if (hit) {
              emit({ type: 'done', text: hit[0] ?? '', provider: desc, cached: true });
              return;
            }
          }

          if (isLlmProvider(providerId)) {
            try {
              const res = await llmTranslateStream(
                text,
                built.opts,
                effectiveSettings,
                {
                  onThinking: () => emit({ type: 'thinking' }),
                  onDelta: (delta) => emit({ type: 'chunk', delta }),
                  signal: ac.signal,
                }
              );
              if (disconnected || ac.signal.aborted) return;
              await writeCache(cKey, [res.text]);
              emit({ type: 'done', text: res.text, provider: res.provider, cached: false });
              return;
            } catch (primaryErr) {
              if (disconnected || ac.signal.aborted) return;
              const primaryMsg = errMsg(primaryErr, s.uiLang);
              const fbId = s.fallbackProvider || 'bing';
              const canFallback =
                !noFallback &&
                s.autoFallback !== false &&
                !!fbId &&
                fbId !== providerId &&
                fbId !== 'mock';
              if (!canFallback) {
                emit({ type: 'error', error: primaryMsg, provider: desc });
                return;
              }
              const fbBuilt = buildProviderOpts(fbId, from, to, rawContext, rawPageTitle);
              const fbKey = cacheKey(
                providerCacheTag(fbId, s),
                to,
                from,
                [text],
                fbBuilt.ctxKey
              );
              const fbRes = await callProviderCoalesced(
                fbKey,
                noCache,
                [text],
                fbBuilt.opts,
                { ...s, provider: fbId }
              );
              if (disconnected || ac.signal.aborted) return;
              if (fbRes.ok) {
                const fbDesc = describeProviderById(fbId, s);
                await writeCache(fbKey, fbRes.results);
                emit({
                  type: 'done',
                  text: fbRes.results[0] ?? '',
                  provider: {
                    ...fbDesc,
                    fallback: true,
                    name: fbDesc.name + t('provFallbackSuffix', undefined, s.uiLang),
                  },
                  cached: false,
                });
                return;
              }
              emit({
                type: 'error',
                error: t(
                  'errFallbackBothFailed',
                  { primary: primaryMsg, secondary: fbRes.error },
                  s.uiLang
                ),
                provider: desc,
              });
              return;
            }
          }

          // 非 LLM 服务降级走标准翻译并返回完整结果
          const r = await handleTranslate({
            texts: [text],
            provider: providerId,
            to,
            from,
            context: rawContext || undefined,
            pageTitle: rawPageTitle || undefined,
            noCache,
            noFallback,
          });
          if (disconnected || ac.signal.aborted) return;
          if (r.ok) {
            emit({
              type: 'done',
              text: r.results?.[0] ?? '',
              provider: r.provider,
              cached: (r.cached ?? 0) > 0,
            });
          } else {
            emit({ type: 'error', error: r.error || t('unknownError', undefined, s.uiLang), provider: r.provider });
          }
          return;
        }

        if (msg?.type === 'STREAM_ASK_AI') {
          const text = typeof msg.text === 'string' ? msg.text.trim() : '';
          const prompt = typeof msg.prompt === 'string' ? msg.prompt.trim() : '';
          if (!text) {
            emit({ type: 'error', error: t('errAskMissingText', undefined, s.uiLang) });
            return;
          }
          if (text.length > MAX_BATCH_CHARS) {
            emit({ type: 'error', error: t('errBatchMaxChars', undefined, s.uiLang) });
            return;
          }
          if (!prompt) {
            emit({ type: 'error', error: t('errAskMissingPrompt', undefined, s.uiLang) });
            return;
          }
          const res = await llmAskStream(
            {
              text,
              prompt,
              provider: typeof msg.provider === 'string' ? msg.provider : undefined,
              context: typeof msg.context === 'string' ? msg.context : undefined,
              pageTitle: typeof msg.pageTitle === 'string' ? msg.pageTitle : undefined,
            },
            s,
            {
              onThinking: () => emit({ type: 'thinking' }),
              onDelta: (delta) => emit({ type: 'chunk', delta }),
              signal: ac.signal,
            }
          );
          if (disconnected || ac.signal.aborted) return;
          emit({ type: 'done', text: res.answer, provider: res.provider });
          return;
        }

        emit({ type: 'error', error: t('errUnknownMessage', undefined, s.uiLang) });
      } catch (e) {
        if (disconnected || ac.signal.aborted) return;
        const message = errMsg(e, uiLang);
        reportError(message);
        emit({ type: 'error', error: message });
      } finally {
        if (activeAbort === ac) stopKeepalive();
      }
    })();
  });
});
