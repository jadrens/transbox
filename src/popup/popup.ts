// TransBox 译盒 - 弹出窗逻辑（生词本管理 + 统一服务列表 / 预设 / 多服务并发 / 朗读 / i18n / 热键 / 主题）

import {
  send,
  isModifierCode,
  isHotkeyValid,
  hotkeyCodes,
  hotkeyMods,
  hotkeyLabel,
  codeLabel,
  detectSpeakLang,
  LLM_PRESETS,
  DEFAULT_AI_PROMPTS,
  isLocalLLMUrl,
} from '../types';
import { isBackup, MAX_BACKUP_BYTES } from '../backup';
import type { Backup } from '../backup';
import { applyDomI18n, getUILang, presetLabel, providerLabel, setUILang, t } from '../i18n';
import { renderLatex } from '../latex';
import type {
  AIQuickPrompt,
  AskAIResponse,
  BaiduConfig,
  CustomLLMProfile,
  DeepLConfig,
  HotkeyConfig,
  ImportResponse,
  LLMConfig,
  LLMPreset,
  ProviderMeta,
  Settings,
  SettingsResponse,
  SimpleResponse,
  StoredWord,
  TencentConfig,
  ThemeMode,
  TranslateResponse,
  UILang,
  WordItem,
  YoudaoConfig,
} from '../types';

const $ = <T extends HTMLElement>(sel: string): T => document.querySelector(sel) as T;

// ---------------- 模块级状态 ----------------

let builtInProviders: ProviderMeta[] = [];
let customLLMs: CustomLLMProfile[] = [];
let providerOrder: string[] = [];
let checkedProviders = new Set<string>();
let primaryProvider = 'google';
const expandedConfigs = new Set<string>();
let aiPrompts: AIQuickPrompt[] = [];
const expandedAiPrompts = new Set<string>();

let llmDraft: LLMConfig = {
  baseURL: 'https://api.openai.com/v1',
  apiKey: '',
  model: 'gpt-4o-mini',
  api: 'chat-completions',
  temperature: 0.2,
};
let deeplDraft: DeepLConfig = { apiKey: '', baseURL: '' };
let youdaoDraft: YoudaoConfig = { appKey: '', appSecret: '' };
let baiduDraft: BaiduConfig = { appId: '', secretKey: '' };
let tencentDraft: TencentConfig = { secretId: '', secretKey: '', region: 'ap-beijing' };

let ttsEnabled = true;
let initialized = false;
let testing = false;

let saveChain: Promise<void> = Promise.resolve();
let saveTimer: number | undefined;
let pendingSaves: Array<() => void> = [];
let pendingHint = false;
let hintTimer: number | undefined;

const MAX_RENDER_WORDS = 200;

// ---------------- 弹窗内朗读控制（生词本用） ----------------

interface PopupSpeak {
  id: string;
  text: string;
  lang: string;
  btn: HTMLButtonElement | null;
  usedFallback: boolean;
}

let activeSpeak: PopupSpeak | null = null;

function clearPopupSpeak(): void {
  if (activeSpeak?.btn) activeSpeak.btn.classList.remove('active');
  activeSpeak = null;
}

function stopPopupSpeak(): void {
  void send<SimpleResponse>({ type: 'TTS_STOP' });
  try {
    window.speechSynthesis?.cancel();
  } catch {
    /* ignore */
  }
  clearPopupSpeak();
}

function speakPopupWebSpeech(cur: PopupSpeak): boolean {
  if (typeof window.speechSynthesis === 'undefined' || typeof SpeechSynthesisUtterance === 'undefined') {
    return false;
  }
  try {
    cur.usedFallback = true;
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(cur.text);
    u.lang = cur.lang;
    u.rate = 1;
    u.onend = () => {
      if (activeSpeak === cur) clearPopupSpeak();
    };
    u.onerror = () => {
      if (activeSpeak === cur) {
        clearPopupSpeak();
        hint(t('toastSpeakNoEngine'), false);
      }
    };
    window.speechSynthesis.speak(u);
    return true;
  } catch {
    return false;
  }
}

function togglePopupSpeak(id: string, text: string, lang: string, btn: HTMLButtonElement): void {
  const clean = text.trim();
  if (!clean) return;
  if (activeSpeak?.id === id) {
    stopPopupSpeak();
    return;
  }
  stopPopupSpeak();
  const cur: PopupSpeak = { id, text: clean, lang, btn, usedFallback: false };
  activeSpeak = cur;
  btn.classList.add('active');
  void send<SimpleResponse>({ type: 'TTS_SPEAK', text: clean, lang, id }).then((r) => {
    if (activeSpeak !== cur) return;
    if (!r?.ok && !speakPopupWebSpeech(cur)) {
      clearPopupSpeak();
      hint(r?.error || t('toastSpeakFailed'), false);
    }
  });
}

chrome.runtime.onMessage.addListener((msg: Record<string, unknown> | undefined) => {
  if (msg?.type !== 'TTS_ENDED' || !activeSpeak) return;
  const id = typeof msg.id === 'string' ? msg.id : '';
  if (id && activeSpeak.id !== id) return;
  const err = typeof msg.error === 'string' ? msg.error : '';
  const cur = activeSpeak;
  if (err && !cur.usedFallback) {
    if (speakPopupWebSpeech(cur)) return;
    clearPopupSpeak();
    hint(err, false);
    return;
  }
  clearPopupSpeak();
});

// ---------------- 录制式自定义热键（主热键 + 一键提问 AI 热键共用） ----------------

type RecordTarget = null | { kind: 'main' } | { kind: 'ai'; id: string };

let hotkeyDraft: HotkeyConfig = { ctrl: false, alt: true, shift: false, meta: false, key: '', codes: ['KeyT'] };
let recordingTarget: RecordTarget = null;
let recPeakCodes: string[] = [];
let recMods = { ctrl: false, alt: false, shift: false, meta: false };
let recHeld = new Set<string>();
let recTimeout: number | undefined;

// ---------------- Tab 切换 ----------------

document.querySelectorAll<HTMLElement>('.tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((tEl) => tEl.classList.remove('active'));
    document.querySelectorAll('.page').forEach((p) => p.classList.remove('active'));
    tab.classList.add('active');
    $('#tab-' + tab.dataset.tab).classList.add('active');
    if (tab.dataset.tab === 'words') {
      if (recordingTarget) setRecordingTarget(null);
      void renderWords();
    }
  });
});

// ---------------- 界面语言刷新 ----------------

function refreshUIForLang(uiLang: UILang): void {
  setUILang(uiLang);
  applyDomI18n(document);
  document.title = t('brandFull');
  renderPresetBar();
  renderProviderList();
  renderAIPromptList();
  renderFallbackOptions(primaryProvider, $<HTMLSelectElement>('#set-fallback').value);
  updateHeaderBadge();
  renderHotkey();
  void renderShortcuts();
  void renderWords();
}

// ---------------- 初始化 ----------------

setUILang('auto');
applyDomI18n(document);
renderPresetBar();

void init();

