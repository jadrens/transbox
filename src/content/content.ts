// ============================================================
// TransBox 译盒 - 内容脚本
// 职责：快捷键唤起的悬浮翻译框（Shadow DOM）、选区预填、划词自动弹出、
//       自定义组合键（松开触发）、收藏生词、朗读译文
// 整页翻译逻辑在 page-translate.ts，通过 window.__transboxPage 调用。
// ============================================================

import {
  send,
  isHotkeyValid,
  hotkeyMods,
  hotkeyLabel,
  detectSpeakLang,
  resolveTargetLang,
  DEFAULT_AI_PROMPTS,
  STREAM_PORT_NAME,
} from '../types';
import { applyDomI18n, getUILang, providerLabel, setUILang, t } from '../i18n';
import { appendFormula, findFormulas, renderLatex } from '../latex';
import type { Formula } from '../latex';
import type {
  Settings,
  SettingsResponse,
  SimpleResponse,
  TranslateResponse,
  OCRResponse,
  AskAIResponse,
  AIQuickPrompt,
  HotkeyConfig,
  ProviderDesc,
  ProviderMeta,
  StreamServerEvent,
} from '../types';
import { HotkeyTracker, forceSelectActive, shouldPreventAltDefault } from '../hotkey';
import { getOpenBoxShortcutAction } from './box-shortcut';

