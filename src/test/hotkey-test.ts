// TransBox 译盒 - 热键诊断页
// 记录浏览器实际收到的按键事件，用于判断组合键是否被浏览器/系统截获。
// 与内容脚本共用 ../hotkey.ts 的 HotkeyTracker + matchHotkeyKeyDown，
// 完整测试「keydown 武装 → keyup 触发」全生命周期，并实时同步设置、语言与主题。

import { hotkeyLabel, hotkeyMods, isHotkeyValid } from '../types';
import { applyDomI18n, getUILang, setUILang, t } from '../i18n';
import type { HotkeyConfig, Settings } from '../types';
import { HotkeyTracker, matchHotkeyKeyDown, shouldPreventAltDefault } from '../hotkey';

const $ = <T extends HTMLElement>(sel: string): T => document.querySelector(sel) as T;
const log = $('#event-log');
const statusEl = $('#hk-status');

function row(text: string, highlight: boolean): void {
  const div = document.createElement('div');
  div.className = 'word-item';
  div.textContent = text;
  if (highlight) div.style.color = '#2da44e';
  log.prepend(div);
}

/** 事件里的修饰键状态（含 Meta），用于日志展示 */
function modsText(e: KeyboardEvent): string {
  return [e.ctrlKey && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift', e.metaKey && 'Meta']
    .filter(Boolean)
    .join('+') || t('diagNoMods');
}

let currentConfig: HotkeyConfig | null = null;

const tracker = new HotkeyTracker({
  onTrigger: () => {},
});

function idleStatusText(hk: HotkeyConfig | null): string {
  if (!hk) return t('diagNoConfig');
  const m = hotkeyMods(hk);
  const plain = !m.ctrl && !m.alt && !m.shift && !m.meta;
  return (
    t('diagIdle', { label: hotkeyLabel(hk, getUILang()) }) +
    (plain ? t('diagPlainWarn') : '')
  );
}

function resetStatus(): void {
  statusEl.style.color = '';
  statusEl.textContent = idleStatusText(currentConfig);
}

function applySettings(settings: Partial<Settings> | undefined): void {
  setUILang(settings?.uiLang);
  applyDomI18n(document);
  document.title = t('diagTitle');
  document.body.dataset.theme = settings?.theme || 'auto';
  const hk = settings?.hotkey;
  currentConfig = isHotkeyValid(hk) ? (hk as HotkeyConfig) : null;
  tracker.setConfig(currentConfig);
  resetStatus();
}

setUILang('auto');
applyDomI18n(document);

void chrome.storage.local
  .get('settings')
  .then((data: { settings?: Partial<Settings> }) => {
    applySettings(data.settings);
  });

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.settings) return;
  applySettings(changes.settings.newValue as Partial<Settings> | undefined);
});

document.addEventListener(
  'keydown',
  (e) => {
    const matched = matchHotkeyKeyDown(currentConfig, e);
    const wasArmed = tracker.isArmed;
    const consumed = tracker.handleKeyDown(e);
    if (consumed || shouldPreventAltDefault([currentConfig], e)) e.preventDefault();

    const armedNow = tracker.isArmed;
    const justArmed = !wasArmed && armedNow;
    const aborted = wasArmed && !armedNow;
    const highlight = matched || justArmed;

    let tag = '';
    if (justArmed) tag = t('diagTagArmed');
    else if (e.repeat && armedNow) tag = t('diagTagRepeat');
    else if (aborted) tag = t('diagTagAborted');

    row(
      `keydown  key=${JSON.stringify(e.key)}  code=${e.code}  ${modsText(e)}${tag}`,
      highlight
    );

    if (justArmed) {
      statusEl.textContent = t('diagStatusArmed');
      statusEl.style.color = '#2da44e';
    } else if (aborted) {
      statusEl.textContent = t('diagStatusAborted');
      statusEl.style.color = '';
    } else if (matched && !armedNow) {
      statusEl.textContent = t('diagStatusChord');
      statusEl.style.color = '#2da44e';
    }
  },
  true
);

document.addEventListener(
  'keyup',
  (e) => {
    const wasArmed = tracker.isArmed;
    const triggered = tracker.handleKeyUp(e);
    if (triggered || shouldPreventAltDefault([currentConfig], e)) e.preventDefault();
    row(
      `keyup    key=${JSON.stringify(e.key)}  code=${e.code}  ${modsText(e)}` +
        (triggered ? t('diagTagTriggered') : ''),
      triggered
    );
    if (triggered) {
      statusEl.textContent = t('diagStatusTriggered');
      statusEl.style.color = '#2da44e';
    } else if (wasArmed && !tracker.isArmed) {
      statusEl.textContent = t('diagStatusAborted');
      statusEl.style.color = '';
    }
  },
  true
);

window.addEventListener('blur', () => {
  const wasArmed = tracker.isArmed;
  tracker.reset();
  if (wasArmed) {
    statusEl.style.color = '';
    statusEl.textContent = t('diagStatusBlur');
  }
});

for (const type of ['pointerdown', 'pointermove', 'pointerup', 'wheel']) {
  document.addEventListener(type, () => {
    const wasArmed = tracker.isArmed;
    tracker.cancelAltTap();
    if (wasArmed && !tracker.isArmed) {
      statusEl.textContent = t('diagStatusAborted');
      statusEl.style.color = '';
    }
  }, { capture: true, passive: true });
}

$('#btn-clear').addEventListener('click', () => {
  log.textContent = '';
  tracker.reset();
  resetStatus();
});