async function init(): Promise<boolean> {
  const r = await send<SettingsResponse>({ type: 'GET_SETTINGS' });
  if (!r?.ok || !r.settings) return false;
  const s: Settings = r.settings;
  const allMetas = r.providers ?? [];

  const uiLang: UILang = s.uiLang ?? 'auto';
  setUILang(uiLang);
  applyDomI18n(document);
  document.title = t('brandFull');

  builtInProviders = allMetas.filter((p) => !p.customLLM);
  customLLMs = Array.isArray(s.customLLMs) ? s.customLLMs.map((c) => ({ ...c })) : [];
  aiPrompts = Array.isArray(s.aiPrompts)
    ? s.aiPrompts.map((p) => ({
        ...p,
        hotkey: normalizeOptionalHotkey(p.hotkey),
      }))
    : cloneDefaultAIPrompts();

  llmDraft = {
    baseURL: s.llm?.baseURL || 'https://api.openai.com/v1',
    apiKey: s.llm?.apiKey || '',
    model: s.llm?.model || 'gpt-4o-mini',
    api: s.llm?.api === 'responses' ? 'responses' : 'chat-completions',
    temperature: Number.isFinite(s.llm?.temperature) ? s.llm!.temperature : 0.2,
  };
  deeplDraft = { apiKey: s.deepl?.apiKey || '', baseURL: s.deepl?.baseURL || '' };
  youdaoDraft = { appKey: s.youdao?.appKey || '', appSecret: s.youdao?.appSecret || '' };
  baiduDraft = { appId: s.baidu?.appId || '', secretKey: s.baidu?.secretKey || '' };
  tencentDraft = {
    secretId: s.tencent?.secretId || '',
    secretKey: s.tencent?.secretKey || '',
    region: s.tencent?.region || 'ap-beijing',
  };

  const defaultIds = [
    ...builtInProviders.filter((p) => p.id !== 'mock').map((p) => p.id),
    ...customLLMs.map((c) => c.id),
    ...builtInProviders.filter((p) => p.id === 'mock').map((p) => p.id),
  ];
  const validSet = new Set(defaultIds);
  const savedOrder = Array.isArray(s.providerOrder)
    ? s.providerOrder.filter((id) => validSet.has(id))
    : [];
  const missing = defaultIds.filter((id) => !savedOrder.includes(id));
  if (savedOrder.includes('mock')) {
    const mockIdx = savedOrder.indexOf('mock');
    providerOrder = [
      ...savedOrder.slice(0, mockIdx),
      ...missing.filter((id) => id !== 'mock'),
      ...savedOrder.slice(mockIdx),
    ];
  } else {
    providerOrder = [...savedOrder, ...missing];
  }

  const initialChecked =
    s.multiEnabled && Array.isArray(s.multiProviders) && s.multiProviders.length > 0
      ? s.multiProviders.filter((id) => validSet.has(id))
      : [validSet.has(s.provider) ? s.provider : 'google'];
  checkedProviders = new Set(initialChecked.length > 0 ? initialChecked : ['google']);

  primaryProvider = validSet.has(s.provider)
    ? s.provider
    : (orderedCheckedIds()[0] || 'google');

  $<HTMLSelectElement>('#set-lang').value = s.to;
  $<HTMLInputElement>('#set-autopopup').checked = s.autoPopup !== false;
  const autoCloseOn = !!s.autoCloseOnLeave;
  $<HTMLInputElement>('#set-autoclose').checked = autoCloseOn;
  const delaySec = Math.min(10, Math.max(0.1, (s.autoCloseDelayMs ?? 500) / 1000));
  const delayInp = $<HTMLInputElement>('#set-autoclose-delay');
  delayInp.value = String(Number(delaySec.toFixed(1)));
  delayInp.disabled = !autoCloseOn;
  $<HTMLInputElement>('#set-autofallback').checked = s.autoFallback !== false;
  $<HTMLSelectElement>('#set-uilang').value = uiLang;
  ttsEnabled = s.tts !== false;
  $<HTMLInputElement>('#set-tts').checked = ttsEnabled;
  $<HTMLInputElement>('#set-bilingual').checked = !!s.bilingual;
  $<HTMLInputElement>('#set-llm-stream').checked = s.llmStream !== false;
  const theme: ThemeMode = s.theme ?? 'auto';
  $<HTMLSelectElement>('#set-theme').value = theme;
  applyTheme(theme);

  renderPresetBar();
  renderProviderList();
  renderAIPromptList();
  renderFallbackOptions(primaryProvider, s.fallbackProvider ?? 'bing');
  $<HTMLSelectElement>('#set-fallback').disabled =
    !$<HTMLInputElement>('#set-autofallback').checked;
  updateHeaderBadge();

  hotkeyDraft = normalizeHotkey(s.hotkey);
  renderHotkey();

  initialized = true;

  void renderWords();
  void renderShortcuts();
  return true;
}

// ---------------- 统一服务列表（勾选即并发显示） ----------------

function allCurrentMetas(): ProviderMeta[] {
  const customMetas: ProviderMeta[] = customLLMs.map((c) => ({
    id: c.id,
    label: (c.name || '').trim() || (c.model || '').trim() || t('provCustomDefault'),
    needsConfig: true,
    customLLM: true,
  }));
  const map = new Map<string, ProviderMeta>();
  for (const p of builtInProviders) map.set(p.id, p);
  for (const c of customMetas) map.set(c.id, c);
  return providerOrder.map((id) => map.get(id)).filter((m): m is ProviderMeta => !!m);
}

function orderedCheckedIds(): string[] {
  return providerOrder.filter((id) => checkedProviders.has(id));
}

function displayLabelFor(meta: ProviderMeta): string {
  if (meta.id === 'llm') {
    return llmDraft.model.trim() ? `LLM · ${llmDraft.model.trim()}` : providerLabel('llm', meta.label);
  }
  if (meta.customLLM) {
    const c = customLLMs.find((x) => x.id === meta.id);
    if (c) {
      const title = c.name.trim() || t('provCustomDefault');
      return c.model.trim() ? `${title} · ${c.model.trim()}` : title;
    }
  }
  return providerLabel(meta.id, meta.label);
}

function isConfigEmpty(id: string): boolean {
  if (id === 'llm') {
    return !llmDraft.model.trim() || (!llmDraft.apiKey.trim() && !isLocalLLMUrl(llmDraft.baseURL));
  }
  if (id === 'deepl') return !deeplDraft.apiKey.trim() && !deeplDraft.baseURL.trim();
  if (id === 'youdao') return !youdaoDraft.appKey.trim() || !youdaoDraft.appSecret.trim();
  if (id === 'baidu') return !baiduDraft.appId.trim() || !baiduDraft.secretKey.trim();
  if (id === 'tencent') return !tencentDraft.secretId.trim() || !tencentDraft.secretKey.trim();
  if (id.startsWith('llm:')) {
    const c = customLLMs.find((x) => x.id === id);
    return !c || !c.model.trim() || (!c.apiKey.trim() && !isLocalLLMUrl(c.baseURL));
  }
  return false;
}

function normalizeUrlForMatch(url: string): string {
  return url.trim().replace(/\/+$/, '').toLowerCase();
}

function matchLLMPreset(baseURL: string): LLMPreset | undefined {
  const norm = normalizeUrlForMatch(baseURL);
  if (!norm) return undefined;
  return LLM_PRESETS.find((p) => normalizeUrlForMatch(p.baseURL) === norm);
}

function setProviderBadge(label: string, mock: boolean, title?: string): void {
  const el = $('#provider-name');
  el.textContent = label;
  el.title = title || label;
  el.classList.toggle('mock', mock);
}

function updateHeaderBadge(): void {
  const checked = orderedCheckedIds();
  const metas = allCurrentMetas();
  const byId = new Map(metas.map((m) => [m.id, m]));
  if (checked.length > 1) {
    const names = checked.map((id) => {
      const m = byId.get(id);
      return m ? displayLabelFor(m) : id;
    });
    setProviderBadge(t('providerMultiBadge', { count: checked.length }), false, names.join(' + '));
  } else {
    const onlyId = checked[0] || primaryProvider;
    const m = byId.get(onlyId);
    const label = m ? displayLabelFor(m) : onlyId;
    setProviderBadge(label, onlyId === 'mock');
  }
  updateProviderSummary();
}

function updateProviderSummary(): void {
  const checked = orderedCheckedIds();
  const el = $('#provider-summary');
  el.textContent =
    checked.length > 1
      ? t('providerSummaryMulti', { count: checked.length })
      : t('providerSummarySingle');
}

function makeConfigRow(labelText: string, control: HTMLElement): HTMLLabelElement {
  const row = document.createElement('label');
  row.className = 'row';
  const span = document.createElement('span');
  span.textContent = labelText;
  row.append(span, control);
  return row;
}

function makeInput(
  type: string,
  value: string,
  placeholder: string,
  onInput: (val: string) => void
): HTMLInputElement {
  const inp = document.createElement('input');
  inp.type = type;
  inp.value = value;
  inp.placeholder = placeholder;
  inp.addEventListener('input', () => {
    onInput(inp.value);
    void persistSettings();
  });
  inp.addEventListener('change', () => {
    onInput(inp.value);
    void saveNow();
  });
  return inp;
}

function makeApiSelect(
  value: 'chat-completions' | 'responses',
  onChange: (val: 'chat-completions' | 'responses') => void
): HTMLSelectElement {
  const sel = document.createElement('select');
  fillSelect(sel, [
    { value: 'chat-completions', label: 'chat/completions' },
    { value: 'responses', label: 'responses' },
  ]);
  sel.value = value;
  sel.addEventListener('change', () => {
    onChange(sel.value as 'chat-completions' | 'responses');
    void saveNow();
  });
  return sel;
}

