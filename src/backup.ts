import type { Settings, StoredWord } from './types';

export const BACKUP_FORMAT = 'transbox-backup';
export const BACKUP_VERSION = 1;
export const MAX_BACKUP_BYTES = 64 * 1024 * 1024;
export const MAX_WORDS = 5000;
export const CACHE_MAX = 500;

export interface CacheEntry {
  v: string[];
  t: number;
}

export interface BackupData {
  settings: Partial<Settings>;
  words: StoredWord[];
  transboxCache: { entries: Record<string, CacheEntry> };
}

export interface Backup {
  format: typeof BACKUP_FORMAT;
  version: typeof BACKUP_VERSION;
  data: BackupData;
}

type Validator = (value: unknown) => boolean;
type Fields = Record<string, Validator>;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function fields(value: unknown, required: Fields, optional: Fields = {}): boolean {
  return record(value) &&
    Object.entries(required).every(([key, valid]) => Object.hasOwn(value, key) && valid(value[key])) &&
    Object.entries(optional).every(([key, valid]) => !Object.hasOwn(value, key) || valid(value[key]));
}

const str = (value: unknown): value is string => typeof value === 'string';
const id = (value: unknown): value is string => str(value) && !!value.trim();
const bool = (value: unknown): boolean => typeof value === 'boolean';
const num = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const timestamp = (value: unknown): boolean => num(value) && value >= 0;
const list = (valid: Validator): Validator => (value) => Array.isArray(value) && value.every(valid);
const oneOf = (...values: string[]): Validator => (value) => str(value) && values.includes(value);

const hotkey = (value: unknown): boolean =>
  fields(value, {}, { ctrl: bool, alt: bool, shift: bool, meta: bool, key: str, codes: list(str) });
const llmFields = {
  baseURL: str, apiKey: str, model: str, api: oneOf('chat-completions', 'responses'), temperature: num,
};
const settings = (value: unknown): boolean => fields(value, {}, {
  to: id, provider: id, autoPopup: bool, autoCloseOnLeave: bool, autoCloseDelayMs: num,
  hotkey, autoFallback: bool, fallbackProvider: id, tts: bool, bilingual: bool,
  theme: oneOf('auto', 'light', 'dark'), uiLang: oneOf('auto', 'zh-CN', 'en'), llmStream: bool,
  aiPrompts: list((prompt) => fields(prompt, { id, name: str, prompt: str, hotkey }, {
    enabled: bool, provider: str,
  })),
  multiEnabled: bool, multiProviders: list(id), providerOrder: list(id),
  llm: (config) => fields(config, {}, llmFields),
  customLLMs: list((config) => fields(config, {
    id: (value) => str(value) && value.startsWith('llm:') && value.length > 4,
  }, { ...llmFields, name: str })),
  deepl: (config) => fields(config, {}, { apiKey: str, baseURL: str }),
  youdao: (config) => fields(config, {}, { appKey: str, appSecret: str }),
  baidu: (config) => fields(config, {}, { appId: str, secretKey: str }),
  tencent: (config) => fields(config, {}, { secretId: str, secretKey: str, region: str }),
});

function words(value: unknown): boolean {
  if (!Array.isArray(value) || value.length > MAX_WORDS) return false;
  const ids = new Set<string>();
  return value.every((word) => {
    if (!fields(word, { id, time: timestamp, word: str, translation: str }, {
      provider: str, context: str, url: str, title: str,
    }) || ids.has(word.id) || (!word.word && !word.translation)) return false;
    ids.add(word.id);
    return true;
  });
}

function cache(value: unknown): boolean {
  return fields(value, {
    entries: (entries) => {
      if (!record(entries)) return false;
      const pairs = Object.entries(entries);
      return pairs.length <= CACHE_MAX && pairs.every(([key, entry]) =>
        key.includes('|') && fields(entry, { v: list(str), t: timestamp })
      );
    },
  });
}

export function isBackup(value: unknown): value is Backup {
  return record(value) && value.format === BACKUP_FORMAT && value.version === BACKUP_VERSION &&
    fields(value.data, { settings, words, transboxCache: cache });
}