(() => {
  if (window.__transboxContentLoaded) return;
  window.__transboxContentLoaded = true;

  /** 顶层框架才承载面板 UI；iframe 中的热键转发给顶层 */
  const isTop = window === window.top;

  interface PanelUI {
    panel: HTMLDivElement;
    body: HTMLDivElement;
    badge: HTMLSpanElement;
    src: HTMLSpanElement;
    inputWrap: HTMLDivElement;
    input: HTMLTextAreaElement;
    btnSpeakSrc: HTMLButtonElement;
    aiBar: HTMLDivElement;
    result: HTMLDivElement;
    hint: HTMLSpanElement;
    btnPin: HTMLButtonElement;
    btnCopy: HTMLButtonElement;
    btnSpeak: HTMLButtonElement;
    btnFav: HTMLButtonElement;
    btnClose: HTMLButtonElement;
    btnGo: HTMLButtonElement;
    btnRetry: HTMLButtonElement;
    langSel: HTMLSelectElement;
  }

  interface ActiveSpeak {
    id: string;
    text: string;
    lang: string;
    btn: HTMLButtonElement | null;
    usedFallback: boolean;
  }

  let host: HTMLDivElement | null = null;
  /** closed shadow root 从外部取不到，这里自己留一份引用给复制降级用 */
  let shadowRoot: ShadowRoot | null = null;
  let ui: PanelUI | null = null;
  /** 单服务模式 / 主服务译文：供复制、朗读、收藏使用 */
  let lastResult = '';
  /** 产出 lastResult 时的服务名称，写入生词本 */
  let lastProviderName = '';
  /** 产出 lastResult 时的原文，用于收藏时判断是否错配 */
  let lastTranslatedSource = '';
  /** 打开面板时缓存的选区上下文 */
  let lastContext = '';
  /** 仅当用户在输入框内实际输入编辑后置为 true，避免划词自动打开时误拦后续划词 */
  let userEdited = false;
  /** 用户是否固定面板（固定后点击页面空白处不自动关闭） */
  let pinned = false;
  /** 用户是否在面板内手动切换过目标语言下拉框 */
  let langOverridden = false;
  let translating = false;
  let reqSeq = 0;
  let activeSpeak: ActiveSpeak | null = null;
  let lastPlace = { x: 0, y: 0 };
  /** 面板锚定的原文选区：滚动时让面板跟着原文走；手动拖动或关闭后清空 */
  let anchorRange: Range | null = null;
  /** 从 GET_SETTINGS 缓存的服务元数据，便于多服务骨架卡即时显示名称 */
  let providerMetas: ProviderMeta[] = [];
  /** 当前面板是否处于「一键提问 AI」模式（null 表示普通翻译模式） */
  let activeAIPrompt: AIQuickPrompt | null = null;
  /** 鼠标离开悬浮框后的延迟关闭定时器 */
  let leaveCloseTimer: number | undefined;
  /** 是否正在拖动面板（拖动期间不触发鼠标离开自动关闭） */
  let isDraggingPanel = false;
  /** 最近一次划词自动弹出时间戳（避免按住 Alt 强制选中后松开 Alt 立即把刚打开的框关掉） */
  let lastAutoPopupAt = 0;
  /** 当前活跃的流式传输端口（关闭面板或发起新请求时全部断开以中止后台 fetch） */
  const activeStreamPorts = new Set<chrome.runtime.Port>();
  /** 多服务模式下按卡片 id 记录的流式端口（单卡重译时仅断开该卡） */
  const cardStreamPorts = new Map<string, chrome.runtime.Port>();
  let clampRaf: number | undefined;

  // ---------------- 设置缓存 ----------------

  let settings: Settings = {
    to: 'zh-CN',
    provider: 'google',
    autoPopup: true,
    autoCloseOnLeave: false,
    autoCloseDelayMs: 500,
    llmStream: true,
    hotkey: { ctrl: false, alt: true, shift: false, key: 'T' },
    aiPrompts: DEFAULT_AI_PROMPTS.map((p) => ({
      ...p,
      hotkey: { ...p.hotkey, codes: p.hotkey.codes ? [...p.hotkey.codes] : [] },
    })),
    tts: true,
    bilingual: false,
    theme: 'auto',
    uiLang: 'auto',
    multiEnabled: false,
    multiProviders: [],
  };

  const darkMq = window.matchMedia('(prefers-color-scheme: dark)');

  const PROVIDER_BADGE_MAP: Record<string, { text: string; variant: '' | 'llm' | 'mock' }> = {
    google: { text: 'Google', variant: '' },
    bing: { text: 'Bing', variant: '' },
    mymemory: { text: 'MyMemory', variant: '' },
    deepl: { text: 'DeepL', variant: '' },
    youdao: { text: 'Youdao', variant: '' },
    baidu: { text: 'Baidu', variant: '' },
    tencent: { text: 'Tencent', variant: '' },
    llm: { text: 'LLM', variant: 'llm' },
    mock: { text: 'mock', variant: 'mock' },
  };

  function getActiveProviders(): string[] {
    if (settings.multiEnabled && (settings.multiProviders?.length ?? 0) > 0) {
      return settings.multiProviders!.filter((id) => typeof id === 'string' && !!id);
    }
    return [settings.provider || 'google'];
  }

  function isMultiMode(): boolean {
    return getActiveProviders().length > 1;
  }

  function resolveProviderLabel(id: string): string {
    if (id.startsWith('llm:')) {
      const custom = Array.isArray(settings.customLLMs)
        ? settings.customLLMs.find((c) => c && c.id === id)
        : undefined;
      if (custom) {
        const title = (custom.name || '').trim() || t('provCustomDefault');
        return custom.model ? `${title} · ${custom.model}` : title;
      }
    }
    if (id === 'llm') {
      const model = settings.llm?.model?.trim();
      return model ? `LLM · ${model}` : providerLabel('llm');
    }
    const meta = providerMetas.find((p) => p.id === id);
    return providerLabel(id, meta?.label || PROVIDER_BADGE_MAP[id]?.text || id);
  }

  function setBadge(text: string, variant: '' | 'llm' | 'ocr' | 'mock' | 'ai' = ''): void {
    if (!ui) return;
    ui.badge.className = 'badge' + (variant ? ' ' + variant : '');
    ui.badge.textContent = text;
  }

  function getEnabledAIPrompts(): AIQuickPrompt[] {
    if (!Array.isArray(settings.aiPrompts)) return [];
    return settings.aiPrompts.filter((p) => p && p.enabled !== false && p.prompt.trim());
  }

  function syncActionButtons(): void {
    if (!ui) return;
    if (activeAIPrompt) {
      ui.btnGo.textContent = translating ? t('panelAiBtnAsking') : t('panelAiBtnAsk');
      ui.btnRetry.textContent = t('panelAiBtnRetry');
      ui.btnRetry.title = t('panelAiBtnRetryTitle');
    } else {
      ui.btnGo.textContent = translating ? t('panelBtnGoing') : t('panelBtnGo');
      ui.btnRetry.textContent = t('panelBtnRetry');
      ui.btnRetry.title = t('panelBtnRetryTitle');
    }
  }

  function renderAIBar(): void {
    if (!ui) return;
    const list = getEnabledAIPrompts();
    ui.aiBar.textContent = '';
    if (list.length === 0 && !activeAIPrompt) {
      ui.aiBar.style.display = 'none';
      return;
    }
    ui.aiBar.style.display = 'flex';
    const lang = getUILang();

    if (activeAIPrompt) {
      const backBtn = document.createElement('button');
      backBtn.type = 'button';
      backBtn.className = 'ai-chip back';
      backBtn.textContent = '⇄ ' + t('panelAiSwitchTranslate');
      backBtn.title = t('panelAiSwitchTranslateTitle');
      backBtn.addEventListener('click', switchToTranslation);
      ui.aiBar.appendChild(backBtn);
    }

    for (const item of list) {
      const btn = document.createElement('button');
      btn.type = 'button';
      const isAct = activeAIPrompt?.id === item.id;
      btn.className = 'ai-chip' + (isAct ? ' active' : '');
      const hkText = isHotkeyValid(item.hotkey) ? hotkeyLabel(item.hotkey, lang) : '';
      btn.title = item.prompt + (hkText ? ` (${hkText})` : '');
      const nameSpan = document.createElement('span');
      nameSpan.textContent = '✨ ' + (item.name || item.id);
      btn.appendChild(nameSpan);
      if (hkText) {
        const hkSpan = document.createElement('span');
        hkSpan.className = 'ai-chip-hk';
        hkSpan.textContent = hkText;
        btn.appendChild(hkSpan);
      }
      btn.addEventListener('click', () => {
        void runAskAI(item);
      });
      ui.aiBar.appendChild(btn);
    }
  }

  function syncBadgeFromSettings(desc?: ProviderDesc): void {
    if (!ui) return;
    const active = getActiveProviders();
    if (!desc && active.length > 1) {
      setBadge(t('panelBadgeMulti', { count: active.length }));
      return;
    }
    if (desc?.mock) {
      setBadge('mock', 'mock');
      return;
    }
    const rawKey = (desc?.id || settings.provider || '').toLowerCase();
    if (rawKey.startsWith('llm:')) {
      const custom = Array.isArray(settings.customLLMs)
        ? settings.customLLMs.find((c) => c && c.id.toLowerCase() === rawKey)
        : undefined;
      setBadge((custom?.name || 'LLM').slice(0, 12), 'llm');
      return;
    }
    const mapped = PROVIDER_BADGE_MAP[rawKey];
    if (mapped) {
      setBadge(mapped.text, mapped.variant);
      return;
    }
    setBadge(desc?.name || rawKey || t('panelBadgeDefault'));
  }

  function syncLangSelect(): void {
    if (!ui) return;
    const target = settings.to || 'zh-CN';
    if (Array.from(ui.langSel.options).some((o) => o.value === target)) {
      ui.langSel.value = target;
    }
  }

  function applyTheme(): void {
    if (!ui) return;
    const mode = settings.theme || 'auto';
    const dark = mode === 'dark' || (mode === 'auto' && darkMq.matches);
    ui.panel.classList.toggle('dark', dark);
  }

  function syncPinButton(): void {
    if (!ui) return;
    const label = pinned ? t('panelUnpinTitle') : t('panelPinTitle');
    ui.btnPin.classList.toggle('active', pinned);
    ui.btnPin.title = label;
    ui.btnPin.setAttribute('aria-label', label);
    ui.btnPin.setAttribute('aria-pressed', String(pinned));
  }

  /** 与设置相关的 UI（语言 / 主题 / 朗读按钮可见性 / 多服务尺寸 / 目标语言 / 徽章）统一刷新 */
  function applySettingsToUI(): void {
    setUILang(settings.uiLang);
    if (!ui) return;
    applyDomI18n(ui.panel);
    ui.panel.setAttribute('aria-label', t('panelAriaLabel'));
    applyTheme();
    syncPinButton();
    if (!settings.autoCloseOnLeave) clearLeaveCloseTimer();
    ui.panel.classList.toggle('multi', !activeAIPrompt && isMultiMode());
    ui.panel.classList.toggle('ai', !!activeAIPrompt);
    const hideSpeak = settings.tts === false;
    ui.btnSpeak.style.display = hideSpeak ? 'none' : '';
    ui.btnSpeakSrc.style.display = hideSpeak ? 'none' : '';
    ui.result.querySelectorAll<HTMLElement>('.mcard-speak').forEach((el) => {
      el.style.display = hideSpeak ? 'none' : '';
    });
    if (!langOverridden) syncLangSelect();
    renderAIBar();
    if (!translating) {
      syncActionButtons();
      if (activeAIPrompt) setBadge('✨ ' + (activeAIPrompt.name || activeAIPrompt.id), 'ai');
      else if (ui.badge.classList.contains('ocr')) setBadge(t('panelBadgeOcr'), 'ocr');
      else syncBadgeFromSettings();
    }
  }

  darkMq.addEventListener('change', () => applyTheme());

  function refreshSettingsFromBg(): Promise<void> {
    return send<SettingsResponse>({ type: 'GET_SETTINGS' }).then((r) => {
      if (r?.ok && r.settings) {
        settings = { ...settings, ...r.settings };
        if (r.settings.hotkey) settings.hotkey = { ...r.settings.hotkey };
        if (Array.isArray(r.providers)) providerMetas = r.providers;
        applySettingsToUI();
        syncHotkey();
        window.__transboxPage?.setBilingual(!!settings.bilingual);
        if (r.provider?.mock) {
          console.info(
            '[TransBox] 翻译后端当前为 Mock 占位实现，接入真实服务见扩展目录 PROVIDER.md'
          );
        }
      }
    });
  }

  /** 首次拉取设置的就绪 Promise，避免兜底注入后立刻翻译读到硬编码默认值 */
  let settingsLoaded = false;
  const settingsReady: Promise<void> = refreshSettingsFromBg().finally(() => {
    settingsLoaded = true;
  });

  function runWhenSettingsReady(fn: () => void): void {
    if (settingsLoaded) fn();
    else void settingsReady.then(fn);
  }

  // 设置页保存后实时刷新缓存（嵌套对象按新值覆盖 hotkey，避免旧 codes 残留）
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.settings?.newValue) return;
    const nv = changes.settings.newValue as Partial<Settings>;
    const prevTo = settings.to;
    const next = { ...settings, ...nv } as Settings;
    if (nv.hotkey) next.hotkey = { ...nv.hotkey };
    if (nv.llm) next.llm = { ...(settings.llm || {}), ...nv.llm } as Settings['llm'];
    settings = next;
    if (nv.to && nv.to !== prevTo) {
      langOverridden = false;
    }
    applySettingsToUI();
    syncHotkey();
    window.__transboxPage?.setBilingual(!!settings.bilingual);
    // 顺手刷新 providerMetas（如有新增/重命名自定义 LLM）
    if (Array.isArray(nv.customLLMs)) void refreshSettingsFromBg();
  });

  // ============================================================
  // 统一的「打开翻译框」入口与去重
  // ============================================================

  let lastAIActionAt = 0;
  let lastBoxShortcut: { source: 'browser' | 'custom'; time: number } | undefined;
  /** iframe 转发过来的热键 id，短时间去重，防止多框架重复转发 */
  const seenHotkeyIds = new Set<string>();

  function topOpenBox(selectionText?: string, shortcut?: 'browser' | 'custom'): void {
    if (shortcut) {
      const now = Date.now();
      if (lastBoxShortcut && shortcut !== lastBoxShortcut.source && now - lastBoxShortcut.time < 250) return;
      lastBoxShortcut = { source: shortcut, time: now };
    }
    runWhenSettingsReady(() => {
      openFromSelection(selectionText?.trim() || '', shortcut !== undefined);
    });
  }

  /** 顶层执行一键提问 AI，带时间去重并等待初始设置加载完成 */
  function topRunAIPrompt(promptId: string, selectionText?: string): void {
    const now = Date.now();
    if (now - lastAIActionAt < 250) return;
    lastAIActionAt = now;
    runWhenSettingsReady(() => {
      const item = getEnabledAIPrompts().find((p) => p.id === promptId);
      if (!item) return;
      openWithAIPrompt(item, selectionText);
    });
  }

  /** 自定义热键链路：iframe 直接发往 window.top，顶层直接处理 */
  function requestOpenBox(): void {
    if (!isTop) {
      const selText = window.getSelection()?.toString().trim() || '';
      window.top?.postMessage(
        {
          __transboxHotkey: true,
          id: Math.random().toString(36).slice(2),
          selectionText: selText,
        },
        '*'
      );
      return;
    }
    topOpenBox(undefined, 'custom');
  }

  /** 一键提问 AI 热键链路：支持 iframe 转发到顶层 */
  function requestAskAI(promptId: string): void {
    if (!isTop) {
      const selText = window.getSelection()?.toString().trim() || '';
      window.top?.postMessage(
        {
          __transboxHotkey: true,
          id: Math.random().toString(36).slice(2),
          selectionText: selText,
          aiPromptId: promptId,
        },
        '*'
      );
      return;
    }
    topRunAIPrompt(promptId);
  }

  // 顶层框架接收 iframe 转发的热键
  window.addEventListener('message', (e: MessageEvent) => {
    if (!isTop || !e.data?.__transboxHotkey) return;
    const id = typeof e.data.id === 'string' ? e.data.id : '';
    if (id) {
      if (seenHotkeyIds.has(id)) return;
      seenHotkeyIds.add(id);
      setTimeout(() => seenHotkeyIds.delete(id), 500);
    }
    const selText = typeof e.data.selectionText === 'string' ? e.data.selectionText : undefined;
    const aiPromptId = typeof e.data.aiPromptId === 'string' ? e.data.aiPromptId : '';
    if (aiPromptId) topRunAIPrompt(aiPromptId, selText);
    else topOpenBox(selText, 'custom');
  });

  chrome.runtime.onMessage.addListener((msg: any, _sender, sendResponse) => {
    switch (msg?.type) {
      case 'DO_OPEN_BOX':
        // 广播到所有框架，但只让顶层开面板；复位热键追踪器，避免长按 >250ms 后松开再次触发
        resetAllTrackers();
        if (isTop) {
          topOpenBox(
            typeof msg.selectionText === 'string' ? msg.selectionText : undefined,
            msg.toggle === true ? 'browser' : undefined
          );
        }
        break;
      case 'DO_TOGGLE_PAGE':
        if (isTop) void togglePage();
        break;
      case 'DO_SCREENSHOT_CROP':
        if (isTop && typeof msg.dataUrl === 'string') {
          window.__transboxOCR?.start(msg.dataUrl, (cropped, rect) => void runOCR(cropped, rect));
        }
        break;
      case 'TTS_ENDED':
        if (isTop) {
          handleTTSEnded(
            typeof msg.id === 'string' ? msg.id : '',
            typeof msg.error === 'string' ? msg.error : ''
          );
        }
        break;
    }
    sendResponse({ ok: true });
    return false;
  });

  async function togglePage(): Promise<void> {
    const page = window.__transboxPage;
    if (!page) return;
    try {
      await page.toggle();
    } catch (e) {
      // 面板未打开时 showToast 无处显示，避免错误被完全吞掉
      console.warn('[TransBox] 整页翻译失败:', (e as Error).message);
      showToast((e as Error).message || t('errPageTranslateFailed'));
    }
  }

  // ============================================================
  // 朗读控制（chrome.tts 后台代理 + window.speechSynthesis 降级）
  // ============================================================

  function clearActiveSpeak(): void {
    if (activeSpeak?.btn) activeSpeak.btn.classList.remove('active');
    activeSpeak = null;
  }

  function stopSpeak(): void {
    void send<SimpleResponse>({ type: 'TTS_STOP' });
    try {
      window.speechSynthesis?.cancel();
    } catch {
      /* 忽略页面禁用 speechSynthesis */
    }
    clearActiveSpeak();
  }

  function speakViaWebSpeech(cur: ActiveSpeak): boolean {
    if (typeof window.speechSynthesis === 'undefined' || typeof SpeechSynthesisUtterance === 'undefined') {
      return false;
    }
    try {
      cur.usedFallback = true;
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(cur.text);
      utter.lang = cur.lang;
      utter.rate = 1;
      utter.onend = () => {
        if (activeSpeak === cur) clearActiveSpeak();
      };
      utter.onerror = () => {
        if (activeSpeak === cur) {
          clearActiveSpeak();
          showToast(t('toastSpeakNoEngine'));
        }
      };
      window.speechSynthesis.speak(utter);
      return true;
    } catch {
      return false;
    }
  }

  function handleTTSEnded(id: string, error: string): void {
    if (!activeSpeak) return;
    if (id && activeSpeak.id !== id) return;
    const cur = activeSpeak;
    if (error && !cur.usedFallback) {
      if (speakViaWebSpeech(cur)) return;
      clearActiveSpeak();
      showToast(error);
      return;
    }
    clearActiveSpeak();
  }

  function toggleSpeak(id: string, text: string, lang: string, btn: HTMLButtonElement): void {
    if (activeSpeak?.id === id) {
      stopSpeak();
      return;
    }
    const clean = text.trim();
    if (!clean) {
      showToast(t('toastNoContentSpeak'));
      return;
    }
    stopSpeak();
    const cur: ActiveSpeak = { id, text: clean, lang, btn, usedFallback: false };
    activeSpeak = cur;
    btn.classList.add('active');
    void send<SimpleResponse>({ type: 'TTS_SPEAK', text: clean, lang, id }).then((r) => {
      if (activeSpeak !== cur) return;
      if (!r?.ok) {
        if (!speakViaWebSpeech(cur)) {
          clearActiveSpeak();
          showToast(r?.error || t('toastSpeakFailed'));
        }
      }
    });
  }

  // ============================================================
  // 悬浮翻译框（Shadow DOM 隔离样式）
  // ============================================================

  const PANEL_CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    .panel {
      position: fixed;
      z-index: 2147483647;
      width: 380px;
      max-width: calc(100vw - 20px);
      max-height: 60vh;
      display: flex;
      flex-direction: column;
      background: #ffffff;
      color: #1f2328;
      border: 1px solid #d0d7de;
      border-radius: 10px;
      box-shadow: 0 8px 28px rgba(0,0,0,.18);
      font: 13px/1.55 -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
      overflow: hidden;
    }
    .panel.multi, .panel.ai { width: 420px; max-height: 76vh; }
    .panel.dark {
      color-scheme: dark;
      background: #1e2229; color: #d6dae1; border-color: #333a45;
    }
    .head {
      display: flex; align-items: center; gap: 6px;
      padding: 7px 10px;
      background: rgba(0,0,0,.04);
      cursor: move; user-select: none;
      border-bottom: 1px solid rgba(128,128,128,.18);
      flex-shrink: 0;
      touch-action: none;
    }
    .panel.dark .head { background: rgba(255,255,255,.05); border-bottom-color: rgba(255,255,255,.1); }
    .badge {
      font-size: 11px; font-weight: 600;
      padding: 1px 7px; border-radius: 10px;
      background: #2f6fed; color: #fff;
      white-space: nowrap;
    }
    .badge.llm { background: #8a5cf5; }
    .badge.ai { background: #7c3aed; }
    .badge.ocr { background: #d9822b; }
    .badge.mock { background: #6e7781; }
    .src {
      flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      color: inherit; opacity: .75; font-size: 12px;
    }
    .btns { display: flex; gap: 2px; }
    .ibtn {
      border: 0; background: transparent; cursor: pointer;
      width: 24px; height: 24px; border-radius: 6px;
      display: inline-flex; align-items: center; justify-content: center;
      color: inherit; font-size: 13px; line-height: 1;
    }
    .ibtn svg { width: 14px; height: 14px; display: block; pointer-events: none; }
    .ibtn:hover { background: rgba(128,128,128,.18); }
    .ibtn.faved { color: #e8b339; }
    .ibtn.active { color: #2f6fed; background: rgba(47,111,237,.15); }
    .ibtn.faved svg, .mcard-btn.faved svg, .ibtn.pin.active svg { fill: currentColor; }
    .panel.dark .ibtn.active { color: #58a6ff; background: rgba(88,166,255,.18); }
    .body { padding: 10px 12px; overflow-y: auto; flex: 1; }
    .input-wrap {
      display: flex; align-items: stretch;
      border: 1px solid rgba(128,128,128,.4); border-radius: 8px;
      background: transparent; resize: vertical; overflow: hidden;
      min-height: 54px; max-height: 140px;
    }
    .input-wrap:focus-within { border-color: #2f6fed; }
    .panel.dark .input-wrap:focus-within { border-color: #58a6ff; }
    textarea.input {
      flex: 1; min-width: 0; resize: none; min-height: 52px;
      border: 0; border-radius: 8px 0 0 8px;
      background: transparent; color: inherit;
      font: inherit; padding: 7px 4px 7px 9px; outline: none;
      display: block;
    }
    .input-speak {
      flex-shrink: 0; align-self: flex-start; margin: 5px 5px 0 2px;
      border: 0; background: transparent; cursor: pointer;
      width: 22px; height: 22px; border-radius: 5px;
      display: inline-flex; align-items: center; justify-content: center;
      color: inherit; opacity: .68; font-size: 12px; line-height: 1;
    }
    .input-speak svg, .mcard-btn svg { width: 13px; height: 13px; display: block; pointer-events: none; }
    .input-speak:hover { opacity: 1; background: rgba(128,128,128,.18); }
    .input-speak.active { opacity: 1; color: #2f6fed; background: rgba(47,111,237,.16); }
    .panel.dark .input-speak.active { color: #58a6ff; background: rgba(88,166,255,.18); }
    /* ---- 一键提问 AI 快捷栏 ---- */
    .ai-bar {
      display: flex; flex-wrap: wrap; align-items: center; gap: 4px;
      margin-top: 6px;
    }
    .ai-chip {
      display: inline-flex; align-items: center; gap: 4px;
      border: 1px solid rgba(124,58,237,.32);
      background: rgba(124,58,237,.07);
      color: #6d28d9;
      border-radius: 999px;
      font-size: 11px; line-height: 1.35;
      padding: 2px 8px;
      cursor: pointer;
      white-space: nowrap;
      max-width: 100%;
    }
    .ai-chip:hover { background: rgba(124,58,237,.15); border-color: rgba(124,58,237,.55); }
    .ai-chip.active { background: #7c3aed; border-color: #7c3aed; color: #fff; }
    .ai-chip-hk { font-size: 10px; opacity: .72; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; }
    .ai-chip.active .ai-chip-hk { opacity: .9; }
    .ai-chip.back {
      border-color: rgba(128,128,128,.38);
      background: transparent;
      color: inherit;
    }
    .ai-chip.back:hover { background: rgba(128,128,128,.16); }
    .panel.dark .ai-chip {
      border-color: rgba(167,139,250,.38);
      background: rgba(139,92,246,.16);
      color: #c4b5fd;
    }
    .panel.dark .ai-chip:hover { background: rgba(139,92,246,.28); }
    .panel.dark .ai-chip.active { background: #7c3aed; border-color: #8b5cf6; color: #fff; }
    .panel.dark .ai-chip.back { border-color: rgba(255,255,255,.22); background: transparent; color: inherit; }
    .result {
      margin-top: 8px;
      word-break: break-word; white-space: pre-wrap; user-select: text;
    }
    .result:empty { display: none; }
    .result.error { color: #cf222e; }
    .panel.dark .result.error { color: #ff7a72; }
    .result.md { white-space: normal; line-height: 1.55; }
    .result.md p { margin: 0 0 6px; }
    .result.md p:last-child,
    .result.md ul:last-child,
    .result.md ol:last-child,
    .result.md pre:last-child,
    .result.md blockquote:last-child { margin-bottom: 0; }
    .result.md h1, .result.md h2, .result.md h3, .result.md h4 {
      margin: 8px 0 4px; font-weight: 600; line-height: 1.35;
    }
    .result.md h1:first-child, .result.md h2:first-child,
    .result.md h3:first-child, .result.md h4:first-child { margin-top: 0; }
    .result.md h1 { font-size: 15px; }
    .result.md h2 { font-size: 14px; }
    .result.md h3, .result.md h4 { font-size: 13px; }
    .result.md ul, .result.md ol { margin: 0 0 6px; padding-left: 18px; }
    .result.md li { margin: 2px 0; }
    .result.md blockquote {
      margin: 4px 0 6px; padding: 2px 8px;
      border-left: 3px solid rgba(124,58,237,.55);
      color: rgba(0,0,0,.72);
    }
    .panel.dark .result.md blockquote {
      border-left-color: rgba(167,139,250,.65);
      color: rgba(255,255,255,.78);
    }
    .result.md code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 12px; padding: 1px 4px; border-radius: 4px;
      background: rgba(128,128,128,.14);
    }
    .result.md pre {
      margin: 4px 0 6px; padding: 8px 10px; border-radius: 6px;
      background: rgba(128,128,128,.12);
      overflow-x: auto; white-space: pre-wrap; word-break: break-word;
    }
    .panel.dark .result.md code,
    .panel.dark .result.md pre { background: rgba(255,255,255,.08); }
    .result.md pre code { background: transparent; padding: 0; font-size: 12px; }
    .result.md hr {
      border: 0; border-top: 1px solid rgba(128,128,128,.28); margin: 8px 0;
    }
    .result.md a { color: #2f6fed; text-decoration: underline; word-break: break-all; }
    .panel.dark .result.md a { color: #58a6ff; }
    .result.md strong { font-weight: 600; }
    .result.md del { opacity: .72; }
    .streaming::after {
      content: '▍';
      display: inline-block;
      margin-left: 1px;
      color: #2f6fed;
      animation: tb-blink .9s step-end infinite;
    }
    .panel.dark .streaming::after { color: #58a6ff; }
    .panel.ai .streaming::after { color: #7c3aed; }
    .panel.dark.ai .streaming::after { color: #a78bfa; }
    @keyframes tb-blink { 50% { opacity: 0; } }
    /* ---- 多服务并发列表卡片（先到先显） ---- */
    .mcard {
      border: 1px solid rgba(128,128,128,.28);
      border-radius: 8px;
      padding: 0;
      margin-top: 8px;
      overflow: hidden;
    }
    .mcard:first-child { margin-top: 6px; }
    .mcard-head {
      display: flex; align-items: center; gap: 4px;
      padding: 4px 8px;
      background: rgba(128,128,128,.09);
      font-size: 11px; font-weight: 600;
    }
    .panel.dark .mcard-head { background: rgba(255,255,255,.06); }
    .mcard-name { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .mcard-actions { display: inline-flex; align-items: center; gap: 2px; flex-shrink: 0; }
    .mcard-tag {
      font-size: 10px; font-weight: 400; opacity: .65;
      border: 1px solid rgba(128,128,128,.4); border-radius: 8px; padding: 0 5px;
      margin-right: 2px;
    }
    .mcard-btn {
      border: 0; background: transparent; cursor: pointer;
      color: inherit; font-size: 12px; padding: 3px; line-height: 1;
      border-radius: 4px;
      display: inline-flex; align-items: center; justify-content: center;
    }
    .mcard-btn:hover { background: rgba(128,128,128,.2); }
    .mcard-btn.active { color: #2f6fed; background: rgba(47,111,237,.16); }
    .panel.dark .mcard-btn.active { color: #58a6ff; background: rgba(88,166,255,.18); }
    .mcard-btn.faved { color: #e8b339; }
    .mcard-body {
      padding: 8px 10px;
      word-break: break-word; white-space: pre-wrap; user-select: text;
      font-size: 13px;
    }
    .mcard-body.error { color: #cf222e; }
    .panel.dark .mcard-body.error { color: #ff7a72; }
    .mcard-body.main { border-left: 3px solid #2f6fed; }
    .panel.dark .mcard-body.main { border-left-color: #58a6ff; }
    .mcard-body.mcard-loading {
      display: flex; align-items: center; gap: 8px; opacity: .65; font-size: 12px;
    }
    .mcard-main-tag { color: #2f6fed; font-weight: 600; flex-shrink: 0; }
    .panel.dark .mcard-main-tag { color: #58a6ff; }
    .loading { display: flex; align-items: center; gap: 10px; opacity: .65; }
    .spinner {
      width: 15px; height: 15px; flex-shrink: 0;
      border: 2px solid rgba(128,128,128,.3);
      border-top-color: #2f6fed;
      border-radius: 50%;
      animation: tb-spin .8s linear infinite;
    }
    .spinner.sm { width: 12px; height: 12px; border-width: 1.8px; }
    @keyframes tb-spin { to { transform: rotate(360deg); } }
    .foot {
      display: flex; gap: 6px; align-items: center;
      padding: 6px 10px;
      border-top: 1px solid rgba(128,128,128,.18);
      flex-shrink: 0;
    }
    .panel.dark .foot { border-top-color: rgba(255,255,255,.1); }
    .foot .spacer { flex: 1; min-width: 0; }
    .tbtn {
      border: 1px solid rgba(128,128,128,.35); background: transparent;
      color: inherit; font-size: 12px;
      padding: 3px 10px; border-radius: 6px; cursor: pointer;
      white-space: nowrap; flex-shrink: 0;
    }
    .tbtn:hover { background: rgba(128,128,128,.15); }
    .tbtn:disabled { opacity: .55; cursor: default; }
    .tbtn.primary { background: #2f6fed; border-color: #2f6fed; color: #fff; }
    .tbtn.primary:hover:not(:disabled) { background: #275fd1; }
    .lang-sel {
      border: 1px solid rgba(128,128,128,.35);
      background: transparent;
      color: inherit;
      font-size: 11px;
      padding: 3px 4px;
      border-radius: 6px;
      cursor: pointer;
      outline: none;
      max-width: 78px;
      flex-shrink: 0;
    }
    .lang-sel:focus { border-color: #2f6fed; }
    .panel.dark .lang-sel option { background: #1e2229; color: #d6dae1; }
    .hint {
      font-size: 11px; opacity: .55;
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      min-width: 0;
    }
  `;

  /** 复制：navigator.clipboard 失败时降级到 execCommand（http 页面常见） */
  async function copyText(text: string): Promise<boolean> {
    if (!shadowRoot) return false;
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* 落到降级方案 */
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    shadowRoot.appendChild(ta);
    ta.focus();
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    ta.remove();
    return ok;
  }

  const ICON_SVG = {
    pin: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5.5 2.5h5l-.8 4 1.8 2v1H4.5v-1l1.8-2-.8-4Z"/><path d="M8 9.5V14"/></svg>',
    copy: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.2"/><path d="M3 10.5V4a1 1 0 0 1 1-1h6.5"/></svg>',
    speak: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 6.2h2.3l3-2.7v9l-3-2.7H2.5V6.2Z"/><path d="M10.5 5.7a3.2 3.2 0 0 1 0 4.6"/><path d="M12.5 3.8a6 6 0 0 1 0 8.4"/></svg>',
    fav: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.2l1.8 3.6 4 .6-2.9 2.8.7 4L8 11.3l-3.6 1.9.7-4-2.9-2.8 4-.6L8 2.2Z"/></svg>',
    close: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>',
    retry: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13 8a5 5 0 1 1-1.35-3.4"/><path d="M13 2.8v2.5h-2.5"/></svg>',
  } as const;

  function ensurePanel(): void {
    if (host) return;
    host = document.createElement('div');
    host.id = '__transbox_host__';
    const shadow = host.attachShadow({ mode: 'closed' });
    shadowRoot = shadow;
    const style = document.createElement('style');
    style.textContent = PANEL_CSS;
    shadow.appendChild(style);

    const panel = document.createElement('div');
    panel.className = 'panel';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('data-i18n-aria', 'panelAriaLabel');
    panel.innerHTML = `
      <div class="head">
        <span class="badge"></span>
        <span class="src"></span>
        <span class="btns">
          <button class="ibtn pin">${ICON_SVG.pin}</button>
          <button class="ibtn copy" data-i18n-title="panelCopyTitle" data-i18n-aria="panelCopyTitle">${ICON_SVG.copy}</button>
          <button class="ibtn speak" data-i18n-title="panelSpeakTitle" data-i18n-aria="panelSpeakTitle">${ICON_SVG.speak}</button>
          <button class="ibtn fav" data-i18n-title="panelFavTitle" data-i18n-aria="panelFavTitle">${ICON_SVG.fav}</button>
          <button class="ibtn close" data-i18n-title="panelCloseTitle" data-i18n-aria="panelCloseTitle">${ICON_SVG.close}</button>
        </span>
      </div>
      <div class="body">
        <div class="input-wrap">
          <textarea class="input" data-i18n-placeholder="panelInputPlaceholder" data-i18n-aria="panelInputAria"></textarea>
          <button class="input-speak" data-i18n-title="panelSpeakSrcTitle" data-i18n-aria="panelSpeakSrcTitle">${ICON_SVG.speak}</button>
        </div>
        <div class="ai-bar"></div>
        <div class="result"></div>
      </div>
      <div class="foot">
        <button class="tbtn primary go"></button>
        <button class="tbtn retry" data-i18n="panelBtnRetry" data-i18n-title="panelBtnRetryTitle"></button>
        <select class="lang-sel" data-i18n-aria="lblTargetLang" data-i18n-title="lblTargetLang">
          <option value="zh-CN" data-i18n="langShort_zhCN">简中</option>
          <option value="zh-TW" data-i18n="langShort_zhTW">繁中</option>
          <option value="en" data-i18n="langShort_en">英语</option>
          <option value="ja" data-i18n="langShort_ja">日语</option>
          <option value="ko" data-i18n="langShort_ko">韩语</option>
          <option value="fr" data-i18n="langShort_fr">法语</option>
          <option value="de" data-i18n="langShort_de">德语</option>
          <option value="ru" data-i18n="langShort_ru">俄语</option>
          <option value="es" data-i18n="langShort_es">西语</option>
        </select>
        <span class="spacer"></span>
        <span class="hint"></span>
      </div>
    `;
    shadow.appendChild(panel);
    // 关键：把宿主挂到文档上（否则面板渲染在游离节点上，永远不可见）
    document.documentElement.appendChild(host);
    const head = panel.querySelector<HTMLElement>('.head')!;
    ui = {
      panel,
      body: panel.querySelector('.body')!,
      badge: panel.querySelector('.badge')!,
      src: panel.querySelector('.src')!,
      inputWrap: panel.querySelector('.input-wrap')!,
      input: panel.querySelector('.input')!,
      btnSpeakSrc: panel.querySelector('.input-speak')!,
      aiBar: panel.querySelector('.ai-bar')!,
      result: panel.querySelector('.result')!,
      hint: panel.querySelector('.hint')!,
      btnPin: panel.querySelector('.pin')!,
      btnCopy: panel.querySelector('.copy')!,
      btnSpeak: panel.querySelector('.speak')!,
      btnFav: panel.querySelector('.fav')!,
      btnClose: panel.querySelector('.close')!,
      btnGo: panel.querySelector('.go')!,
      btnRetry: panel.querySelector('.retry')!,
      langSel: panel.querySelector('.lang-sel')!,
    };

    // 面板内点击/按键不冒泡到页面（冒泡阶段拦截：capture 会挡住内部元素，
    // 导致拖拽、Ctrl+Enter 失效）。pointer 事件同样拦截，避免拖动影响页面。
    for (const type of [
      'mousedown', 'mouseup', 'keydown', 'keyup',
      'pointerdown', 'pointermove', 'pointerup',
    ] as const) {
      panel.addEventListener(type, (e) => e.stopPropagation());
    }

    ui.btnPin.addEventListener('click', () => {
      pinned = !pinned;
      if (pinned) anchorRange = null; // 固定后停止随选区滚动漂移
      syncPinButton();
      showToast(pinned ? t('toastPinned') : t('toastUnpinned'));
    });
    ui.btnClose.addEventListener('click', hidePanel);
    ui.btnGo.addEventListener('click', () => {
      if (activeAIPrompt) void runAskAI(activeAIPrompt);
      else void runTranslate();
    });
    ui.btnRetry.addEventListener('click', () => {
      if (activeAIPrompt) void runAskAI(activeAIPrompt);
      else void runTranslate({ noCache: true });
    });
    ui.langSel.addEventListener('change', () => {
      langOverridden = true;
      activeAIPrompt = null;
      ui!.panel.classList.remove('ai');
      syncActionButtons();
      renderAIBar();
      if (ui!.input.value.trim()) void runTranslate();
    });

    // 整个面板都响应 Ctrl/Meta+Enter；textarea 自身不必再单独监听
    panel.addEventListener('keydown', (e) => {
      if (e.defaultPrevented) return;
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        if (activeAIPrompt) void runAskAI(activeAIPrompt);
        else void runTranslate();
      }
    });
    // 输入内容变化后标记为用户手动编辑并允许重新收藏
    ui.input.addEventListener('input', () => {
      userEdited = true;
      ui!.btnFav.classList.remove('faved');
    });

    ui.btnCopy.addEventListener('click', async () => {
      if (!lastResult) return showToast(t('toastNoTransCopy'));
      showToast((await copyText(lastResult)) ? t('toastCopied') : t('toastCopyFailed'));
    });

    ui.btnSpeakSrc.addEventListener('click', () => {
      const srcText = ui!.input.value.trim();
      if (!srcText) return showToast(t('toastNoSrcSpeak'));
      toggleSpeak('src', srcText, detectSpeakLang(srcText), ui!.btnSpeakSrc);
    });

    ui.btnSpeak.addEventListener('click', () => {
      if (!lastResult && activeSpeak?.id !== 'main') return showToast(t('toastNoTransSpeak'));
      const speakText = activeAIPrompt ? stripMarkdownForTTS(lastResult) : lastResult;
      const lang = activeAIPrompt
        ? detectSpeakLang(speakText)
        : (ui?.langSel.value || settings.to || 'zh-CN');
      toggleSpeak('main', speakText, lang, ui!.btnSpeak);
    });

    ui.btnFav.addEventListener('click', async () => {
      const word = ui!.input.value.trim();
      if (!word && !lastResult) return showToast(t('toastNoFavContent'));
      // 输入已被改动而译文未更新 → 阻止收藏，避免原文/译文错配
      if (word && lastResult && word !== lastTranslatedSource) {
        return showToast(t('toastFavMismatch'));
      }
      const r = await send<SimpleResponse>({
        type: 'ADD_WORD',
        item: {
          word,
          translation: lastResult,
          provider: lastProviderName || undefined,
          context: lastContext,
          url: location.href,
          title: document.title,
        },
      });
      if (r?.ok) {
        ui!.btnFav.classList.add('faved');
        showToast(r.duplicated ? t('toastFavedDup') : t('toastFavedOk'));
      } else {
        showToast(r?.error || t('toastFavFailed'));
      }
    });

    // 拖动面板：pointer + setPointerCapture，避免 mouseup 落在别处时「粘手」；
    // 尺寸在 pointerdown 时缓存，移动时复用，杜绝每帧 getBoundingClientRect 抖动。
    let drag: { dx: number; dy: number; w: number; h: number; pid: number } | null = null;
    head.addEventListener('pointerdown', (e) => {
      if ((e.target as HTMLElement).closest('.ibtn')) return;
      anchorRange = null; // 用户手动拖动后改为自由定位，不再跟随原文
      isDraggingPanel = true;
      clearLeaveCloseTimer();
      const rect = panel.getBoundingClientRect();
      drag = { dx: e.clientX - rect.left, dy: e.clientY - rect.top, w: rect.width, h: rect.height, pid: e.pointerId };
      try {
        head.setPointerCapture(e.pointerId);
      } catch {
        /* 某些环境不支持捕获时退化为普通监听 */
      }
      e.preventDefault();
    });
    head.addEventListener('pointermove', (e) => {
      if (!drag || e.pointerId !== drag.pid) return;
      place(e.clientX - drag.dx, e.clientY - drag.dy, drag.w, drag.h);
    });
    const endDrag = (e: PointerEvent) => {
      if (!drag || e.pointerId !== drag.pid) return;
      drag = null;
      isDraggingPanel = false;
      try {
        head.releasePointerCapture(e.pointerId);
      } catch {
        /* 已自动释放 */
      }
    };
    head.addEventListener('pointerup', endDrag);
    head.addEventListener('pointercancel', endDrag);

    // 鼠标离开悬浮框后自动延迟关闭（未固定、未拖动、未聚焦输入框/语言下拉时生效）
    panel.addEventListener('mouseenter', () => clearLeaveCloseTimer());
    panel.addEventListener('mouseleave', () => scheduleLeaveClose());

    // 视口变化时把面板夹回可见区域
    window.addEventListener('resize', () => {
      if (isPanelVisible()) place(lastPlace.x, lastPlace.y);
    });

    // 页面滚动（含页面内滚动容器，用 capture 捕获不冒泡的 scroll）时按帧节流跟随原文
    let scrollRaf: number | undefined;
    window.addEventListener(
      'scroll',
      () => {
        if (drag || !isPanelVisible() || !anchorRange || scrollRaf !== undefined) return;
        scrollRaf = requestAnimationFrame(() => {
          scrollRaf = undefined;
          if (!drag) followAnchor();
        });
      },
      { capture: true, passive: true }
    );

    applySettingsToUI();
  }

  function place(x: number, y: number, w?: number, h?: number): void {
    if (!ui) return;
    lastPlace = { x, y };
    let pw = w;
    let ph = h;
    if (pw === undefined || ph === undefined) {
      const rect = ui.panel.getBoundingClientRect();
      if (pw === undefined) pw = rect.width || 380;
      if (ph === undefined) ph = rect.height || 120;
    }
    const maxLeft = Math.max(10, window.innerWidth - pw - 10);
    const maxTop = Math.max(10, window.innerHeight - ph - 10);
    ui.panel.style.left = Math.min(Math.max(10, x), maxLeft) + 'px';
    ui.panel.style.top = Math.min(Math.max(10, y), maxTop) + 'px';
  }

  function isPanelVisible(): boolean {
    return !!(host && ui && ui.panel.style.display === 'flex');
  }

  /** 面板锚定了原文选区时，按选区当前位置重新摆放（滚动/布局变化后跟随原文） */
  function followAnchor(): void {
    if (!isPanelVisible() || !anchorRange) return;
    try {
      const rect = anchorRange.getBoundingClientRect();
      if (!rect || (rect.width === 0 && rect.height === 0)) {
        // 锚点选区已折叠、隐藏或脱离 DOM，退回自由定位并仍保证夹回视口
        anchorRange = null;
        place(lastPlace.x, lastPlace.y);
        return;
      }
      placeAtRect(rect);
    } catch {
      anchorRange = null; // 选区已失效（节点被移除等），停止跟随
      place(lastPlace.x, lastPlace.y);
    }
  }

  /** 把面板摆在选区正下方（空间不足时改摆上方）、水平居中于选区 */
  function placeAtRect(rect: DOMRect): void {
    const pr = ui?.panel.getBoundingClientRect();
    const pw = pr?.width || 380;
    const ph = pr?.height || 180;
    const x = rect.left + rect.width / 2 - pw / 2;
    const fitsBelow = rect.bottom + 8 + ph <= window.innerHeight - 10;
    const fitsAbove = rect.top - 8 - ph >= 10;
    const y = !fitsBelow && fitsAbove ? rect.top - ph - 8 : rect.bottom + 8;
    place(x, y, pw, ph);
  }

  /** 面板内容高度变化后重新夹回视口，避免底部/右侧被裁切 */
  function clampToViewport(): void {
    if (!isPanelVisible()) return;
    if (anchorRange) {
      followAnchor();
    } else {
      place(lastPlace.x, lastPlace.y);
    }
  }

  const activeFrameCancels = new Set<() => void>();

  /** 流式输出按帧合并 UI 刷新：高频 chunk 先累积再每帧重绘一次，降低主线程重排 */
  function createFrameUpdater(render: () => void): { schedule: () => void; cancel: () => void } {
    let rafId: number | undefined;
    const cancel = (): void => {
      if (rafId !== undefined) {
        cancelAnimationFrame(rafId);
        rafId = undefined;
      }
      activeFrameCancels.delete(cancel);
    };
    return {
      schedule() {
        if (rafId !== undefined) return;
        activeFrameCancels.add(cancel);
        rafId = requestAnimationFrame(() => {
          rafId = undefined;
          activeFrameCancels.delete(cancel);
          render();
        });
      },
      cancel,
    };
  }

  /** 流式输出时按帧节流重算位置，并仅在用户未向上回滚时自动跟随底部 */
  function scheduleStreamLayout(): void {
    if (!ui) return;
    const body = ui.body;
    if (body && body.scrollHeight - body.scrollTop - body.clientHeight < 64) {
      body.scrollTop = body.scrollHeight;
    }
    if (clampRaf !== undefined) return;
    clampRaf = requestAnimationFrame(() => {
      clampRaf = undefined;
      clampToViewport();
    });
  }

  function isLLMProviderId(id: string): boolean {
    return id === 'llm' || id.startsWith('llm:');
  }

  function cancelStreams(): void {
    for (const cancel of activeFrameCancels) cancel();
    activeFrameCancels.clear();
    for (const p of activeStreamPorts) {
      try {
        p.disconnect();
      } catch {
        /* ignore */
      }
    }
    activeStreamPorts.clear();
    cardStreamPorts.clear();
  }

  type StreamTerminalEvent =
    | { type: 'done'; text: string; provider?: ProviderDesc; cached?: boolean }
    | {
        type: 'error';
        error: string;
        provider?: ProviderDesc;
        disconnected?: boolean;
        receivedChunk?: boolean;
      };

  function openStreamRequest(
    payload: Record<string, unknown>,
    onChunk: (delta: string) => void,
    onThinking?: () => void,
    cardKey?: string
  ): Promise<StreamTerminalEvent> {
    return new Promise((resolve) => {
      let port: chrome.runtime.Port;
      try {
        port = chrome.runtime.connect({ name: STREAM_PORT_NAME });
      } catch (e) {
        resolve({ type: 'error', error: (e as Error)?.message || t('errSendFailed') });
        return;
      }
      if (cardKey) {
        const prev = cardStreamPorts.get(cardKey);
        if (prev) {
          try {
            prev.disconnect();
          } catch {
            /* ignore */
          }
          activeStreamPorts.delete(prev);
        }
        cardStreamPorts.set(cardKey, port);
      }
      activeStreamPorts.add(port);
      let settled = false;
      let receivedChunk = false;
      const finish = (ev: StreamTerminalEvent): void => {
        if (settled) return;
        settled = true;
        activeStreamPorts.delete(port);
        if (cardKey && cardStreamPorts.get(cardKey) === port) cardStreamPorts.delete(cardKey);
        try {
          port.disconnect();
        } catch {
          /* ignore */
        }
        resolve(ev);
      };
      port.onMessage.addListener((ev: StreamServerEvent) => {
        if (settled) return;
        if (ev?.type === 'ping') return;
        if (ev?.type === 'thinking') {
          if (!receivedChunk) onThinking?.();
          return;
        }
        if (ev?.type === 'chunk') {
          if (typeof ev.delta === 'string' && ev.delta) {
            receivedChunk = true;
            onChunk(ev.delta);
          }
          return;
        }
        if (ev?.type === 'done' || ev?.type === 'error') {
          finish(ev);
        }
      });
      port.onDisconnect.addListener(() => {
        const lastErr = chrome.runtime.lastError?.message || '';
        finish({ type: 'error', error: lastErr, disconnected: true, receivedChunk });
      });
      try {
        port.postMessage(payload);
      } catch (e) {
        finish({ type: 'error', error: (e as Error)?.message || t('errSendFailed') });
      }
    });
  }

  async function streamWithFallback<T extends { ok: boolean; error?: string; provider?: ProviderDesc }>(opts: {
    streamPayload: Record<string, unknown>;
    fallbackPayload: Record<string, unknown>;
    onChunk: (delta: string) => void;
    onThinking?: () => void;
    isStale: () => boolean;
    fromDone: (ev: Extract<StreamTerminalEvent, { type: 'done' }>) => T;
    defaultError: string;
    cardKey?: string;
  }): Promise<T | undefined> {
    const ev = await openStreamRequest(
      opts.streamPayload,
      opts.onChunk,
      opts.onThinking,
      opts.cardKey
    );
    if (opts.isStale()) return undefined;
    if (ev.type === 'done') return opts.fromDone(ev);
    if (ev.disconnected && !ev.receivedChunk) {
      const fb = await send<T>(opts.fallbackPayload);
      if (opts.isStale()) return undefined;
      if (fb && (fb.ok || fb.error)) return fb;
    }
    return {
      ok: false,
      error: ev.error || (ev.disconnected ? t('errStreamDisconnected') : opts.defaultError),
      provider: ev.provider,
    } as T;
  }

  function clearLeaveCloseTimer(): void {
    if (leaveCloseTimer !== undefined) {
      clearTimeout(leaveCloseTimer);
      leaveCloseTimer = undefined;
    }
  }

  function scheduleLeaveClose(): void {
    clearLeaveCloseTimer();
    if (!settings.autoCloseOnLeave || !isPanelVisible() || pinned || isDraggingPanel) return;
    const active = shadowRoot?.activeElement;
    if (active && (active === ui?.input || active === ui?.langSel)) return;
    const delay = Math.min(10000, Math.max(100, Number(settings.autoCloseDelayMs) || 500));
    leaveCloseTimer = window.setTimeout(() => {
      leaveCloseTimer = undefined;
      if (!settings.autoCloseOnLeave || !isPanelVisible() || pinned || isDraggingPanel) return;
      const curActive = shadowRoot?.activeElement;
      if (curActive && (curActive === ui?.input || curActive === ui?.langSel)) return;
      hidePanel();
    }, delay);
  }

  function showPanel(x: number, y: number, opts?: { focus?: boolean }): void {
    clearLeaveCloseTimer();
    cancelStreams();
    activeAIPrompt = null;
    langOverridden = false;
    ensurePanel();
    applySettingsToUI();
    syncBadgeFromSettings();
    anchorRange = null;
    if (activeSpeak) stopSpeak();
    ui!.panel.classList.remove('ai');
    ui!.panel.style.display = 'flex';
    ui!.inputWrap.style.height = '';
    place(x, y);
    ui!.input.value = '';
    userEdited = false;
    ui!.result.className = 'result';
    ui!.result.textContent = '';
    ui!.src.textContent = '';
    const defaultHint = t('panelHintDefault');
    ui!.hint.textContent = defaultHint;
    ui!.hint.title = defaultHint;
    lastResult = '';
    lastProviderName = '';
    lastTranslatedSource = '';
    lastContext = '';
    // 作废上一次仍在飞行的请求，避免旧译文写进新面板
    reqSeq++;
    // 复位翻译按钮（防止上一次请求被作废后残留「翻译中…」状态）
    translating = false;
    ui!.btnGo.disabled = false;
    syncActionButtons();
    renderAIBar();
    ui!.btnFav.classList.remove('faved');
    // 仅在打开空翻译框时自动聚焦，避免划词自动弹出抢夺页面焦点（破坏 Ctrl+C / 三击 / 空格滚屏）
    if (opts?.focus) ui!.input.focus();
  }

  /** 关闭面板；短暂抑制划词自动弹出，避免「关了又开」 */
  function hidePanel(): void {
    clearLeaveCloseTimer();
    cancelStreams();
    suppressUntil = Date.now() + 350;
    anchorRange = null;
    userEdited = false;
    langOverridden = false;
    activeAIPrompt = null;
    if (host && ui) {
      ui.panel.style.display = 'none';
      ui.panel.classList.remove('ai');
    }
    // 作废仍在飞行的请求，并复位按钮/朗读状态
    reqSeq++;
    translating = false;
    if (ui) {
      ui.btnGo.disabled = false;
      syncActionButtons();
    }
    if (activeSpeak) stopSpeak();
  }

  function showToast(text: string): void {
    if (!ui) return;
    ui.hint.textContent = text;
    ui.hint.title = text;
    setTimeout(() => {
      if (ui && ui.hint.textContent === text) {
        ui.hint.textContent = '';
        ui.hint.title = '';
      }
    }, 2200);
  }

  function setLoading(multi: boolean, message?: string): void {
    if (!ui) return;
    ui.result.className = 'result loading';
    ui.result.textContent = '';
    const spinner = document.createElement('span');
    spinner.className = 'spinner';
    const label = document.createElement('span');
    label.textContent = message ?? (multi ? t('panelLoadingMulti') : t('panelLoadingSingle'));
    ui.result.appendChild(spinner);
    ui.result.appendChild(label);
    clampToViewport();
  }

  const SAFE_LINK_RE = /^https?:\/\//i;
  const INLINE_MD_RE =
    /`([^`\n]+)`|\[([^\]\n]+)\]\(([^)\s\n]+)\)|\*\*([^*\n]+)\*\*|__([^_\n]+)__|~~([^~\n]+)~~|\*([^*\n]+)\*/g;

  function appendInlineMd(
    parent: HTMLElement,
    text: string,
    appendText: (parent: HTMLElement, text: string) => void,
    depth = 0
  ): void {
    if (!text) return;
    if (depth > 2) {
      appendText(parent, text);
      return;
    }
    let lastIndex = 0;
    const re = new RegExp(INLINE_MD_RE.source, 'g');
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      if (m.index > lastIndex) {
        appendText(parent, text.slice(lastIndex, m.index));
      }
      if (m[1] !== undefined) {
        const code = document.createElement('code');
        code.textContent = m[1];
        parent.appendChild(code);
      } else if (m[2] !== undefined && m[3] !== undefined) {
        if (SAFE_LINK_RE.test(m[3])) {
          const a = document.createElement('a');
          a.href = m[3];
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          appendInlineMd(a, m[2], appendText, depth + 1);
          parent.appendChild(a);
        } else {
          appendText(parent, m[2]);
        }
      } else if (m[4] !== undefined || m[5] !== undefined) {
        const strong = document.createElement('strong');
        appendInlineMd(strong, m[4] ?? m[5], appendText, depth + 1);
        parent.appendChild(strong);
      } else if (m[6] !== undefined) {
        const del = document.createElement('del');
        appendInlineMd(del, m[6], appendText, depth + 1);
        parent.appendChild(del);
      } else if (m[7] !== undefined) {
        const em = document.createElement('em');
        appendInlineMd(em, m[7], appendText, depth + 1);
        parent.appendChild(em);
      }
      lastIndex = re.lastIndex;
    }
    if (lastIndex < text.length) {
      appendText(parent, text.slice(lastIndex));
    }
  }

  /** 纯 DOM Markdown 渲染（零 innerHTML，仅允许 http/https 链接） */
  function renderMarkdown(container: HTMLElement, raw: string): void {
    const frag = document.createDocumentFragment();
    raw = raw.replace(/\r\n?/g, '\n');
    let marker = '\u0000';
    while (raw.includes(marker)) marker += '\u0000';
    const formulas = new Map<string, Formula>();
    let masked = '';
    let end = 0;
    for (const formula of findFormulas(raw, true)) {
      const token = marker + formulas.size + marker;
      formulas.set(token, formula);
      masked += raw.slice(end, formula.start) + token;
      end = formula.end;
    }
    const lines = (masked + raw.slice(end)).split('\n');
    const markerPattern = new RegExp(`(${marker}\\d+${marker})`);
    const appendText = (parent: HTMLElement, text: string): void => {
      for (const part of text.split(markerPattern)) {
        if (!part) continue;
        const formula = formulas.get(part);
        if (formula) appendFormula(parent, formula, raw.slice(formula.start, formula.end));
        else parent.appendChild(document.createTextNode(part));
      }
    };
    let i = 0;

    const flushPara = (buf: string[]): void => {
      if (buf.length === 0) return;
      const p = document.createElement('p');
      buf.forEach((line, idx) => {
        if (idx > 0) p.appendChild(document.createElement('br'));
        appendInlineMd(p, line, appendText);
      });
      frag.appendChild(p);
      buf.length = 0;
    };

    const para: string[] = [];
    while (i < lines.length) {
      const line = lines[i];
      if (/^```/.test(line.trimStart())) {
        flushPara(para);
        const codeLines: string[] = [];
        i++;
        while (i < lines.length && !/^```/.test(lines[i].trimStart())) {
          codeLines.push(lines[i]);
          i++;
        }
        if (i < lines.length) i++;
        const pre = document.createElement('pre');
        const code = document.createElement('code');
        code.textContent = codeLines.join('\n');
        pre.appendChild(code);
        frag.appendChild(pre);
        continue;
      }

      if (!line.trim()) {
        flushPara(para);
        i++;
        continue;
      }

      const heading = /^(#{1,4})\s+(.+)$/.exec(line);
      if (heading) {
        flushPara(para);
        const tag = `h${heading[1].length}` as 'h1' | 'h2' | 'h3' | 'h4';
        const h = document.createElement(tag);
        appendInlineMd(h, heading[2], appendText);
        frag.appendChild(h);
        i++;
        continue;
      }

      if (/^(?:---+|\*\*\*+|___+)\s*$/.test(line.trim())) {
        flushPara(para);
        frag.appendChild(document.createElement('hr'));
        i++;
        continue;
      }

      if (/^>\s?/.test(line)) {
        flushPara(para);
        const bq = document.createElement('blockquote');
        const bqLines: string[] = [];
        while (i < lines.length && /^>\s?/.test(lines[i])) {
          bqLines.push(lines[i].replace(/^>\s?/, ''));
          i++;
        }
        bqLines.forEach((bl, idx) => {
          if (idx > 0) bq.appendChild(document.createElement('br'));
          appendInlineMd(bq, bl, appendText);
        });
        frag.appendChild(bq);
        continue;
      }

      if (/^\s*[-*+]\s+(.*)$/.test(line)) {
        flushPara(para);
        const ul = document.createElement('ul');
        while (i < lines.length) {
          const liMatch = /^\s*[-*+]\s+(.*)$/.exec(lines[i]);
          if (!liMatch) break;
          const li = document.createElement('li');
          appendInlineMd(li, liMatch[1], appendText);
          ul.appendChild(li);
          i++;
        }
        frag.appendChild(ul);
        continue;
      }

      if (/^\s*\d+[.)]\s+(.*)$/.test(line)) {
        flushPara(para);
        const ol = document.createElement('ol');
        while (i < lines.length) {
          const liMatch = /^\s*\d+[.)]\s+(.*)$/.exec(lines[i]);
          if (!liMatch) break;
          const li = document.createElement('li');
          appendInlineMd(li, liMatch[1], appendText);
          ol.appendChild(li);
          i++;
        }
        frag.appendChild(ol);
        continue;
      }

      para.push(line);
      i++;
    }
    flushPara(para);

    container.textContent = '';
    container.appendChild(frag);
  }

  /** TTS 朗读 AI 回复前剥离常见 Markdown 标记，避免把符号逐个读出来 */
  function stripMarkdownForTTS(raw: string): string {
    return raw
      .replace(/\r\n?/g, '\n')
      .replace(/^```[^\n]*$/gm, '')
      .replace(/\[([^\]\n]+)\]\((?:[^)\s\n]+)\)/g, '$1')
      .replace(/`([^`\n]+)`/g, '$1')
      .replace(/^#{1,6}\s+/gm, '')
      .replace(/^>\s?/gm, '')
      .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, '')
      .replace(
        /\*\*([^*\n]+)\*\*|__([^_\n]+)__|~~([^~\n]+)~~|\*([^*\n]+)\*/g,
        (_, a, b, c, d) => a ?? b ?? c ?? d ?? ''
      )
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function setResult(text: string, isError: boolean, asMarkdown = false): void {
    if (!ui) return;
    if (asMarkdown && !isError) {
      ui.result.className = 'result md';
      renderMarkdown(ui.result, text);
    } else {
      ui.result.className = 'result' + (isError ? ' error' : '');
      if (isError) ui.result.textContent = text;
      else renderLatex(ui.result, text);
    }
    clampToViewport();
  }

  interface MultiCardSlot {
    id: string;
    card: HTMLDivElement;
    nameEl: HTMLSpanElement;
    actionsEl: HTMLSpanElement;
    bodyEl: HTMLDivElement;
  }

  /** 0.7.0：先按列表顺序创建所有服务的骨架卡片，再并发请求、谁先返回谁先渲染 */
  function createMultiCardSkeleton(id: string, isMain: boolean): MultiCardSlot {
    const card = document.createElement('div');
    card.className = 'mcard';

    const head = document.createElement('div');
    head.className = 'mcard-head';

    const nameEl = document.createElement('span');
    nameEl.className = 'mcard-name';
    nameEl.textContent = resolveProviderLabel(id);
    nameEl.title = nameEl.textContent;
    head.appendChild(nameEl);

    if (isMain) {
      const mainTag = document.createElement('span');
      mainTag.className = 'mcard-main-tag';
      mainTag.textContent = t('panelCardMainTag');
      head.appendChild(mainTag);
    }

    const actionsEl = document.createElement('span');
    actionsEl.className = 'mcard-actions';

    head.appendChild(actionsEl);
    card.appendChild(head);

    const bodyEl = document.createElement('div');
    bodyEl.className = 'mcard-body mcard-loading' + (isMain ? ' main' : '');
    setCardBodyLoading(bodyEl);
    card.appendChild(bodyEl);

    return { id, card, nameEl, actionsEl, bodyEl };
  }

  function setCardBodyLoading(bodyEl: HTMLDivElement, message?: string): void {
    bodyEl.textContent = '';
    const sp = document.createElement('span');
    sp.className = 'spinner sm';
    const tip = document.createElement('span');
    tip.textContent = message ?? t('panelCardLoading');
    bodyEl.append(sp, tip);
  }

  function populateMultiCard(
    slot: MultiCardSlot,
    res: TranslateResponse | undefined,
    opts: { text: string; to: string; isMain: boolean; seq: number; onRetry: () => void }
  ): boolean {
    const displayName = slot.id.startsWith('llm')
      ? (res?.provider?.name || resolveProviderLabel(slot.id))
      : resolveProviderLabel(slot.id);
    slot.nameEl.textContent = displayName;
    slot.nameEl.title = displayName;
    slot.actionsEl.textContent = '';

    const ok = !!res?.ok && Array.isArray(res.results);
    const value = ok ? res!.results!.join('\n') : '';

    if (ok && (res!.cached ?? 0) > 0) {
      const tag = document.createElement('span');
      tag.className = 'mcard-tag';
      tag.textContent = t('panelCardCached');
      slot.actionsEl.appendChild(tag);
    }

    if (ok && value) {
      // 独立朗读按钮（支持任意卡片直接朗读）
      const speakBtn = document.createElement('button');
      speakBtn.className = 'mcard-btn mcard-speak';
      speakBtn.innerHTML = ICON_SVG.speak;
      speakBtn.title = t('panelCardSpeakTitle');
      speakBtn.setAttribute('aria-label', t('panelCardSpeakTitle'));
      if (settings.tts === false) speakBtn.style.display = 'none';
      speakBtn.addEventListener('click', () => {
        toggleSpeak('card:' + slot.id, value, opts.to, speakBtn);
      });
      slot.actionsEl.appendChild(speakBtn);

      // 独立复制按钮
      const copyBtn = document.createElement('button');
      copyBtn.className = 'mcard-btn mcard-copy';
      copyBtn.innerHTML = ICON_SVG.copy;
      copyBtn.title = t('panelCardCopyTitle');
      copyBtn.setAttribute('aria-label', t('panelCardCopyTitle'));
      copyBtn.addEventListener('click', async () => {
        showToast(
          (await copyText(value))
            ? t('toastCopiedProvider', { name: displayName })
            : t('toastCopyFailed')
        );
      });
      slot.actionsEl.appendChild(copyBtn);

      // 独立收藏按钮
      const favBtn = document.createElement('button');
      favBtn.className = 'mcard-btn';
      favBtn.innerHTML = ICON_SVG.fav;
      favBtn.title = t('panelCardFavTitle');
      favBtn.setAttribute('aria-label', t('panelCardFavTitle'));
      favBtn.addEventListener('click', async () => {
        const r = await send<SimpleResponse>({
          type: 'ADD_WORD',
          item: {
            word: opts.text,
            translation: value,
            provider: displayName,
            context: lastContext,
            url: location.href,
            title: document.title,
          },
        });
        if (r?.ok) {
          favBtn.classList.add('faved');
          showToast(r.duplicated ? t('toastFavedDup') : t('toastFavedOk'));
        } else {
          showToast(r?.error || t('toastFavFailed'));
        }
      });
      slot.actionsEl.appendChild(favBtn);
    }

    // 独立重译按钮（单卡跳过缓存刷新）
    const retryBtn = document.createElement('button');
    retryBtn.className = 'mcard-btn';
    retryBtn.innerHTML = ICON_SVG.retry;
    retryBtn.title = t('panelCardRetryTitle');
    retryBtn.setAttribute('aria-label', t('panelCardRetryTitle'));
    retryBtn.addEventListener('click', () => {
      if (opts.seq !== reqSeq) return;
      opts.onRetry();
    });
    slot.actionsEl.appendChild(retryBtn);

    slot.bodyEl.className =
      'mcard-body' + (ok ? '' : ' error') + (opts.isMain ? ' main' : '');
    if (ok) renderLatex(slot.bodyEl, value || t('panelCardEmpty'));
    else slot.bodyEl.textContent = res?.error || t('panelCardFailed');

    return ok;
  }

  async function runTranslate(opts?: { noCache?: boolean; fromOCR?: boolean }): Promise<void> {
    await settingsReady;
    if (!ui) return;
    const text = ui.input.value.trim();
    if (!text) return;
    cancelStreams();
    activeAIPrompt = null;
    ui.panel.classList.remove('ai');
    ui.btnFav.classList.remove('faved');
    translating = true;
    const seq = ++reqSeq;
    ui.btnGo.disabled = true;
    syncActionButtons();
    renderAIBar();
    lastResult = '';
    lastProviderName = '';
    lastTranslatedSource = text;
    if (activeSpeak) stopSpeak();

    const activeProviders = getActiveProviders();
    const multiOn = activeProviders.length > 1;
    const baseTo = langOverridden
      ? (ui.langSel.value || settings.to || 'zh-CN')
      : (settings.to || 'zh-CN');
    const to = langOverridden ? baseTo : resolveTargetLang(text, baseTo);
    if (!langOverridden && Array.from(ui.langSel.options).some((o) => o.value === to)) {
      ui.langSel.value = to;
    }
    // 短词/术语划词且未经用户手工改写时，附带语境给 LLM 做消歧
    const llmCtxMeta =
      !opts?.fromOCR && !userEdited && text.length <= 120
        ? {
            ...(lastContext ? { context: lastContext } : {}),
            ...(document.title ? { pageTitle: document.title } : {}),
          }
        : {};
    ui.panel.classList.toggle('multi', multiOn);
    if (!opts?.fromOCR) syncBadgeFromSettings();

    try {
      if (multiOn) {
        const mainId = settings.provider;
        const box = ui.result;
        box.className = 'result';
        box.textContent = '';
        renderLatex(
          ui.src,
          (opts?.fromOCR ? t('toastOcrPrefix') : '') +
            text.slice(0, 60) +
            (text.length > 60 ? '…' : '')
        );
        if (!opts?.fromOCR) setBadge(t('panelBadgeMulti', { count: activeProviders.length }));

        const total = activeProviders.length;
        let doneCount = 0;
        let okCount = 0;
        let mainResolved = false;

        const slots = activeProviders.map((pid) => {
          const slot = createMultiCardSkeleton(pid, pid === mainId);
          box.appendChild(slot.card);
          return slot;
        });
        clampToViewport();
        const initMsg = t('panelProgressInit', { total });
        ui.hint.textContent = initMsg;
        ui.hint.title = initMsg;

        const cardSeq = new Map<string, number>();
        const runOne = async (slot: MultiCardSlot, forceNoCache: boolean, isManualRetry: boolean): Promise<void> => {
          const myCardSeq = (cardSeq.get(slot.id) ?? 0) + 1;
          cardSeq.set(slot.id, myCardSeq);
          const isStale = (): boolean => seq !== reqSeq || cardSeq.get(slot.id) !== myCardSeq;
          const isMain = slot.id === mainId;
          const ctxFields = isLLMProviderId(slot.id) ? llmCtxMeta : {};
          if (isManualRetry) {
            if (activeSpeak?.id === 'card:' + slot.id) stopSpeak();
            slot.actionsEl.textContent = '';
            slot.bodyEl.className = 'mcard-body mcard-loading' + (isMain ? ' main' : '');
            setCardBodyLoading(slot.bodyEl);
          }
          let r: TranslateResponse | undefined;
          if (settings.llmStream !== false && isLLMProviderId(slot.id)) {
            let streamed = '';
            const updater = createFrameUpdater(() => {
              if (isStale()) return;
              slot.bodyEl.className = 'mcard-body streaming' + (isMain ? ' main' : '');
              renderLatex(slot.bodyEl, streamed);
              scheduleStreamLayout();
            });
            r = await streamWithFallback<TranslateResponse>({
              streamPayload: {
                type: 'STREAM_TRANSLATE',
                text,
                provider: slot.id,
                to,
                noFallback: true,
                ...ctxFields,
                ...(forceNoCache ? { noCache: true } : {}),
              },
              fallbackPayload: {
                type: 'TRANSLATE_BATCH',
                texts: [text],
                provider: slot.id,
                to,
                noFallback: true,
                ...ctxFields,
                ...(forceNoCache ? { noCache: true } : {}),
              },
              onThinking: () => {
                if (isStale() || streamed) return;
                setCardBodyLoading(slot.bodyEl, t('panelThinking'));
              },
              onChunk: (delta) => {
                if (isStale()) return;
                streamed += delta;
                updater.schedule();
              },
              isStale,
              fromDone: (ev) => ({
                ok: true,
                results: [ev.text],
                provider: ev.provider,
                cached: ev.cached ? 1 : 0,
              }),
              defaultError: t('panelCardFailed'),
              cardKey: slot.id,
            });
            updater.cancel();
            if (!r || isStale()) return;
          } else {
            r = await send<TranslateResponse>({
              type: 'TRANSLATE_BATCH',
              texts: [text],
              provider: slot.id,
              to,
              noFallback: true,
              ...ctxFields,
              ...(forceNoCache ? { noCache: true } : {}),
            });
          }
          if (isStale()) return; // 已有更新的请求 / 单卡重译 / 面板已关闭
          const ok = populateMultiCard(slot, r, {
            text,
            to,
            isMain,
            seq,
            onRetry: () => void runOne(slot, true, true),
          });
          if (ok) {
            const val = r!.results![0] ?? '';
            const name = r!.provider?.name || resolveProviderLabel(slot.id);
            if (isMain) {
              mainResolved = true;
              lastResult = val;
              lastProviderName = name;
            } else if (!mainResolved && !lastResult) {
              lastResult = val;
              lastProviderName = name;
            }
          }
          if (!isManualRetry) {
            doneCount++;
            if (ok) okCount++;
            if (doneCount < total) {
              const stepMsg = t('panelProgressStep', { done: doneCount, total, ok: okCount });
              ui!.hint.textContent = stepMsg;
              ui!.hint.title = stepMsg;
            } else {
              showToast(t('panelProgressDone', { ok: okCount, total }));
            }
          } else {
            showToast(
              ok
                ? t('panelCardRetried', { name: resolveProviderLabel(slot.id) })
                : (r?.error || t('panelCardRetryFail'))
            );
          }
          clampToViewport();
        };

        await Promise.all(slots.map((slot) => runOne(slot, !!opts?.noCache, false)));
        return;
      }

      setLoading(false);
      let r: TranslateResponse | undefined;
      const singleId = activeProviders[0];
      const singleCtx = isLLMProviderId(singleId) ? llmCtxMeta : {};
      if (settings.llmStream !== false && isLLMProviderId(singleId)) {
        let streamed = '';
        const updater = createFrameUpdater(() => {
          if (seq !== reqSeq || !ui) return;
          ui.result.className = 'result streaming';
          renderLatex(ui.result, streamed);
          scheduleStreamLayout();
        });
        r = await streamWithFallback<TranslateResponse>({
          streamPayload: {
            type: 'STREAM_TRANSLATE',
            text,
            provider: singleId,
            to,
            ...singleCtx,
            ...(opts?.noCache ? { noCache: true } : {}),
          },
          fallbackPayload: {
            type: 'TRANSLATE_BATCH',
            texts: [text],
            provider: singleId,
            to,
            ...singleCtx,
            ...(opts?.noCache ? { noCache: true } : {}),
          },
          onThinking: () => {
            if (seq !== reqSeq || streamed) return;
            setLoading(false, t('panelThinking'));
          },
          onChunk: (delta) => {
            if (seq !== reqSeq || !ui) return;
            streamed += delta;
            updater.schedule();
          },
          isStale: () => seq !== reqSeq,
          fromDone: (ev) => ({
            ok: true,
            results: [ev.text],
            provider: ev.provider,
            cached: ev.cached ? 1 : 0,
          }),
          defaultError: t('toastTranslateFailed'),
        });
        updater.cancel();
        if (!r || seq !== reqSeq) return;
      } else {
        r = await send<TranslateResponse>({
          type: 'TRANSLATE_BATCH',
          texts: [text],
          provider: singleId,
          to,
          ...singleCtx,
          ...(opts?.noCache ? { noCache: true } : {}),
        });
      }
      if (seq !== reqSeq) return; // 已有更新的请求 / 面板已关闭
      if (r?.ok) {
        lastResult = r.results?.[0] ?? '';
        lastProviderName = r.provider?.name || r.provider?.id || settings.provider || '';
        syncBadgeFromSettings(r.provider);
        setResult(lastResult, false);
        const prefix = opts?.fromOCR ? t('toastOcrPrefix') : r.provider?.mock ? 'mock · ' : '';
        renderLatex(ui.src, prefix + text.slice(0, 60) + (text.length > 60 ? '…' : ''));
        if (r.provider?.fallback) showToast(t('toastFallbackUsed'));
        else if ((r.cached ?? 0) > 0) showToast(t('toastCacheHit'));
      } else {
        if (!opts?.fromOCR) syncBadgeFromSettings(r?.provider);
        setResult(r?.error || t('toastTranslateFailed'), true);
      }
    } finally {
      if (seq === reqSeq) {
        translating = false;
        ui.btnGo.disabled = false;
        syncActionButtons();
      }
    }
  }

  /** 一键提问 AI：按指定预设向已配置 LLM 发起提问并展示结果 */
  async function runAskAI(item: AIQuickPrompt): Promise<void> {
    await settingsReady;
    if (!ui) return;
    activeAIPrompt = item;
    ui.panel.classList.remove('multi');
    ui.panel.classList.add('ai');
    ui.btnFav.classList.remove('faved');
    setBadge('✨ ' + (item.name || item.id), 'ai');
    renderLatex(ui.src, item.prompt);
    renderAIBar();

    const text = ui.input.value.trim();
    if (!text) {
      syncActionButtons();
      ui.input.focus();
      return;
    }

    cancelStreams();
    translating = true;
    const seq = ++reqSeq;
    ui.btnGo.disabled = true;
    syncActionButtons();
    lastResult = '';
    lastProviderName = '';
    lastTranslatedSource = text;
    if (activeSpeak) stopSpeak();
    setLoading(false, t('panelAiLoading'));

    try {
      let r: AskAIResponse | undefined;
      if (settings.llmStream !== false) {
        let streamed = '';
        const updater = createFrameUpdater(() => {
          if (seq !== reqSeq || !ui) return;
          ui.result.className = 'result md streaming';
          renderMarkdown(ui.result, streamed);
          scheduleStreamLayout();
        });
        r = await streamWithFallback<AskAIResponse>({
          streamPayload: {
            type: 'STREAM_ASK_AI',
            text,
            prompt: item.prompt,
            provider: item.provider || undefined,
            context: lastContext || undefined,
            pageTitle: document.title || undefined,
          },
          fallbackPayload: {
            type: 'ASK_AI',
            text,
            prompt: item.prompt,
            provider: item.provider || undefined,
            context: lastContext || undefined,
            pageTitle: document.title || undefined,
          },
          onThinking: () => {
            if (seq !== reqSeq || streamed) return;
            setLoading(false, t('panelThinking'));
          },
          onChunk: (delta) => {
            if (seq !== reqSeq || !ui) return;
            streamed += delta;
            updater.schedule();
          },
          isStale: () => seq !== reqSeq,
          fromDone: (ev) => ({ ok: true, answer: ev.text, provider: ev.provider }),
          defaultError: t('toastAiFailed'),
        });
        updater.cancel();
        if (!r || seq !== reqSeq) return;
      } else {
        r = await send<AskAIResponse>({
          type: 'ASK_AI',
          text,
          prompt: item.prompt,
          provider: item.provider || undefined,
          context: lastContext || undefined,
          pageTitle: document.title || undefined,
        });
      }
      if (seq !== reqSeq) return;
      if (r?.ok && r.answer) {
        lastResult = r.answer;
        lastProviderName = r.provider?.name || item.name || 'AI';
        setResult(r.answer, false, true);
        const info = `${lastProviderName} · ${t('panelAiHintMode')}`;
        ui.hint.textContent = info;
        ui.hint.title = info;
      } else {
        setResult(r?.error || t('toastAiFailed'), true);
      }
    } finally {
      if (seq === reqSeq) {
        translating = false;
        ui.btnGo.disabled = false;
        syncActionButtons();
      }
    }
  }

  /** 热键唤起一键提问 AI：优先选区 → 其次当前面板已有文本 → 否则打开空面板进入 AI 模式 */
  function openWithAIPrompt(item: AIQuickPrompt, explicitText?: string): void {
    const cleanExplicit = explicitText?.trim() || '';
    const info = cleanExplicit ? null : getSelectionInfo();
    if (info) {
      const ctx = getContextSentence();
      showPanel(0, 0);
      anchorRange = pinned ? null : info.range;
      placeAtRect(info.rect);
      lastContext = ctx;
      ui!.input.value = info.text;
      userEdited = false;
      void runAskAI(item);
      return;
    }
    if (cleanExplicit) {
      showPanel(
        Math.max(10, window.innerWidth / 2 - 210),
        Math.max(10, window.innerHeight / 3)
      );
      ui!.input.value = cleanExplicit;
      userEdited = false;
      void runAskAI(item);
      return;
    }
    if (isPanelVisible() && ui && ui.input.value.trim()) {
      void runAskAI(item);
      return;
    }
    showPanel(
      Math.max(10, window.innerWidth / 2 - 210),
      Math.max(10, window.innerHeight / 3),
      { focus: true }
    );
    void runAskAI(item);
  }

  /** 截图 OCR：识别裁剪图文字并立即触发翻译 */
  async function runOCR(
    croppedDataUrl: string,
    rect: { x: number; y: number; width: number; height: number }
  ): Promise<void> {
    await settingsReady;
    suppressUntil = Date.now() + 400;
    showPanel(0, 0);
    placeAtRect(new DOMRect(rect.x, rect.y, rect.width, rect.height));
    setBadge(t('panelBadgeOcr'), 'ocr');
    setLoading(false, t('panelLoadingOcr'));
    const seq = ++reqSeq;
    translating = true;
    ui!.btnGo.disabled = true;
    ui!.btnGo.textContent = t('panelBtnRecognizing');
    try {
      const r = await send<OCRResponse>({ type: 'OCR', dataUrl: croppedDataUrl });
      if (seq !== reqSeq) return;
      if (!r?.ok) {
        setResult(r?.error || t('toastOcrFailed'), true);
        return;
      }
      const text = r.text?.trim() || '';
      if (!text) {
        setResult(t('toastOcrEmpty'), true);
        return;
      }
      ui!.input.value = text;
      userEdited = false;
      renderLatex(ui!.src, t('toastOcrPrefix') + text.slice(0, 60) + (text.length > 60 ? '…' : ''));
      translating = false;
      ui!.btnGo.disabled = false;
      ui!.btnGo.textContent = t('panelBtnGo');
      void runTranslate({ fromOCR: true });
    } finally {
      if (seq === reqSeq) {
        translating = false;
        if (ui) {
          ui.btnGo.disabled = false;
          ui.btnGo.textContent = t('panelBtnGo');
        }
      }
    }
  }

  // ============================================================
  // 唤起方式
  // ============================================================

  function switchToTranslation(): void {
    if (!ui) return;
    if (!ui.input.value.trim()) {
      showPanel(lastPlace.x, lastPlace.y);
      return;
    }
    activeAIPrompt = null;
    ui.panel.classList.remove('ai');
    syncActionButtons();
    renderAIBar();
    void runTranslate();
  }

  function openFromSelection(text: string, shortcut: boolean): void {
    const info = text ? null : getSelectionInfo();
    if (isPanelVisible()) {
      if (shortcut) {
        const action = getOpenBoxShortcutAction(!!activeAIPrompt, text || info?.text, lastTranslatedSource);
        if (action === 'switch-to-translation') return switchToTranslation();
        if (action === 'close') return hidePanel();
      } else if (!text) {
        // 1) 当前在 AI 提问模式：直接切回翻译，不关闭面板
        if (activeAIPrompt && (info || ui?.input.value.trim())) {
          if (info) openWithSelection(info);
          else void runTranslate();
          return;
        }
        // 2) 页面选了新内容：直接翻译新选区而不是关掉面板
        if (info && info.text !== lastTranslatedSource) {
          openWithSelection(info);
          return;
        }
        // 3) 划词自动弹出刚刚打开（例如按住 Alt 强制选中松手瞬间）：不立即关掉
        if (Date.now() - lastAutoPopupAt < 600) {
          return;
        }
        return hidePanel();
      }
    }
    if (text) {
      openWithText(text);
    } else if (info) {
      openWithSelection(info);
    } else {
      showPanel(
        Math.max(10, window.innerWidth / 2 - 190),
        Math.max(10, window.innerHeight / 3),
        { focus: true }
      );
    }
  }

  interface SelectionInfo {
    text: string;
    rect: DOMRect;
    range: Range | null;
  }

  /** 用一段选中文本打开面板（划词自动弹出 / 快捷键共用） */
  function openWithSelection(info: SelectionInfo): void {
    const ctx = getContextSentence();
    showPanel(0, 0);
    anchorRange = pinned ? null : info.range; // showPanel 会清空锚点，须在其后设置
    placeAtRect(info.rect);
    lastContext = ctx;
    ui!.input.value = info.text;
    userEdited = false;
    void runTranslate();
  }

  /** 右键菜单「翻译选中文本」：直接用给定文本打开并翻译，忽略当前选区 */
  function openWithText(text: string): void {
    showPanel(
      Math.max(10, window.innerWidth / 2 - 190),
      Math.max(10, window.innerHeight / 3)
    );
    ui!.input.value = text;
    userEdited = false;
    void runTranslate();
  }

  function getSelectionInfo(): SelectionInfo | null {
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0) {
      const text = sel.toString().trim();
      if (text && text.length <= 4000) {
        try {
          const range = sel.getRangeAt(0).cloneRange();
          const rect = range.getBoundingClientRect();
          if (rect && (rect.width !== 0 || rect.height !== 0)) {
            return { text, rect, range };
          }
        } catch {
          /* ignore */
        }
      }
    }
    const active = document.activeElement;
    if (
      active instanceof HTMLTextAreaElement ||
      (active instanceof HTMLInputElement && /^(text|search|url|tel|email)$/i.test(active.type))
    ) {
      const start = active.selectionStart;
      const end = active.selectionEnd;
      if (typeof start === 'number' && typeof end === 'number' && end > start) {
        const text = active.value.slice(start, end).trim();
        if (text && text.length <= 4000) {
          try {
            const rect = active.getBoundingClientRect();
            if (rect && (rect.width !== 0 || rect.height !== 0)) {
              return { text, rect, range: null };
            }
          } catch {
            /* ignore */
          }
        }
      }
    }
    return null;
  }

  /** 取选区前后文的一句话，作为生词上下文（在打开面板时调用并缓存） */
  function getContextSentence(): string {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return '';
    try {
      const node = sel.anchorNode;
      const text = node?.textContent || '';
      const start = sel.anchorOffset;
      const from = Math.max(0, start - 60);
      return text.slice(from, start + 80).trim().slice(0, 140);
    } catch {
      return '';
    }
  }

  // ============================================================
  // 划词自动弹出（选中文本后自动弹出并翻译）
  // ============================================================

  let suppressUntil = 0;

  document.addEventListener(
    'mouseup',
    (e) => {
      if (window.__transboxOCR?.active) return;
      // 划词与点外部关闭只在顶层框架生效（iframe 内选区坐标换算复杂，且热键已全框架支持）
      if (!isTop) return;
      // 点击在面板内部时不处理
      if (host && e.composedPath && e.composedPath().includes(host)) return;
      if (e.button !== 0) return;
      if (Date.now() < suppressUntil) return;
      // 延迟一拍，等浏览器完成选区更新
      setTimeout(() => {
        void (async () => {
          await settingsReady;
          if (window.__transboxOCR?.active) return;
          if (Date.now() < suppressUntil) return;
          const info = getSelectionInfo();
          if (!info) {
            // 点在页面空白处（无新选区）且面板未固定、未在编辑时自动收起
            if (isPanelVisible() && !pinned && !userEdited) hidePanel();
            return;
          }
          if (!settings.autoPopup) return;
          // 面板已打开且用户手动编辑过输入框时不覆盖输入
          if (isPanelVisible() && userEdited) {
            showToast(t('toastEditingSkip'));
            return;
          }
          lastAutoPopupAt = Date.now();
          openWithSelection(info);
        })();
      }, 10);
    },
    true
  );

  // ============================================================
  // 自定义热键（录制式：任意按键组合，松开触发）
  //   - 弹窗录制 → HotkeyConfig（ctrl/alt/shift/meta + codes[]）
  //   - 匹配逻辑集中在 ../hotkey.ts 的 HotkeyTracker，诊断页共用
  //   - 在所有框架中监听（all_frames），焦点在 iframe 里也能收到
  //   - 窗口失焦时自动复位，避免「武装」状态卡死
  // ============================================================

  function isTypingTarget(target: EventTarget | null): boolean {
    const el = target as HTMLElement | null;
    if (!el?.tagName) return false;
    const tag = el.tagName.toLowerCase();
    return tag === 'input' || tag === 'textarea' || el.isContentEditable === true;
  }

  function shouldSkipForHotkey(hk: Settings['hotkey'], e: KeyboardEvent): boolean {
    // 录制式允许「无修饰键的纯键」，但为不打断输入：
    // 无修饰键且焦点在输入框（含 Shadow DOM 内部）时，只有 F1~F12 / Escape 才放行。
    const m = hotkeyMods(hk);
    const hasModifier = m.ctrl || m.alt || m.shift || m.meta;
    if (hasModifier) return false;
    const isAllowed = /^F([1-9]|1[0-2])$/.test(e.code) || e.code === 'Escape';
    if (isAllowed) return false;
    if (host && (e.target === host || e.composedPath?.().includes(host))) {
      const inner = shadowRoot?.activeElement ?? null;
      return isTypingTarget(inner) || inner?.tagName === 'SELECT';
    }
    const realTarget = (e.composedPath?.()[0] as EventTarget | undefined) ?? e.target;
    return isTypingTarget(realTarget);
  }

  const tracker = new HotkeyTracker({
    onTrigger: () => requestOpenBox(),
    shouldSkip: (e) => shouldSkipForHotkey(settings.hotkey, e),
  });
  tracker.setConfig(settings.hotkey);

  let aiTrackers: Array<{ item: AIQuickPrompt; tracker: HotkeyTracker }> = [];

  function resetAllTrackers(): void {
    tracker.reset();
    for (const entry of aiTrackers) entry.tracker.reset();
  }

  /** 设置（含主热键与一键提问 AI 热键）变化时同步给所有追踪器 */
  function syncHotkey(): void {
    tracker.setConfig(settings.hotkey);
    aiTrackers = [];
    for (const item of getEnabledAIPrompts()) {
      if (!isHotkeyValid(item.hotkey)) continue;
      const tkr = new HotkeyTracker({
        onTrigger: () => requestAskAI(item.id),
        shouldSkip: (e) => shouldSkipForHotkey(item.hotkey, e),
      });
      tkr.setConfig(item.hotkey);
      aiTrackers.push({ item, tracker: tkr });
    }
  }
  syncHotkey();

  function allHotkeyConfigs(): HotkeyConfig[] {
    return [settings.hotkey, ...aiTrackers.map((entry) => entry.item.hotkey)];
  }

  document.addEventListener(
    'keydown',
    (e) => {
      let consumed = false;
      if (isHotkeyValid(settings.hotkey) && tracker.handleKeyDown(e)) {
        consumed = true;
      }
      for (const entry of aiTrackers) {
        if (entry.tracker.handleKeyDown(e)) consumed = true;
      }
      if (consumed) {
        e.preventDefault();
        e.stopPropagation();
      } else if (shouldPreventAltDefault(allHotkeyConfigs(), e)) {
        e.preventDefault();
      }
    },
    true
  );

  document.addEventListener(
    'keyup',
    (e) => {
      let triggered = false;
      if (tracker.handleKeyUp(e)) triggered = true;
      for (const entry of aiTrackers) {
        if (entry.tracker.handleKeyUp(e)) triggered = true;
      }
      if (triggered) {
        e.preventDefault();
        e.stopPropagation();
      } else if (shouldPreventAltDefault(allHotkeyConfigs(), e)) {
        e.preventDefault();
      }
    },
    true
  );

  // 焦点离开页面（如切窗口）时按键序列断裂，复位所有追踪器武装状态
  window.addEventListener('blur', () => resetAllTrackers());

  for (const type of ['pointerdown', 'pointermove', 'pointerup', 'wheel']) {
    document.addEventListener(type, () => {
      tracker.cancelAltTap();
      for (const entry of aiTrackers) entry.tracker.cancelAltTap();
    }, { capture: true, passive: true });
  }

  // -------------- 按住热键修饰键时无视 user-select 强制可选中 --------------

  const FORCE_SELECT_ID = '__transbox_force_select__';
  let forceSelectArmed = false;
  let forceSelectOffTimer: number | undefined;

  function setForceSelect(on: boolean): void {
    if (forceSelectOffTimer !== undefined) {
      clearTimeout(forceSelectOffTimer);
      forceSelectOffTimer = undefined;
    }
    const existing = document.getElementById(FORCE_SELECT_ID);
    if (on && !existing) {
      const style = document.createElement('style');
      style.id = FORCE_SELECT_ID;
      // 覆盖 user-select: none / -webkit-user-select: none，让任意文本可选中
      style.textContent =
        '*, *::before, *::after { user-select: text !important; -webkit-user-select: text !important; }';
      document.documentElement.appendChild(style);
    } else if (!on && existing) {
      existing.remove();
    }
  }

  /**
   * 惰性武装强制选中：按下修饰键时只标记武装状态，不立即向 DOM 注入全局 * 样式；
   * 仅当用户在武装期间按下鼠标左键准备划词时才注入，避免 Alt+Tab / 快捷键反复触发全页样式重算。
   */
  function updateForceSelect(e: KeyboardEvent): void {
    const active = forceSelectActive(settings.hotkey, e);
    if (active) {
      forceSelectArmed = true;
      if (forceSelectOffTimer !== undefined) {
        clearTimeout(forceSelectOffTimer);
        forceSelectOffTimer = undefined;
      }
    } else {
      forceSelectArmed = false;
      if (e.type === 'keyup') {
        if (forceSelectOffTimer !== undefined) clearTimeout(forceSelectOffTimer);
        forceSelectOffTimer = window.setTimeout(() => {
          forceSelectOffTimer = undefined;
          if (!forceSelectArmed) setForceSelect(false);
        }, 0);
      } else {
        setForceSelect(false);
      }
    }
  }

  function mouseForceSelectActive(e: MouseEvent): boolean {
    const hk = settings.hotkey;
    if (!hk || (!hk.ctrl && !hk.alt && !hk.shift && !hk.meta)) return false;
    return (
      (!hk.ctrl || e.ctrlKey) &&
      (!hk.alt || e.altKey) &&
      (!hk.shift || e.shiftKey) &&
      (!hk.meta || e.metaKey)
    );
  }

  document.addEventListener('keydown', (e) => updateForceSelect(e), true);
  document.addEventListener('keyup', (e) => updateForceSelect(e), true);
  document.addEventListener(
    'mousedown',
    (e) => {
      if (e.button !== 0) return;
      if (host && (e.target === host || (e.target instanceof Node && host.contains(e.target)))) {
        return;
      }
      if (forceSelectArmed || mouseForceSelectActive(e)) {
        forceSelectArmed = true;
        setForceSelect(true);
      }
    },
    true
  );
  window.addEventListener('blur', () => {
    forceSelectArmed = false;
    setForceSelect(false);
  });

  // 部分站点用 JS 阻止选区（selectstart 里 preventDefault）：
  // 强制选中开启时，拦截文档级的 selectstart 处理器（尽力而为）
  document.addEventListener(
    'selectstart',
    (e) => {
      if (forceSelectArmed || document.getElementById(FORCE_SELECT_ID)) {
        e.stopImmediatePropagation();
      }
    },
    true
  );

  // ---------------- 全局按键 ----------------

  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key !== 'Escape') return;
      if (window.__transboxOCR?.active) {
        e.preventDefault();
        e.stopPropagation();
        window.__transboxOCR.cancel();
        return;
      }
      if (isPanelVisible()) {
        e.preventDefault();
        e.stopPropagation();
        hidePanel();
      }
    },
    true
  );
})();