function buildConfigDrawer(meta: ProviderMeta, nameEl: HTMLSpanElement): HTMLDivElement | null {
  if (!meta.needsConfig) return null;
  const wrap = document.createElement('div');
  wrap.className = 'pitem-cfg';

  let footNote = '';

  if (meta.id === 'deepl') {
    wrap.append(
      makeConfigRow(
        t('fldDeeplKey'),
        makeInput('password', deeplDraft.apiKey, t('phDeeplKey'), (v) => {
          deeplDraft.apiKey = v;
        })
      ),
      makeConfigRow(
        t('fldDeeplUrl'),
        makeInput('text', deeplDraft.baseURL, t('phDeeplUrl'), (v) => {
          deeplDraft.baseURL = v;
        })
      )
    );
    footNote = t('noteDeepl');
  } else if (meta.id === 'youdao') {
    wrap.append(
      makeConfigRow(
        t('fldAppKey'),
        makeInput('text', youdaoDraft.appKey, t('phYoudaoKey'), (v) => {
          youdaoDraft.appKey = v;
        })
      ),
      makeConfigRow(
        t('fldSecret'),
        makeInput('password', youdaoDraft.appSecret, t('phYoudaoSecret'), (v) => {
          youdaoDraft.appSecret = v;
        })
      )
    );
    footNote = t('noteYoudao');
  } else if (meta.id === 'baidu') {
    wrap.append(
      makeConfigRow(
        t('fldAppId'),
        makeInput('text', baiduDraft.appId, t('phBaiduId'), (v) => {
          baiduDraft.appId = v;
        })
      ),
      makeConfigRow(
        t('fldSecret'),
        makeInput('password', baiduDraft.secretKey, t('phBaiduSecret'), (v) => {
          baiduDraft.secretKey = v;
        })
      )
    );
    footNote = t('noteBaidu');
  } else if (meta.id === 'tencent') {
    wrap.append(
      makeConfigRow(
        'SecretId',
        makeInput('text', tencentDraft.secretId, t('phTencentId'), (v) => {
          tencentDraft.secretId = v;
        })
      ),
      makeConfigRow(
        'SecretKey',
        makeInput('password', tencentDraft.secretKey, t('phTencentSecret'), (v) => {
          tencentDraft.secretKey = v;
        })
      ),
      makeConfigRow(
        t('fldRegion'),
        makeInput('text', tencentDraft.region, 'ap-beijing', (v) => {
          tencentDraft.region = v;
        })
      )
    );
    footNote = t('noteTencent');
  } else if (meta.id === 'llm' || meta.customLLM) {
    const profile = meta.customLLM ? customLLMs.find((c) => c.id === meta.id) : undefined;
    if (meta.customLLM && !profile) return null;
    const cfg: LLMConfig = profile ?? llmDraft;

    const matched = matchLLMPreset(cfg.baseURL);
    const presetSel = document.createElement('select');
    fillSelect(presetSel, [
      { value: '', label: t('presetSelectPlaceholder') },
      ...LLM_PRESETS.map((p) => ({ value: p.id, label: presetLabel(p) + (p.noKey ? t('presetLocalTag') : '') })),
    ]);
    presetSel.value = matched?.id ?? '';

    let nameInp: HTMLInputElement | null = null;
    if (profile) {
      nameInp = makeInput('text', profile.name, t('phLlmName'), (v) => {
        profile.name = v;
        nameEl.textContent = displayLabelFor(meta);
        updateHeaderBadge();
        renderFallbackOptions(primaryProvider, $<HTMLSelectElement>('#set-fallback').value);
      });
    }

    const datalistId = 'tb-models-' + meta.id.replace(/[^a-zA-Z0-9_-]/g, '_');
    const modelList = document.createElement('datalist');
    modelList.id = datalistId;
    const fillModelList = (preset?: LLMPreset): void => {
      modelList.textContent = '';
      const models = preset ? preset.models : LLM_PRESETS.flatMap((p) => p.models.slice(0, 2));
      for (const m of new Set(models)) {
        const opt = document.createElement('option');
        opt.value = m;
        modelList.appendChild(opt);
      }
    };
    fillModelList(matched);

    const keyInp = makeInput(
      'password',
      cfg.apiKey,
      isLocalLLMUrl(cfg.baseURL) ? t('phLlmKeyLocal') : 'sk-…',
      (v) => {
        cfg.apiKey = v;
      }
    );
    keyInp.dataset.field = 'apiKey';

    const urlInp = makeInput('text', cfg.baseURL, 'https://api.openai.com/v1', (v) => {
      cfg.baseURL = v;
      const hit = matchLLMPreset(v);
      presetSel.value = hit?.id ?? '';
      fillModelList(hit);
      keyInp.placeholder = isLocalLLMUrl(v) ? t('phLlmKeyLocal') : 'sk-…';
    });

    const apiSel = makeApiSelect(cfg.api, (v) => {
      cfg.api = v;
    });

    const modelInp = makeInput(
      'text',
      cfg.model,
      matched?.id === 'volcengine' ? t('phArkModel') : t('phLlmModel'),
      (v) => {
        cfg.model = v;
        nameEl.textContent = displayLabelFor(meta);
        updateHeaderBadge();
      }
    );
    modelInp.setAttribute('list', datalistId);
    modelInp.dataset.field = 'model';

    const tempInp = makeInput('number', String(cfg.temperature), '0.2', (v) => {
      cfg.temperature = normalizeTemperature(v);
    });
    tempInp.min = '0';
    tempInp.max = '2';
    tempInp.step = '0.1';

    presetSel.addEventListener('change', () => {
      const preset = LLM_PRESETS.find((p) => p.id === presetSel.value);
      if (!preset) return;
      cfg.baseURL = preset.baseURL;
      cfg.api = preset.api;
      cfg.model = preset.model;
      urlInp.value = preset.baseURL;
      apiSel.value = preset.api;
      modelInp.value = preset.model;
      modelInp.placeholder = preset.id === 'volcengine' ? t('phArkModel') : t('phLlmModel');
      keyInp.placeholder = preset.noKey ? t('phLlmKeyLocal') : 'sk-…';
      fillModelList(preset);

      if (profile && nameInp) {
        const curName = profile.name.trim();
        const isGeneric =
          !curName ||
          /^LLM\s*#\d+$/i.test(curName) ||
          curName === '自定义 LLM' ||
          curName === 'Custom LLM' ||
          LLM_PRESETS.some((p) => p.name === curName || p.nameEn === curName);
        if (isGeneric) {
          profile.name = presetLabel(preset);
          nameInp.value = presetLabel(preset);
        }
        renderFallbackOptions(primaryProvider, $<HTMLSelectElement>('#set-fallback').value);
      }
      nameEl.textContent = displayLabelFor(meta);
      updateHeaderBadge();
      void saveNow();
      hint(t('presetApplied', { name: presetLabel(preset) }), true);
    });

    wrap.appendChild(makeConfigRow(t('fldPreset'), presetSel));
    if (nameInp) wrap.appendChild(makeConfigRow(t('fldName'), nameInp));
    wrap.append(
      makeConfigRow(t('fldBaseUrl'), urlInp),
      makeConfigRow(t('fldApi'), apiSel),
      makeConfigRow(t('fldModel'), modelInp),
      modelList,
      makeConfigRow(t('fldApiKey'), keyInp),
      makeConfigRow(t('fldTemp'), tempInp)
    );
    footNote = meta.id === 'llm' ? t('noteLlmMain') : t('noteLlmCustom');
  }

  const foot = document.createElement('div');
  foot.className = 'pitem-cfg-foot';
  const note = document.createElement('div');
  note.className = 'muted note';
  note.textContent = footNote;

  const testBtn = document.createElement('button');
  testBtn.className = 'mini';
  testBtn.type = 'button';
  testBtn.textContent = t('btnTest');
  testBtn.title = t('btnTestTitle');
  testBtn.addEventListener('click', () => void testProvider(meta.id, displayLabelFor(meta), testBtn));

  foot.append(note, testBtn);
  wrap.appendChild(foot);
  return wrap;
}

function renderProviderList(): void {
  const box = $('#provider-list');
  box.textContent = '';
  const metas = allCurrentMetas();

  metas.forEach((meta, idx) => {
    const enabled = checkedProviders.has(meta.id);
    const isPrimary = primaryProvider === meta.id;
    const isOpen = expandedConfigs.has(meta.id);

    const item = document.createElement('div');
    item.className =
      'pitem' +
      (enabled ? ' enabled' : '') +
      (isPrimary ? ' primary' : '') +
      (isOpen ? ' open' : '');
    item.dataset.provider = meta.id;

    const row = document.createElement('div');
    row.className = 'pitem-row';

    const checkLabel = document.createElement('label');
    checkLabel.className = 'pitem-check';

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = enabled;
    cb.addEventListener('change', () => {
      if (!cb.checked) {
        if (checkedProviders.size <= 1 && checkedProviders.has(meta.id)) {
          cb.checked = true;
          hint(t('providerKeepOne'), false);
          return;
        }
        checkedProviders.delete(meta.id);
        if (primaryProvider === meta.id) {
          primaryProvider = orderedCheckedIds()[0] || 'google';
        }
      } else {
        checkedProviders.add(meta.id);
        if (meta.needsConfig && isConfigEmpty(meta.id)) {
          expandedConfigs.add(meta.id);
        }
      }
      renderProviderList();
      renderFallbackOptions(primaryProvider, $<HTMLSelectElement>('#set-fallback').value);
      updateHeaderBadge();
      void saveNow();
    });

    const nameEl = document.createElement('span');
    nameEl.className = 'pitem-name';
    nameEl.textContent = displayLabelFor(meta);
    nameEl.title = displayLabelFor(meta);

    checkLabel.append(cb, nameEl);

    if (isPrimary) {
      const pill = document.createElement('span');
      pill.className = 'pitem-pill main';
      pill.textContent = t('pillMain');
      checkLabel.appendChild(pill);
    } else if (meta.id === 'llm') {
      const pill = document.createElement('span');
      pill.className = 'pitem-pill llm';
      pill.textContent = t('pillOcr');
      pill.title = t('pillOcrTitle');
      checkLabel.appendChild(pill);
    } else if (meta.customLLM) {
      const pill = document.createElement('span');
      pill.className = 'pitem-pill llm';
      pill.textContent = t('pillLlm');
      checkLabel.appendChild(pill);
    }

    const btns = document.createElement('span');
    btns.className = 'pitem-btns';

    if (meta.needsConfig) {
      const cfgBtn = document.createElement('button');
      cfgBtn.type = 'button';
      cfgBtn.className = 'pitem-btn cfg' + (isOpen ? ' open' : '');
      cfgBtn.textContent = '⚙';
      cfgBtn.title = t('btnCfgTitle');
      cfgBtn.addEventListener('click', () => {
        if (expandedConfigs.has(meta.id)) {
          expandedConfigs.delete(meta.id);
          item.classList.remove('open');
          cfgBtn.classList.remove('open');
        } else {
          expandedConfigs.add(meta.id);
          item.classList.add('open');
          cfgBtn.classList.add('open');
        }
      });
      btns.appendChild(cfgBtn);
    }

    const starBtn = document.createElement('button');
    starBtn.type = 'button';
    starBtn.className = 'pitem-btn star' + (isPrimary ? ' active' : '');
    starBtn.textContent = isPrimary ? '★' : '☆';
    starBtn.title = isPrimary ? t('btnStarActiveTitle') : t('btnStarTitle');
    starBtn.addEventListener('click', () => {
      primaryProvider = meta.id;
      checkedProviders.add(meta.id);
      renderProviderList();
      renderFallbackOptions(primaryProvider, $<HTMLSelectElement>('#set-fallback').value);
      updateHeaderBadge();
      void saveNow();
    });
    btns.appendChild(starBtn);

    const upBtn = document.createElement('button');
    upBtn.type = 'button';
    upBtn.className = 'pitem-btn';
    upBtn.textContent = '↑';
    upBtn.title = t('btnMoveUpTitle');
    upBtn.disabled = idx === 0;
    upBtn.addEventListener('click', () => moveProvider(meta.id, -1));
    btns.appendChild(upBtn);

    const downBtn = document.createElement('button');
    downBtn.type = 'button';
    downBtn.className = 'pitem-btn';
    downBtn.textContent = '↓';
    downBtn.title = t('btnMoveDownTitle');
    downBtn.disabled = idx === metas.length - 1;
    downBtn.addEventListener('click', () => moveProvider(meta.id, 1));
    btns.appendChild(downBtn);

    if (meta.customLLM) {
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'pitem-btn del';
      delBtn.textContent = '✕';
      delBtn.title = t('btnDeleteLlmTitle');
      delBtn.addEventListener('click', () => removeCustomLLM(meta.id));
      btns.appendChild(delBtn);
    }

    row.append(checkLabel, btns);
    item.appendChild(row);

    const cfgDrawer = buildConfigDrawer(meta, nameEl);
    if (cfgDrawer) item.appendChild(cfgDrawer);

    box.appendChild(item);
  });
}

function moveProvider(id: string, delta: -1 | 1): void {
  const i = providerOrder.indexOf(id);
  const target = i + delta;
  if (i < 0 || target < 0 || target >= providerOrder.length) return;
  [providerOrder[i], providerOrder[target]] = [providerOrder[target], providerOrder[i]];
  renderProviderList();
  updateHeaderBadge();
  void saveNow();
}

function setPresetBarOpen(open: boolean): void {
  const bar = $('#llm-preset-bar');
  const btn = $('#btn-add-llm');
  bar.classList.toggle('hidden', !open);
  btn.classList.toggle('active', open);
}

function renderPresetBar(): void {
  const bar = $('#llm-preset-bar');
  bar.textContent = '';

  const title = document.createElement('div');
  title.className = 'preset-bar-title';
  title.textContent = t('presetBarTitle');

  const chips = document.createElement('div');
  chips.className = 'preset-chips';

  for (const preset of LLM_PRESETS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'preset-chip' + (preset.noKey ? ' local' : '');
    btn.textContent = presetLabel(preset);
    btn.title = `${preset.baseURL} · ${preset.model}${preset.noKey ? t('presetLocalTip') : ''}`;
    btn.addEventListener('click', () => {
      setPresetBarOpen(false);
      addCustomLLM(preset);
    });
    chips.appendChild(btn);
  }

  const blank = document.createElement('button');
  blank.type = 'button';
  blank.className = 'preset-chip custom';
  blank.textContent = t('presetBlank');
  blank.title = t('presetBlankTitle');
  blank.addEventListener('click', () => {
    setPresetBarOpen(false);
    addCustomLLM();
  });
  chips.appendChild(blank);

  bar.append(title, chips);
}

function addCustomLLM(preset?: LLMPreset): void {
  const slug = preset ? preset.id : 'custom';
  const id = `llm:${slug}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 4)}`;
  const profile: CustomLLMProfile = {
    id,
    name: preset ? presetLabel(preset) : `LLM #${customLLMs.length + 2}`,
    baseURL: preset ? preset.baseURL : 'https://api.openai.com/v1',
    apiKey: '',
    model: preset ? preset.model : '',
    api: preset ? preset.api : 'chat-completions',
    temperature: 0.2,
  };
  customLLMs.push(profile);
  const mockIdx = providerOrder.indexOf('mock');
  if (mockIdx >= 0) providerOrder.splice(mockIdx, 0, id);
  else providerOrder.push(id);
  checkedProviders.add(id);
  expandedConfigs.add(id);
  renderProviderList();
  renderAIPromptList();
  renderFallbackOptions(primaryProvider, $<HTMLSelectElement>('#set-fallback').value);
  updateHeaderBadge();
  void saveNow();
  const rowEl = document.querySelector<HTMLElement>(`.pitem[data-provider="${id}"]`);
  rowEl?.scrollIntoView({ block: 'nearest' });
  const focusSel = preset?.noKey ? 'input[data-field="model"]' : 'input[data-field="apiKey"]';
  rowEl?.querySelector<HTMLInputElement>(focusSel)?.focus();
  if (preset) {
    const pname = presetLabel(preset);
    hint(
      preset.noKey
        ? t('presetAddedLocal', { name: pname })
        : t('presetAdded', { name: pname }),
      true
    );
  }
}

function removeCustomLLM(id: string): void {
  customLLMs = customLLMs.filter((c) => c.id !== id);
  providerOrder = providerOrder.filter((x) => x !== id);
  checkedProviders.delete(id);
  expandedConfigs.delete(id);
  if (checkedProviders.size === 0) checkedProviders.add('google');
  if (primaryProvider === id) primaryProvider = orderedCheckedIds()[0] || 'google';
  renderProviderList();
  renderAIPromptList();
  renderFallbackOptions(primaryProvider, $<HTMLSelectElement>('#set-fallback').value);
  updateHeaderBadge();
  void saveNow();
}

$('#btn-add-llm').addEventListener('click', () => {
  const isHidden = $('#llm-preset-bar').classList.contains('hidden');
  setPresetBarOpen(isHidden);
});

function normalizeHotkey(hk: HotkeyConfig | null | undefined): HotkeyConfig {
  if (!hk) return { ctrl: false, alt: true, shift: false, meta: false, key: '', codes: ['KeyT'] };
  return {
    ctrl: !!hk.ctrl,
    alt: !!hk.alt,
    shift: !!hk.shift,
    meta: !!hk.meta,
    key: '',
    codes: hotkeyCodes(hk),
  };
}

function fillSelect(sel: HTMLSelectElement, options: Array<{ value: string; label: string }>): void {
  sel.textContent = '';
  for (const o of options) {
    const opt = document.createElement('option');
    opt.value = o.value;
    opt.textContent = o.label;
    sel.appendChild(opt);
  }
}

function renderFallbackOptions(mainId: string, fallbackId: string): void {
  const sel = $<HTMLSelectElement>('#set-fallback');
  const options = allCurrentMetas().filter((p) => p.id !== 'mock' && p.id !== mainId);
  fillSelect(
    sel,
    options.map((p) => ({ value: p.id, label: displayLabelFor(p) }))
  );
  const ids = options.map((p) => p.id);
  const chosen = ids.includes(fallbackId)
    ? fallbackId
    : ids.includes('bing')
      ? 'bing'
      : ids.includes('google')
        ? 'google'
        : (ids[0] ?? 'google');
  if (ids.length > 0) sel.value = chosen;
}

function applyTheme(theme: ThemeMode): void {
  document.body.dataset.theme = theme;
}

async function renderShortcuts(): Promise<void> {
  try {
    const commands = await chrome.commands.getAll();
    const get = (name: string): string =>
      commands.find((c) => c.name === name)?.shortcut || t('shortcutUnset');
    $('#shortcut-info').textContent = t('shortcutLine', {
      box: get('open-translate-box'),
      page: get('toggle-page-translate'),
      ocr: get('screenshot-ocr'),
    });
  } catch {
    $('#shortcut-info').textContent = t('shortcutReadFailed');
  }
}

function normalizeTemperature(raw: string): number {
  if (!raw.trim()) return 0.2;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 && n <= 2 ? n : 0.2;
}

// ---------------- 一键提问 AI 预设管理 ----------------

function cloneDefaultAIPrompts(): AIQuickPrompt[] {
  return DEFAULT_AI_PROMPTS.map((p) => ({
    ...p,
    hotkey: { ...p.hotkey, codes: p.hotkey.codes ? [...p.hotkey.codes] : [] },
  }));
}

function emptyHotkey(): HotkeyConfig {
  return { ctrl: false, alt: false, shift: false, meta: false, key: '', codes: [] };
}

function normalizeOptionalHotkey(hk: HotkeyConfig | null | undefined): HotkeyConfig {
  if (!isHotkeyValid(hk)) return emptyHotkey();
  const c = hk as HotkeyConfig;
  return {
    ctrl: !!c.ctrl,
    alt: !!c.alt,
    shift: !!c.shift,
    meta: !!c.meta,
    key: '',
    codes: hotkeyCodes(c),
  };
}

function hotkeySignature(hk: HotkeyConfig | null | undefined): string {
  if (!isHotkeyValid(hk)) return '';
  const m = hotkeyMods(hk as HotkeyConfig);
  const codes = [...hotkeyCodes(hk as HotkeyConfig)].sort().join('+');
  return `${m.ctrl ? 1 : 0}${m.alt ? 1 : 0}${m.shift ? 1 : 0}${m.meta ? 1 : 0}:${codes}`;
}

function hasHotkeyConflict(hk: HotkeyConfig, selfTarget: RecordTarget): boolean {
  const sig = hotkeySignature(hk);
  if (!sig) return false;
  if (selfTarget?.kind !== 'main' && hotkeySignature(hotkeyDraft) === sig) return true;
  for (const p of aiPrompts) {
    if (p.enabled === false) continue;
    if (selfTarget?.kind === 'ai' && selfTarget.id === p.id) continue;
    if (hotkeySignature(p.hotkey) === sig) return true;
  }
  return false;
}

function nextDefaultAIHotkey(): HotkeyConfig {
  const used = new Set<string>();
  const mainSig = hotkeySignature(hotkeyDraft);
  if (mainSig) used.add(mainSig);
  for (const p of aiPrompts) {
    const s = hotkeySignature(p.hotkey);
    if (s) used.add(s);
  }
  for (let d = 1; d <= 9; d++) {
    const cand: HotkeyConfig = {
      ctrl: false,
      alt: true,
      shift: false,
      meta: false,
      key: '',
      codes: ['Digit' + d],
    };
    if (!used.has(hotkeySignature(cand))) return cand;
  }
  return emptyHotkey();
}

function aiLLMOptions(): Array<{ value: string; label: string }> {
  const opts: Array<{ value: string; label: string }> = [
    { value: '', label: t('aiProviderAuto') },
    {
      value: 'llm',
      label: llmDraft.model.trim() ? `LLM · ${llmDraft.model.trim()}` : providerLabel('llm'),
    },
  ];
  for (const c of customLLMs) {
    const name = c.name.trim() || t('provCustomDefault');
    opts.push({
      value: c.id,
      label: c.model.trim() ? `${name} · ${c.model.trim()}` : name,
    });
  }
  return opts;
}

async function testAIPrompt(item: AIQuickPrompt, btn?: HTMLButtonElement): Promise<void> {
  if (testing) return;
  testing = true;
  if (btn) btn.disabled = true;
  const label = item.name.trim() || item.id;
  try {
    await flushSave(false);
    hint(t('aiTesting', { name: label }), true);
    const r = await send<AskAIResponse>({
      type: 'ASK_AI',
      text: 'ephemeral',
      prompt: item.prompt,
      provider: item.provider || undefined,
    });
    if (r?.ok && r.answer) {
      hint(t('aiTestOk', { name: label, preview: r.answer.slice(0, 32) }), true, true);
    } else {
      hint(t('aiTestFailed', { name: label, err: r?.error || t('unknownError') }), false);
    }
  } catch (e) {
    hint(t('aiTestFailed', { name: label, err: (e as Error).message }), false);
  } finally {
    testing = false;
    if (btn) btn.disabled = false;
  }
}

function renderAIPromptList(): void {
  const box = $('#ai-prompt-list');
  box.textContent = '';
  const lang = getUILang();

  if (aiPrompts.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'ai-empty';
    empty.textContent = t('aiPromptsEmpty');
    box.appendChild(empty);
    return;
  }

  const llmOpts = aiLLMOptions();
  for (const item of aiPrompts) {
    const enabled = item.enabled !== false;
    const isOpen = expandedAiPrompts.has(item.id);
    const isRec = recordingTarget?.kind === 'ai' && recordingTarget.id === item.id;

    const card = document.createElement('div');
    card.className = 'pitem' + (enabled ? ' enabled' : '') + (isOpen ? ' open' : '');
    card.dataset.aiId = item.id;

    const row = document.createElement('div');
    row.className = 'pitem-row';

    const checkLabel = document.createElement('label');
    checkLabel.className = 'pitem-check';

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = enabled;
    cb.addEventListener('change', () => {
      item.enabled = cb.checked;
      card.classList.toggle('enabled', cb.checked);
      void saveNow();
    });

    const nameEl = document.createElement('span');
    nameEl.className = 'pitem-name';
    nameEl.textContent = item.name.trim() || item.id;
    nameEl.title = item.prompt || nameEl.textContent;

    const hkPill = document.createElement('span');
    hkPill.className = 'pitem-hk';
    hkPill.dataset.aiPill = item.id;
    hkPill.textContent = hotkeyLabel(item.hotkey, lang);

    checkLabel.append(cb, nameEl, hkPill);

    const btns = document.createElement('span');
    btns.className = 'pitem-btns';

    const cfgBtn = document.createElement('button');
    cfgBtn.type = 'button';
    cfgBtn.className = 'pitem-btn cfg' + (isOpen ? ' open' : '');
    cfgBtn.textContent = '⚙';
    cfgBtn.title = t('btnCfgTitle');
    cfgBtn.addEventListener('click', () => {
      if (expandedAiPrompts.has(item.id)) {
        expandedAiPrompts.delete(item.id);
        card.classList.remove('open');
        cfgBtn.classList.remove('open');
      } else {
        expandedAiPrompts.add(item.id);
        card.classList.add('open');
        cfgBtn.classList.add('open');
      }
    });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'pitem-btn del';
    delBtn.textContent = '✕';
    delBtn.title = t('aiBtnDeleteTitle');
    delBtn.addEventListener('click', () => {
      if (recordingTarget?.kind === 'ai' && recordingTarget.id === item.id) {
        setRecordingTarget(null);
      }
      aiPrompts = aiPrompts.filter((p) => p.id !== item.id);
      expandedAiPrompts.delete(item.id);
      renderAIPromptList();
      void saveNow();
    });

    btns.append(cfgBtn, delBtn);
    row.append(checkLabel, btns);
    card.appendChild(row);

    // 展开编辑抽屉
    const drawer = document.createElement('div');
    drawer.className = 'pitem-cfg';

    const nameInp = makeInput('text', item.name, t('phAiName'), (v) => {
      item.name = v;
      nameEl.textContent = v.trim() || item.id;
    });

    // 快捷键录制行
    const hkWrap = document.createElement('div');
    hkWrap.className = 'ai-hk-inline';
    const hkVal = document.createElement('span');
    hkVal.className = 'hk-value';
    hkVal.dataset.aiHk = item.id;
    hkVal.textContent = isRec ? t('hkWaiting') : hotkeyLabel(item.hotkey, lang);

    const recBtn = document.createElement('button');
    recBtn.type = 'button';
    recBtn.className = 'mini ai-hk-rec-btn' + (isRec ? ' recording' : '');
    recBtn.dataset.aiRec = item.id;
    recBtn.textContent = isRec ? t('hkBtnRecording') : t('aiBtnRecord');
    recBtn.title = t('hkBtnRecordTitle');
    recBtn.addEventListener('click', () => {
      const same = recordingTarget?.kind === 'ai' && recordingTarget.id === item.id;
      setRecordingTarget(same ? null : { kind: 'ai', id: item.id });
    });

    const clearHkBtn = document.createElement('button');
    clearHkBtn.type = 'button';
    clearHkBtn.className = 'mini';
    clearHkBtn.textContent = '✕';
    clearHkBtn.title = t('btnClear');
    clearHkBtn.addEventListener('click', () => {
      if (recordingTarget?.kind === 'ai' && recordingTarget.id === item.id) {
        setRecordingTarget(null);
      }
      item.hotkey = emptyHotkey();
      const lbl = hotkeyLabel(item.hotkey, getUILang());
      hkVal.textContent = lbl;
      hkPill.textContent = lbl;
      void saveNow();
    });
    hkWrap.append(hkVal, recBtn, clearHkBtn);

    // 提示词文本域
    const promptTa = document.createElement('textarea');
    promptTa.rows = 2;
    promptTa.value = item.prompt;
    promptTa.placeholder = t('phAiPrompt');
    promptTa.dataset.field = 'prompt';
    promptTa.addEventListener('input', () => {
      item.prompt = promptTa.value;
      nameEl.title = item.prompt || nameEl.textContent || '';
      void persistSettings();
    });
    promptTa.addEventListener('change', () => {
      item.prompt = promptTa.value;
      void saveNow();
    });

    // 模型选择
    const provSel = document.createElement('select');
    fillSelect(provSel, llmOpts);
    provSel.value = llmOpts.some((o) => o.value === (item.provider || ''))
      ? (item.provider || '')
      : '';
    provSel.addEventListener('change', () => {
      item.provider = provSel.value;
      void saveNow();
    });

    const foot = document.createElement('div');
    foot.className = 'pitem-cfg-foot';
    const note = document.createElement('div');
    note.className = 'muted note';
    note.textContent = t('aiPromptNoteDrawer');
    const testBtn = document.createElement('button');
    testBtn.type = 'button';
    testBtn.className = 'mini';
    testBtn.textContent = t('btnTest');
    testBtn.title = t('aiTestBtnTitle');
    testBtn.addEventListener('click', () => void testAIPrompt(item, testBtn));
    foot.append(note, testBtn);

    drawer.append(
      makeConfigRow(t('fldAiName'), nameInp),
      makeConfigRow(t('fldAiHotkey'), hkWrap),
      makeConfigRow(t('fldAiPrompt'), promptTa),
      makeConfigRow(t('fldAiProvider'), provSel),
      foot
    );
    card.appendChild(drawer);
    box.appendChild(card);
  }
}

$('#btn-add-ai').addEventListener('click', () => {
  const id = `ask:${Date.now().toString(36)}${Math.random().toString(36).slice(2, 4)}`;
  const name = t('aiPromptDefaultName', { n: aiPrompts.length + 1 });
  const item: AIQuickPrompt = {
    id,
    name,
    prompt: '',
    hotkey: nextDefaultAIHotkey(),
    enabled: true,
    provider: '',
  };
  aiPrompts.push(item);
  expandedAiPrompts.add(id);
  renderAIPromptList();
  void saveNow(false);
  const rowEl = document.querySelector<HTMLElement>(`.pitem[data-ai-id="${id}"]`);
  rowEl?.scrollIntoView({ block: 'nearest' });
  rowEl?.querySelector<HTMLTextAreaElement>('textarea[data-field="prompt"]')?.focus();
  hint(t('aiPromptAdded', { name }), true);
});

$('#btn-reset-ai').addEventListener('click', () => {
  if (recordingTarget?.kind === 'ai') setRecordingTarget(null);
  aiPrompts = cloneDefaultAIPrompts();
  expandedAiPrompts.clear();
  renderAIPromptList();
  void saveNow(false);
  hint(t('aiPromptsResetOk'), true);
});

// ---------------- 自定义热键「录制」（主热键 + 一键提问 AI 统一录制） ----------------

function renderHotkey(): void {
  const cur = $('#hk-current');
  const mainRec = recordingTarget?.kind === 'main';
  cur.textContent = hotkeyLabel(hotkeyDraft, getUILang());
  const noMod = !hotkeyDraft.ctrl && !hotkeyDraft.alt && !hotkeyDraft.shift && !hotkeyDraft.meta;
  cur.classList.toggle('warn', noMod && (hotkeyDraft.codes?.length ?? 0) > 0);
  const btn = $<HTMLButtonElement>('#hk-record');
  btn.textContent = mainRec ? t('hkBtnRecording') : t('hkBtnRecord');
  btn.classList.toggle('recording', mainRec);
}

function renderRecordingPreview(): void {
  if (!recordingTarget) return;
  const lang = getUILang();
  const parts: string[] = [];
  if (recMods.ctrl) parts.push('Ctrl');
  if (recMods.alt) parts.push('Alt');
  if (recMods.shift) parts.push('Shift');
  if (recMods.meta) parts.push('Win/Cmd');
  parts.push(...recPeakCodes.map((c) => codeLabel(c, lang)));
  const preview = parts.length ? parts.join(' + ') + ' …' : t('hkWaiting');
  if (recordingTarget.kind === 'main') {
    $('#hk-current').textContent = preview;
    $<HTMLButtonElement>('#hk-record').classList.add('recording');
    $<HTMLButtonElement>('#hk-record').textContent = t('hkBtnRecording');
  } else {
    const valEl = document.querySelector<HTMLElement>(`[data-ai-hk="${recordingTarget.id}"]`);
    const recBtn = document.querySelector<HTMLButtonElement>(`[data-ai-rec="${recordingTarget.id}"]`);
    if (valEl) valEl.textContent = preview;
    if (recBtn) {
      recBtn.classList.add('recording');
      recBtn.textContent = t('hkBtnRecording');
    }
  }
}

function setRecordingTarget(target: RecordTarget): void {
  const prev = recordingTarget;
  recordingTarget = target;
  if (recTimeout !== undefined) {
    clearTimeout(recTimeout);
    recTimeout = undefined;
  }
  if (prev?.kind === 'ai' && (target?.kind !== 'ai' || target.id !== prev.id)) {
    renderAIPromptList();
  }
  if (target) {
    recPeakCodes = [];
    recHeld = new Set<string>();
    recMods = { ctrl: false, alt: false, shift: false, meta: false };
    renderHotkey();
    if (target.kind === 'ai') {
      expandedAiPrompts.add(target.id);
      renderAIPromptList();
    }
    renderRecordingPreview();
    recTimeout = window.setTimeout(() => {
      if (recordingTarget) {
        setRecordingTarget(null);
        hint(t('hkTimeout'), false);
      }
    }, 8000);
  } else {
    renderHotkey();
    if (prev?.kind === 'ai') renderAIPromptList();
  }
}

function onRecordKeyDown(e: KeyboardEvent): void {
  if (!recordingTarget) return;
  e.preventDefault();
  e.stopPropagation();

  if (e.code === 'Escape') {
    setRecordingTarget(null);
    hint(t('hkCancelled'), true);
    return;
  }
  if (e.repeat) return;

  const m = {
    ctrl: !!(e.ctrlKey || e.code === 'ControlLeft' || e.code === 'ControlRight'),
    alt: !!(e.altKey || e.code === 'AltLeft' || e.code === 'AltRight'),
    shift: !!(e.shiftKey || e.code === 'ShiftLeft' || e.code === 'ShiftRight'),
    meta: !!(e.metaKey || e.code === 'MetaLeft' || e.code === 'MetaRight'),
  };
  recMods.ctrl = recMods.ctrl || m.ctrl;
  recMods.alt = recMods.alt || m.alt;
  recMods.shift = recMods.shift || m.shift;
  recMods.meta = recMods.meta || m.meta;

  recHeld.add(e.code);
  if (!isModifierCode(e.code) && !recPeakCodes.includes(e.code)) {
    recPeakCodes.push(e.code);
  }
  renderRecordingPreview();
}

function onRecordKeyUp(e: KeyboardEvent): void {
  if (!recordingTarget) return;
  e.preventDefault();
  e.stopPropagation();
  recHeld.delete(e.code);
  // macOS 上按住 Meta(Cmd) 时释放非修饰键可能不会派发 keyup；松开 Meta 时清理残留的非修饰键
  if (e.code === 'MetaLeft' || e.code === 'MetaRight') {
    for (const code of [...recHeld]) {
      if (!isModifierCode(code)) recHeld.delete(code);
    }
  }
  if (recHeld.size > 0) return;

  const target = recordingTarget;
  const hasAny = recPeakCodes.length > 0 || recMods.ctrl || recMods.alt || recMods.shift || recMods.meta;
  setRecordingTarget(null);
  if (!hasAny) {
    hint(t('hkNoneCaptured'), false);
    return;
  }
  const recorded: HotkeyConfig = {
    ctrl: recMods.ctrl,
    alt: recMods.alt,
    shift: recMods.shift,
    meta: recMods.meta,
    key: '',
    codes: [...recPeakCodes],
  };
  const conflict = hasHotkeyConflict(recorded, target);
  if (target.kind === 'main') {
    hotkeyDraft = recorded;
    renderHotkey();
  } else {
    const item = aiPrompts.find((p) => p.id === target.id);
    if (item) item.hotkey = recorded;
    renderAIPromptList();
  }
  void saveNow(false);
  const label = hotkeyLabel(recorded, getUILang());
  hint(
    conflict ? t('aiHotkeyConflict', { label }) : t('hkRecorded', { label }),
    !conflict
  );
}

$('#hk-record').addEventListener('click', () =>
  setRecordingTarget(recordingTarget?.kind === 'main' ? null : { kind: 'main' })
);
$('#hk-alt-only').addEventListener('click', () => {
  setRecordingTarget(null);
  hotkeyDraft = { ctrl: false, alt: true, shift: false, meta: false, key: '', codes: [] };
  renderHotkey();
  void saveNow(false);
  hint(t('hkAltOnlyDone'), true);
});
$('#hk-reset').addEventListener('click', () => {
  setRecordingTarget(null);
  hotkeyDraft = { ctrl: false, alt: true, shift: false, meta: false, key: '', codes: ['KeyT'] };
  renderHotkey();
  void saveNow(false);
  hint(t('hkResetDone'), true);
});

window.addEventListener('blur', () => {
  if (recordingTarget) {
    setRecordingTarget(null);
    hint(t('hkBlurCancelled'), false);
  }
});

document.addEventListener('keydown', onRecordKeyDown, true);
document.addEventListener('keyup', onRecordKeyUp, true);

// ---------------- 设置持久化 ----------------

async function doSave(showSavedHint: boolean): Promise<void> {
  if (!initialized) return;
  const { settings = {} } = (await chrome.storage.local.get('settings')) as {
    settings?: Partial<Settings>;
  };
  const merged = { ...(settings as Record<string, unknown>) } as Settings;
  const orderedChecked = orderedCheckedIds();

  merged.provider = primaryProvider;
  merged.to = $<HTMLSelectElement>('#set-lang').value;
  merged.autoPopup = $<HTMLInputElement>('#set-autopopup').checked;
  merged.autoCloseOnLeave = $<HTMLInputElement>('#set-autoclose').checked;
  const rawSec = Number($<HTMLInputElement>('#set-autoclose-delay').value);
  const clampedSec = Number.isFinite(rawSec) ? Math.min(10, Math.max(0.1, rawSec)) : 0.5;
  merged.autoCloseDelayMs = Math.round(clampedSec * 1000);

  merged.autoFallback = $<HTMLInputElement>('#set-autofallback').checked;
  merged.fallbackProvider = $<HTMLSelectElement>('#set-fallback').value || 'bing';
  merged.tts = $<HTMLInputElement>('#set-tts').checked;
  merged.bilingual = $<HTMLInputElement>('#set-bilingual').checked;
  merged.llmStream = $<HTMLInputElement>('#set-llm-stream').checked;
  merged.theme = $<HTMLSelectElement>('#set-theme').value as ThemeMode;
  merged.uiLang = $<HTMLSelectElement>('#set-uilang').value as UILang;

  merged.multiProviders = orderedChecked;
  merged.multiEnabled = orderedChecked.length > 1;
  merged.providerOrder = [...providerOrder];

  merged.hotkey = { ...hotkeyDraft };
  merged.aiPrompts = aiPrompts.map((p) => ({
    id: p.id,
    name: p.name.trim() || p.id,
    prompt: p.prompt.trim(),
    hotkey: normalizeOptionalHotkey(p.hotkey),
    enabled: p.enabled !== false,
    provider: (p.provider || '').trim(),
  }));

  merged.llm = {
    baseURL: llmDraft.baseURL.trim().replace(/\/+$/, ''),
    apiKey: llmDraft.apiKey.trim(),
    model: llmDraft.model.trim(),
    api: llmDraft.api,
    temperature: llmDraft.temperature,
  };
  merged.customLLMs = customLLMs.map((c) => ({
    id: c.id,
    name: c.name.trim() || t('provCustomDefault'),
    baseURL: c.baseURL.trim().replace(/\/+$/, ''),
    apiKey: c.apiKey.trim(),
    model: c.model.trim(),
    api: c.api,
    temperature: c.temperature,
  }));
  merged.deepl = {
    apiKey: deeplDraft.apiKey.trim(),
    baseURL: deeplDraft.baseURL.trim().replace(/\/+$/, ''),
  };
  merged.youdao = {
    appKey: youdaoDraft.appKey.trim(),
    appSecret: youdaoDraft.appSecret.trim(),
  };
  merged.baidu = {
    appId: baiduDraft.appId.trim(),
    secretKey: baiduDraft.secretKey.trim(),
  };
  merged.tencent = {
    secretId: tencentDraft.secretId.trim(),
    secretKey: tencentDraft.secretKey.trim(),
    region: tencentDraft.region.trim() || 'ap-beijing',
  };

  await chrome.storage.local.set({ settings: merged });
  if (showSavedHint && !testing) {
    hint(t('savedOk'), true);
  }
}

function enqueueSave(showSavedHint: boolean): Promise<void> {
  if (saveTimer !== undefined) {
    clearTimeout(saveTimer);
    saveTimer = undefined;
  }
  const resolvers = pendingSaves;
  pendingSaves = [];
  pendingHint = false;
  saveChain = saveChain
    .then(() => doSave(showSavedHint))
    .catch(() => undefined)
    .then(() => resolvers.forEach((fn) => fn()));
  return saveChain;
}

function saveNow(showSavedHint = true): Promise<void> {
  if (!initialized) return Promise.resolve();
  return enqueueSave(showSavedHint);
}

function persistSettings(showSavedHint = true): Promise<void> {
  if (!initialized) return Promise.resolve();
  return new Promise<void>((resolve) => {
    pendingSaves.push(() => resolve());
    if (showSavedHint) pendingHint = true;
    if (saveTimer !== undefined) clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => {
      saveTimer = undefined;
      void enqueueSave(pendingHint);
    }, 150);
  });
}

function flushSave(showSavedHint = false): Promise<void> {
  if (!initialized) return Promise.resolve();
  if (saveTimer !== undefined || pendingSaves.length > 0) {
    return enqueueSave(showSavedHint);
  }
  return saveChain;
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') void flushSave(false);
});
window.addEventListener('pagehide', () => {
  void flushSave(false);
});

function hint(text: string, ok: boolean, mathPreview = false): void {
  const bar = $('#toast-bar');
  const el = $('#toast-text');
  if (mathPreview) renderLatex(el, text);
  else el.textContent = text;
  el.className = 'hint' + (ok ? '' : ' err');
  bar.classList.toggle('hidden', !text);
  if (hintTimer !== undefined) clearTimeout(hintTimer);
  if (!text) return;
  hintTimer = window.setTimeout(() => {
    el.textContent = '';
    el.className = 'hint';
    bar.classList.add('hidden');
  }, 4000);
}

for (const id of ['#set-lang', '#set-autopopup', '#set-bilingual', '#set-llm-stream', '#set-fallback']) {
  $(id).addEventListener('change', () => void saveNow());
}

$('#set-autoclose').addEventListener('change', () => {
  $<HTMLInputElement>('#set-autoclose-delay').disabled =
    !$<HTMLInputElement>('#set-autoclose').checked;
  void saveNow();
});

$('#set-autoclose-delay').addEventListener('input', () => void persistSettings());
$('#set-autoclose-delay').addEventListener('change', () => {
  const inp = $<HTMLInputElement>('#set-autoclose-delay');
  const sec = Number(inp.value);
  const clamped = Number.isFinite(sec) ? Math.min(10, Math.max(0.1, sec)) : 0.5;
  inp.value = String(Number(clamped.toFixed(1)));
  void saveNow();
});

$('#set-tts').addEventListener('change', () => {
  ttsEnabled = $<HTMLInputElement>('#set-tts').checked;
  void saveNow();
});

$('#set-autofallback').addEventListener('change', () => {
  $<HTMLSelectElement>('#set-fallback').disabled =
    !$<HTMLInputElement>('#set-autofallback').checked;
  void saveNow();
});

$('#set-theme').addEventListener('change', () => {
  applyTheme($<HTMLSelectElement>('#set-theme').value as ThemeMode);
  void saveNow();
});

$('#set-uilang').addEventListener('change', () => {
  refreshUIForLang($<HTMLSelectElement>('#set-uilang').value as UILang);
  void saveNow();
});

// ---------------- 弹窗兜底 / 工具按钮 ----------------

function bindQuickAction(sel: string, type: string): void {
  $(sel).addEventListener('click', async () => {
    await flushSave(false);
    const r = await send<SimpleResponse>({ type });
    if (r?.ok) {
      window.close();
    } else {
      hint(r?.error || t('pageNotSupported'), false);
    }
  });
}

bindQuickAction('#btn-open', 'OPEN_BOX_ACTIVE');
bindQuickAction('#btn-page', 'OPEN_PAGE_ACTIVE');
bindQuickAction('#btn-ocr', 'START_OCR_ACTIVE');

$('#btn-hotkey-test').addEventListener('click', async () => {
  await flushSave(false);
  void chrome.tabs.create({ url: chrome.runtime.getURL('test/hotkey-test.html') });
  window.close();
});

$('#btn-clear-cache').addEventListener('click', async () => {
  const r = await send<SimpleResponse>({ type: 'CLEAR_CACHE' });
  if (r?.ok) hint(t('cacheCleared', { count: r.count ?? 0 }), true);
  else hint(t('cacheClearFailed', { err: r?.error || t('unknownError') }), false);
});

async function testProvider(
  providerId: string,
  label: string,
  btn?: HTMLButtonElement
): Promise<void> {
  if (testing) return;
  testing = true;
  if (btn) btn.disabled = true;
  try {
    await flushSave(false);
    hint(t('testingProvider', { label }), true);
    const r = await send<TranslateResponse>({
      type: 'TRANSLATE_BATCH',
      texts: ['hello, world'],
      provider: providerId,
      noCache: true,
      noFallback: true,
    });
    if (r?.ok) {
      hint(t('testOk', { label, preview: (r.results?.[0] ?? '').slice(0, 30) }), true, true);
    } else {
      hint(t('testFailed', { label, err: r?.error || t('unknownError') }), false);
    }
  } catch (e) {
    hint(t('testFailed', { label, err: (e as Error).message }), false);
  } finally {
    testing = false;
    if (btn) btn.disabled = false;
  }
}

$('#btn-test').addEventListener('click', () => {
  const meta = allCurrentMetas().find((m) => m.id === primaryProvider);
  const label = meta ? displayLabelFor(meta) : primaryProvider;
  void testProvider(primaryProvider, label, $<HTMLButtonElement>('#btn-test'));
});

// ---------------- 生词本 ----------------

async function getWords(): Promise<StoredWord[]> {
  const { words = [] } = (await chrome.storage.local.get('words')) as { words?: StoredWord[] };
  return words;
}

function safeUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

async function copyWord(w: StoredWord): Promise<void> {
  const text = (w.word || '') + '\n' + (w.translation || '');
  try {
    if (!navigator.clipboard) throw new Error('clipboard unavailable');
    await navigator.clipboard.writeText(text);
    hint(t('copiedToClipboard'), true);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    try {
      document.execCommand('copy');
      hint(t('copiedToClipboard'), true);
    } catch {
      hint(t('copyFailedManual'), false);
    }
    ta.remove();
  }
}

async function renderWords(): Promise<void> {
  const keyword = $<HTMLInputElement>('#search').value.trim().toLowerCase();
  const all = await getWords();
  const words = keyword
    ? all.filter(
        (w) =>
          (w.word || '').toLowerCase().includes(keyword) ||
          (w.translation || '').toLowerCase().includes(keyword) ||
          (w.context || '').toLowerCase().includes(keyword)
      )
    : all;

  $('#word-count').textContent = keyword
    ? t('wordCountFound', { found: words.length, total: all.length })
    : t('wordCountTotal', { total: all.length });
  $('#word-empty').classList.toggle('hidden', words.length > 0);

  const list = $('#word-list');
  list.textContent = '';
  const shown = words.slice(0, MAX_RENDER_WORDS);
  for (const w of shown) {
    const item = document.createElement('div');
    item.className = 'word-item';

    const word = document.createElement('div');
    word.className = 'word';
    renderLatex(word, w.word || t('wordNoSource'));

    const trans = document.createElement('div');
    trans.className = 'trans';
    renderLatex(trans, w.translation || '');

    const meta = document.createElement('div');
    meta.className = 'meta';
    if (w.provider) {
      const provTag = document.createElement('span');
      provTag.className = 'prov-tag';
      provTag.textContent = w.provider;
      provTag.title = w.provider;
      meta.appendChild(provTag);
    }
    const ctx = document.createElement('span');
    ctx.className = 'ctx';
    const time = new Date(w.time || Date.now()).toLocaleString(getUILang());
    ctx.textContent = w.context || w.title || time;
    ctx.title = `${w.url || ''} · ${time}`;
    meta.appendChild(ctx);

    if (ttsEnabled && w.word) {
      const speakBtn = document.createElement('button');
      speakBtn.className = 'mini-btn';
      speakBtn.textContent = '🔊';
      speakBtn.title = t('wordSpeakTitle');
      speakBtn.addEventListener('click', () => {
        togglePopupSpeak('word:' + w.id, w.word, detectSpeakLang(w.word), speakBtn);
      });
      meta.appendChild(speakBtn);
    }

    const copy = document.createElement('button');
    copy.className = 'mini-btn';
    copy.textContent = t('wordCopy');
    copy.title = t('wordCopyTitle');
    copy.addEventListener('click', () => void copyWord(w));
    meta.appendChild(copy);

    const url = safeUrl(w.url);
    if (url) {
      const link = document.createElement('a');
      link.className = 'mini-btn';
      link.textContent = t('wordSource');
      link.href = url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.title = url;
      meta.appendChild(link);
    }

    const del = document.createElement('button');
    del.className = 'del';
    del.textContent = t('wordDelete');
    del.addEventListener('click', async () => {
      await send<SimpleResponse>({ type: 'REMOVE_WORD', id: w.id });
      void renderWords();
    });
    meta.appendChild(del);

    item.append(word, trans, meta);
    list.appendChild(item);
  }

  if (words.length > shown.length) {
    const tip = document.createElement('div');
    tip.className = 'more-tip muted';
    tip.textContent = t('wordMoreTip', { shown: MAX_RENDER_WORDS, total: words.length });
    list.appendChild(tip);
  }
}

$('#search').addEventListener('input', () => void renderWords());

// ---------------- 清空：二次确认 ----------------

let clearArmed = false;
let clearTimer: number | undefined;

function resetClearConfirm(): void {
  const btn = $<HTMLButtonElement>('#btn-clear');
  clearArmed = false;
  delete btn.dataset.confirm;
  btn.textContent = t('btnClear');
  if (clearTimer !== undefined) {
    clearTimeout(clearTimer);
    clearTimer = undefined;
  }
}

$('#btn-clear').addEventListener('click', async () => {
  if (!clearArmed) {
    clearArmed = true;
    const btn = $<HTMLButtonElement>('#btn-clear');
    btn.dataset.confirm = '1';
    const deadline = Date.now() + 3000;
    const tick = (): void => {
      if (!clearArmed) return;
      const sec = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      btn.textContent = t('btnClearConfirm', { sec });
      if (sec <= 0) {
        resetClearConfirm();
        return;
      }
      clearTimer = window.setTimeout(tick, 200);
    };
    tick();
    return;
  }
  resetClearConfirm();
  await send<SimpleResponse>({ type: 'CLEAR_WORDS' });
  void renderWords();
});

// ---------------- 导出 / 导入 ----------------

function downloadJson(data: unknown, prefix: string): void {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = prefix + '-' + new Date().toISOString().slice(0, 10) + '.json';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

$('#btn-export').addEventListener('click', async () => {
  downloadJson(await getWords(), 'transbox-words');
});

$('#btn-import').addEventListener('click', () => $<HTMLInputElement>('#file-import').click());

$('#file-import').addEventListener('change', async () => {
  const input = $<HTMLInputElement>('#file-import');
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  try {
    const data: unknown = JSON.parse(await file.text());
    if (!Array.isArray(data)) throw new Error(t('importNotArray'));
    const items: WordItem[] = [];
    for (const raw of data) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const o = raw as Record<string, unknown>;
      const word = (
        typeof o.word === 'string' ? o.word : typeof o.text === 'string' ? o.text : ''
      ).trim();
      const translation = typeof o.translation === 'string' ? o.translation.trim() : '';
      if (!word && !translation) continue;
      const provider = typeof o.provider === 'string' ? o.provider.trim() : '';
      const item: WordItem = {
        word,
        translation,
        ...(provider ? { provider } : {}),
        ...(typeof o.context === 'string' && o.context ? { context: o.context } : {}),
        ...(typeof o.url === 'string' && o.url ? { url: o.url } : {}),
        ...(typeof o.title === 'string' && o.title ? { title: o.title } : {}),
      };
      items.push(item);
    }
    if (items.length === 0) {
      hint(t('importNoItems'), false);
      return;
    }
    const r = await send<ImportResponse>({ type: 'IMPORT_WORDS', items });
    if (r?.ok) {
      hint(t('importResult', { added: r.added ?? 0, skipped: r.skipped ?? 0 }), true);
      void renderWords();
    } else {
      hint(t('importFailed', { err: r?.error || t('unknownError') }), false);
    }
  } catch (e) {
    hint(t('importFailed', { err: (e as Error).message || t('importReadErr') }), false);
  }
});

const backupExport = $<HTMLButtonElement>('#btn-backup-export');
const backupImport = $<HTMLButtonElement>('#btn-backup-import');
const backupFile = $<HTMLInputElement>('#file-backup');
const backupConfirm = $<HTMLDialogElement>('#backup-confirm');

function setBackupBusy(busy: boolean): void {
  backupExport.disabled = busy;
  backupImport.disabled = busy;
}

backupExport.addEventListener('click', async () => {
  setBackupBusy(true);
  try {
    await flushSave(false);
    const r = await send<SimpleResponse & { backup?: Backup }>({ type: 'EXPORT_BACKUP' });
    if (!r?.ok || !isBackup(r.backup)) throw new Error();
    downloadJson(r.backup, 'transbox-backup');
    hint(t('backupExported'), true);
  } catch {
    hint(t('backupExportFailed'), false);
  } finally {
    setBackupBusy(false);
  }
});

backupImport.addEventListener('click', () => backupFile.click());
backupFile.addEventListener('change', async () => {
  const file = backupFile.files?.[0];
  backupFile.value = '';
  if (!file) return;
  setBackupBusy(true);
  try {
    let backup: unknown;
    if (file.size <= MAX_BACKUP_BYTES) {
      try {
        backup = JSON.parse(await file.text());
      } catch {
        // The invalid-backup message also covers unreadable files.
      }
    }
    if (!isBackup(backup)) {
      hint(t('backupInvalid'), false);
      return;
    }
    const confirmed = await new Promise<boolean>((resolve) => {
      backupConfirm.returnValue = '';
      backupConfirm.showModal();
      backupConfirm.addEventListener('close', () =>
        resolve(backupConfirm.returnValue === 'restore'), { once: true });
    });
    if (!confirmed) return;

    const settingsPage = $('#tab-settings');
    settingsPage.inert = true;
    try {
      await flushSave(false);
      const r = await send<SimpleResponse & { cacheRestored?: boolean }>({ type: 'RESTORE_BACKUP', backup });
      if (!r?.ok) {
        hint(t('backupRestoreFailed'), false);
        return;
      }
      initialized = false;
      const refreshed = await init().catch(() => false);
      if (r.cacheRestored === false) {
        const message = t('backupCacheSkipped');
        hint(refreshed ? message : message + ' ' + t('backupRefreshFailed'), true);
      } else if (refreshed) hint(t('backupRestored'), true);
      else hint(t('backupRefreshFailed'), false);
    } finally {
      settingsPage.inert = false;
    }
  } finally {
    setBackupBusy(false);
  }
});
