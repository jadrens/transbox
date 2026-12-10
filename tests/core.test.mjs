import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as esbuild from 'esbuild';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';

const rootDir = fileURLToPath(new URL('..', import.meta.url));
const buildDir = mkdtempSync(join(tmpdir(), 'transbox-test-'));

await esbuild.build({
  entryPoints: {
    types: join(rootDir, 'src/types.ts'),
    i18n: join(rootDir, 'src/i18n.ts'),
    hotkey: join(rootDir, 'src/hotkey.ts'),
    'box-shortcut': join(rootDir, 'src/content/box-shortcut.ts'),
    content: join(rootDir, 'src/content/content.ts'),
    latex: join(rootDir, 'src/latex.ts'),
    'translate-provider': join(rootDir, 'src/provider/translate-provider.ts'),
    background: join(rootDir, 'src/background.ts'),
  },
  outdir: buildDir,
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['chrome110'],
  outExtension: { '.js': '.mjs' },
  logLevel: 'silent',
});

after(() => {
  rmSync(buildDir, { recursive: true, force: true });
});

const typesMod = await import(pathToFileURL(join(buildDir, 'types.mjs')).href);
const i18nMod = await import(pathToFileURL(join(buildDir, 'i18n.mjs')).href);
const hotkeyMod = await import(pathToFileURL(join(buildDir, 'hotkey.mjs')).href);
const { getOpenBoxShortcutAction } = await import(pathToFileURL(join(buildDir, 'box-shortcut.mjs')).href);
const { findFormulas, renderLatex } = await import(pathToFileURL(join(buildDir, 'latex.mjs')).href);
const providerMod = await import(pathToFileURL(join(buildDir, 'translate-provider.mjs')).href);

describe('translation box shortcut', () => {
  it('switches from AI to translation without closing or replacing its input with a stale selection', () => {
    assert.equal(getOpenBoxShortcutAction(true, undefined, ''), 'switch-to-translation');
    assert.equal(getOpenBoxShortcutAction(true, 'old text', 'old text'), 'switch-to-translation');
  });

  it('translates a different selection in either mode instead of closing', () => {
    assert.equal(getOpenBoxShortcutAction(false, 'new text', 'old text'), 'translate-selection');
    assert.equal(getOpenBoxShortcutAction(true, 'new text', 'old text'), 'translate-selection');
  });

  it('closes an open translation box when the selection is unchanged or absent', () => {
    assert.equal(getOpenBoxShortcutAction(false, 'old text', 'old text'), 'close');
    assert.equal(getOpenBoxShortcutAction(false, undefined, 'old text'), 'close');
  });

  it('clears an AI answer on an empty-input switch and ignores an answer that arrives afterward', async () => {
    const noop = () => {};
    const elements = new Map();
    const node = () => {
      const classes = new Set();
      const listeners = new Map();
      let text = '';
      return {
        ownerDocument: document, style: {}, options: [], value: '',
        classList: {
          add: (name) => classes.add(name), remove: (name) => classes.delete(name),
          contains: (name) => classes.has(name),
          toggle: (name, flag) => flag ? classes.add(name) : classes.delete(name),
        },
        get textContent() { return text; },
        set textContent(value) { text = value; },
        appendChild(child) { text += child.textContent; },
        replaceChildren(child) { text = child.textContent; },
        addEventListener: (name, listener) => listeners.set(name, listener),
        emit: (name, event) => listeners.get(name)?.(event),
        querySelector(selector) {
          if (!elements.has(selector)) elements.set(selector, node());
          return elements.get(selector);
        },
        querySelectorAll: () => [],
        attachShadow: node,
        setAttribute: noop,
        focus: noop,
        getBoundingClientRect: () => ({ width: 380, height: 120 }),
      };
    };
    const document = {
      createElement: node, createDocumentFragment: node,
      createTextNode: (textContent) => ({ textContent }),
      documentElement: { appendChild: noop }, addEventListener: noop, compatMode: 'CSS1Compat',
    };
    const window = Object.assign(node(), {
      innerWidth: 1000, innerHeight: 800, getSelection: () => null,
      matchMedia: () => ({ addEventListener: noop }),
    });
    window.top = window;
    const copied = [];
    let now = 1000;
    let receive;
    let finishAnswer;
    const chrome = {
      storage: { onChanged: { addListener: noop } },
      runtime: {
        onMessage: { addListener: (listener) => { receive = listener; } },
        sendMessage(msg, reply) {
          if (msg.type === 'ASK_AI') finishAnswer = reply;
          else reply({ ok: true, settings: { llmStream: false, uiLang: 'en', aiPrompts: [{ id: 'test', prompt: 'Explain' }] } });
        },
      },
    };
    runInNewContext(readFileSync(join(buildDir, 'content.mjs'), 'utf8'), {
      window, document, chrome, navigator: { clipboard: { writeText: (text) => copied.push(text) } },
      HTMLTextAreaElement: class {}, HTMLInputElement: class {}, setTimeout: noop,
      Date: class extends Date { static now() { return now; } },
    });
    const flush = () => new Promise((resolve) => setImmediate(resolve));
    const ask = async () => {
      now += 1000;
      finishAnswer = undefined;
      window.emit('message', { data: { __transboxHotkey: true, aiPromptId: 'test', selectionText: 'question' } });
      await flush();
      assert.equal(typeof finishAnswer, 'function');
    };
    const switchWithEmptyInput = () => {
      elements.get('.input').value = '';
      receive({ type: 'DO_OPEN_BOX', toggle: true }, {}, noop);
    };
    await flush();
    await ask();
    finishAnswer({ ok: true, answer: 'AI answer' });
    await flush();
    assert.equal(elements.get('.result').textContent, 'AI answer');
    await elements.get('.copy').emit('click');
    assert.deepEqual(copied, ['AI answer']);

    switchWithEmptyInput();
    assert.equal(elements.get('.result').textContent, '');
    await elements.get('.copy').emit('click');
    assert.deepEqual(copied, ['AI answer']);

    await ask();
    switchWithEmptyInput();
    finishAnswer({ ok: true, answer: 'Late AI answer' });
    await flush();
    assert.equal(elements.get('.result').textContent, '');
  });
});

describe('LaTeX rendering', () => {
  it('recognizes inline and display LaTeX, including multiline equations', () => {
    const input = 'Inline $x_1$ and \\(y^2\\).\n$$\n\\frac{a}{b}\n$$\n\\[z\\]';
    assert.deepEqual(
      [...findFormulas(input)].map(({ start, end, tex, display }) => [
        input.slice(start, end), tex.trim(), display,
      ]),
      [
        ['$x_1$', 'x_1', false],
        ['\\(y^2\\)', 'y^2', false],
        ['$$\n\\frac{a}{b}\n$$', '\\frac{a}{b}', true],
        ['\\[z\\]', 'z', true],
      ]
    );
  });

  it('leaves currency, escaped dollars, incomplete formulas, code, and link destinations alone', () => {
    const input = [
      'The price is $5–$10; escaped: \\$v\\$.',
      'Example: \x60$code$\x60',
      '  \x60\x60\x60tex',
      '$fenced$',
      '  \x60\x60\x60',
      '[Math $label$](https://example.test/$query$)',
      '\\[unfinished',
      '$valid$',
    ].join('\n');
    assert.deepEqual([...findFormulas(input, true)].map(({ tex }) => tex), ['label', 'valid']);
  });

  it('renders native MathML and keeps invalid formulas and surrounding text literal', () => {
    const doc = {
      createElement: (name) => node(name),
      createElementNS: (namespace, name) => node(name, namespace),
      createTextNode: (data) => ({ name: '#text', data }),
      createDocumentFragment: () => node('#fragment'),
    };
    function node(name, namespace) {
      return {
        name,
        namespace,
        ownerDocument: doc,
        style: {},
        attributes: {},
        children: [],
        setAttribute(key, value) { this.attributes[key] = value; },
        appendChild(child) { this.children.push(child); },
        replaceChildren(...children) { this.children = children; },
      };
    }
    globalThis.document = doc;
    try {
      const container = doc.createElement('div');
      renderLatex(container, 'Text <b> $x_1$ $$\\frac{a}{b}$$ $\\notacommand$');
      const [prefix, inline, , block, , fallback] = container.children[0].children;
      assert.equal(prefix.data, 'Text <b> ');
      const inlineMath = inline.children[0].children[0];
      assert.equal(inlineMath.name, 'math');
      assert.equal(inlineMath.namespace, 'http://www.w3.org/1998/Math/MathML');
      assert.equal(inlineMath.attributes.display, undefined);
      assert.equal(block.children[0].children[0].attributes.display, 'block');
      assert.equal(fallback.data, '$\\notacommand$');
    } finally {
      delete globalThis.document;
    }
  });
});

// ============================================================
// 1. types.ts & hotkey.ts
// ============================================================

function keyEvent(type, code, mods = {}) {
  return {
    type,
    code,
    ctrlKey: !!mods.ctrl,
    altKey: !!mods.alt,
    shiftKey: !!mods.shift,
    metaKey: !!mods.meta,
    repeat: !!mods.repeat,
    timeStamp: mods.time ?? 0,
    getModifierState: (key) => key === 'AltGraph' && !!mods.altGraph,
  };
}

describe('types.ts & hotkey.ts', () => {
  const {
    hotkeyCodes,
    hotkeyLabel,
    isHotkeyValid,
    isModifierOnlyHotkey,
    detectSpeakLang,
  } = typesMod;
  const { HotkeyTracker, matchHotkeyKeyDown, forceSelectActive, shouldPreventAltDefault } = hotkeyMod;

  it('detectSpeakLang detects ja, ko, zh-CN, ru, and en-US for TTS', () => {
    assert.equal(detectSpeakLang('こんにちは'), 'ja-JP');
    assert.equal(detectSpeakLang('안녕하세요'), 'ko-KR');
    assert.equal(detectSpeakLang('你好世界'), 'zh-CN');
    assert.equal(detectSpeakLang('Привет'), 'ru-RU');
    assert.equal(detectSpeakLang('Hello world'), 'en-US');
  });

  it('isChineseText and resolveTargetLang auto-switch Chinese source to en when target is Chinese', () => {
    const { isChineseText, resolveTargetLang } = typesMod;
    for (const zhText of ['你好世界', '气相色谱法', '什么是 AES-GCM', 'AES-GCM 加密']) {
      assert.equal(isChineseText(zhText), true, `expected Chinese: ${zhText}`);
      assert.equal(resolveTargetLang(zhText, 'zh-CN'), 'en');
      assert.equal(resolveTargetLang(zhText, 'zh-TW'), 'en');
      assert.equal(resolveTargetLang(zhText, 'zh'), 'en');
      assert.equal(resolveTargetLang(zhText, 'ja'), 'ja');
    }
    for (const nonZhText of ['AES-GCM', 'The word 你好 means hello', '日本語のテスト', '한국어 漢字']) {
      assert.equal(isChineseText(nonZhText), false, `expected non-Chinese: ${nonZhText}`);
      assert.equal(resolveTargetLang(nonZhText, 'zh-CN'), 'zh-CN');
    }
  });

  it('LLM_PRESETS and isLocalLLMUrl cover major cloud and keyless local LLM providers', () => {
    const { LLM_PRESETS, isLocalLLMUrl } = typesMod;
    assert.ok(Array.isArray(LLM_PRESETS) && LLM_PRESETS.length >= 12);
    const ids = new Set(LLM_PRESETS.map((p) => p.id));
    for (const required of ['openai', 'gemini', 'deepseek', 'anthropic', 'openrouter', 'dashscope', 'zhipu', 'ollama', 'lmstudio']) {
      assert.ok(ids.has(required), `missing preset: ${required}`);
    }
    for (const p of LLM_PRESETS) {
      assert.match(p.baseURL, /^https?:\/\//);
      assert.ok(p.model.length > 0 && p.models.includes(p.model));
    }
    assert.equal(isLocalLLMUrl('http://127.0.0.1:11434/v1'), true);
    assert.equal(isLocalLLMUrl('http://localhost:1234/v1'), true);
    assert.equal(isLocalLLMUrl('https://api.openai.com/v1'), false);
    const deepseekPreset = LLM_PRESETS.find((p) => p.id === 'deepseek');
    assert.equal(deepseekPreset?.models.includes('deepseek-flash'), true);
  });

  it('send() surfaces chrome.runtime.lastError when response is undefined', async () => {
    const { send } = typesMod;
    const prevChrome = globalThis.chrome;
    try {
      globalThis.chrome = {
        runtime: {
          lastError: { message: 'The message port closed before a response was received.' },
          sendMessage(_msg, cb) {
            cb(undefined);
          },
        },
      };
      const res = await send({ type: 'TRANSLATE_BATCH', texts: ['hello'] });
      assert.deepEqual(res, {
        ok: false,
        error: 'The message port closed before a response was received.',
      });
    } finally {
      globalThis.chrome = prevChrome;
    }
  });

  it('i18n translates zh-CN and en strings, interpolates variables, and localizes providers/presets/hotkeys', () => {
    const { setUILang, getUILang, t, providerLabel, presetLabel } = i18nMod;
    const { LLM_PRESETS, codeLabel } = typesMod;
    setUILang('zh-CN');
    assert.equal(getUILang(), 'zh-CN');
    assert.equal(t('tabSettings'), '设置');
    assert.equal(t('panelProgressDone', { ok: 3, total: 4 }), '多服务对照：3/4 个服务成功');
    assert.equal(providerLabel('google'), 'Google 翻译（免 Key）');
    assert.equal(codeLabel('Space', 'zh-CN'), '空格');

    setUILang('en');
    assert.equal(getUILang(), 'en');
    assert.equal(t('tabSettings'), 'Settings');
    assert.equal(t('panelProgressDone', { ok: 3, total: 4 }), 'Multi-provider: 3/4 succeeded');
    assert.equal(providerLabel('google'), 'Google Translate (Free)');
    assert.equal(codeLabel('Space', 'en'), 'Space');
    assert.equal(codeLabel('Numpad5', 'en'), 'Numpad 5');
    assert.equal(
      hotkeyLabel({ ctrl: false, alt: true, shift: false, key: '' }, 'en'),
      'Alt (Hold & release)'
    );
    assert.equal(hotkeyLabel(null, 'en'), 'Not set');
    // Every LLM preset label in English mode must be free of CJK characters
    for (const p of LLM_PRESETS) {
      const enLabel = presetLabel(p);
      assert.equal(/[\u4e00-\u9fff]/.test(enLabel), false, `CJK leak in preset ${p.id}: ${enLabel}`);
    }
    setUILang('auto');
  });

  it('DEFAULT_AI_PROMPTS ships Alt+1 explain and Alt+2 vocab and coexists with modifier-only hotkeys', () => {
    const { DEFAULT_AI_PROMPTS } = typesMod;
    assert.equal(DEFAULT_AI_PROMPTS.length, 2);
    assert.equal(DEFAULT_AI_PROMPTS[0].prompt, '给我解释解释这个是什么');
    assert.equal(hotkeyLabel(DEFAULT_AI_PROMPTS[0].hotkey, 'zh-CN'), 'Alt + 1');
    assert.equal(DEFAULT_AI_PROMPTS[1].prompt, '给我讲解讲解这个词汇');
    assert.equal(hotkeyLabel(DEFAULT_AI_PROMPTS[1].hotkey, 'zh-CN'), 'Alt + 2');

    // Coexistence: modifier-only Alt main tracker must disarm when Digit1 is pressed for Alt+1
    let mainFired = 0;
    let ai1Fired = 0;
    let ai2Fired = 0;
    const mainTkr = new HotkeyTracker({ onTrigger: () => mainFired++ });
    const ai1Tkr = new HotkeyTracker({ onTrigger: () => ai1Fired++ });
    const ai2Tkr = new HotkeyTracker({ onTrigger: () => ai2Fired++ });
    mainTkr.setConfig({ ctrl: false, alt: true, shift: false, key: '' });
    ai1Tkr.setConfig(DEFAULT_AI_PROMPTS[0].hotkey);
    ai2Tkr.setConfig(DEFAULT_AI_PROMPTS[1].hotkey);

    const events = [
      keyEvent('keydown', 'AltLeft', { alt: true }),
      keyEvent('keydown', 'Digit1', { alt: true }),
      keyEvent('keyup', 'Digit1', { alt: true }),
      keyEvent('keyup', 'AltLeft', { alt: false }),
    ];
    for (const ev of events) {
      if (ev.type === 'keydown') {
        mainTkr.handleKeyDown(ev);
        ai1Tkr.handleKeyDown(ev);
        ai2Tkr.handleKeyDown(ev);
      } else {
        mainTkr.handleKeyUp(ev);
        ai1Tkr.handleKeyUp(ev);
        ai2Tkr.handleKeyUp(ev);
      }
    }
    assert.equal(mainFired, 0);
    assert.equal(ai1Fired, 1);
    assert.equal(ai2Fired, 0);
  });

  it('parses legacy, F1-F12, digit, chord, and modifier-only configs', () => {
    const legacy = { ctrl: false, alt: true, shift: false, key: 'T' };
    assert.deepEqual(hotkeyCodes(legacy), ['KeyT']);
    assert.equal(isHotkeyValid(legacy), true);
    assert.equal(isModifierOnlyHotkey(legacy), false);
    assert.equal(hotkeyLabel(legacy), 'Alt + T');

    assert.deepEqual(hotkeyCodes({ ctrl: false, alt: false, shift: false, key: 'F8' }), ['F8']);
    assert.deepEqual(hotkeyCodes({ ctrl: true, alt: false, shift: false, key: 'f12' }), ['F12']);
    assert.deepEqual(hotkeyCodes({ ctrl: false, alt: false, shift: false, key: '5' }), ['Digit5']);

    const chord = { ctrl: true, alt: false, shift: false, key: '', codes: ['KeyK', 'KeyJ'] };
    assert.deepEqual(hotkeyCodes(chord), ['KeyK', 'KeyJ']);
    assert.equal(hotkeyLabel(chord), 'Ctrl + K + J');

    const modOnly = { ctrl: false, alt: true, shift: false, key: '' };
    assert.deepEqual(hotkeyCodes(modOnly), []);
    assert.equal(isHotkeyValid(modOnly), true);
    assert.equal(isModifierOnlyHotkey(modOnly), true);
    assert.equal(hotkeyLabel(modOnly), 'Alt（按住后松开）');
  });

  it('tracks single key Alt+T: arms on down, triggers once on release', () => {
    let triggers = 0;
    const cfg = { ctrl: false, alt: true, shift: false, key: 'T' };
    const tracker = new HotkeyTracker({ onTrigger: () => { triggers++; } });
    tracker.setConfig(cfg);

    assert.equal(matchHotkeyKeyDown(cfg, keyEvent('keydown', 'KeyT', { alt: true })), true);
    assert.equal(matchHotkeyKeyDown(cfg, keyEvent('keydown', 'AltLeft', { alt: true })), false);

    assert.equal(tracker.handleKeyDown(keyEvent('keydown', 'AltLeft', { alt: true })), false);
    assert.equal(tracker.isArmed, false);

    assert.equal(tracker.handleKeyDown(keyEvent('keydown', 'KeyT', { alt: true })), true);
    assert.equal(tracker.isArmed, true);

    assert.equal(tracker.handleKeyUp(keyEvent('keyup', 'KeyT', { alt: true })), true);
    assert.equal(tracker.isArmed, false);
    assert.equal(triggers, 1);

    // Releasing Alt afterwards must not double-trigger
    assert.equal(tracker.handleKeyUp(keyEvent('keyup', 'AltLeft', { alt: false })), false);
    assert.equal(triggers, 1);
  });

  it('supports F1-F12 standalone hotkeys (e.g. F8)', () => {
    let triggers = 0;
    const tracker = new HotkeyTracker({ onTrigger: () => { triggers++; } });
    tracker.setConfig({ ctrl: false, alt: false, shift: false, key: 'F8' });

    assert.equal(tracker.handleKeyDown(keyEvent('keydown', 'F8')), true);
    assert.equal(tracker.isArmed, true);
    assert.equal(tracker.handleKeyUp(keyEvent('keyup', 'F8')), true);
    assert.equal(tracker.isArmed, false);
    assert.equal(triggers, 1);
  });

  it('supports multi-key chords (Ctrl+K+J): requires both held before arming, triggers on first release', () => {
    let triggers = 0;
    const tracker = new HotkeyTracker({ onTrigger: () => { triggers++; } });
    tracker.setConfig({ ctrl: true, alt: false, shift: false, key: '', codes: ['KeyK', 'KeyJ'] });

    assert.equal(tracker.handleKeyDown(keyEvent('keydown', 'ControlLeft', { ctrl: true })), false);
    assert.equal(tracker.handleKeyDown(keyEvent('keydown', 'KeyK', { ctrl: true })), false);
    assert.equal(tracker.isArmed, false);

    // Pressing J while K and Ctrl are still held arms the chord
    assert.equal(tracker.handleKeyDown(keyEvent('keydown', 'KeyJ', { ctrl: true })), true);
    assert.equal(tracker.isArmed, true);
    assert.equal(triggers, 0);

    // First key released triggers once
    assert.equal(tracker.handleKeyUp(keyEvent('keyup', 'KeyK', { ctrl: true })), true);
    assert.equal(tracker.isArmed, false);
    assert.equal(triggers, 1);

    // Remaining releases do not trigger again
    assert.equal(tracker.handleKeyUp(keyEvent('keyup', 'KeyJ', { ctrl: true })), false);
    assert.equal(tracker.handleKeyUp(keyEvent('keyup', 'ControlLeft', { ctrl: false })), false);
    assert.equal(triggers, 1);
  });

  it('supports modifier-only (Alt alone): arms on down, cancels on another key, triggers on Alt up', () => {
    let triggers = 0;
    const tracker = new HotkeyTracker({ onTrigger: () => { triggers++; } });
    tracker.setConfig({ ctrl: false, alt: true, shift: false, key: '' });

    // Clean modifier-only press & release (even if e.altKey is false on AltLeft keydown)
    assert.equal(tracker.handleKeyDown(keyEvent('keydown', 'AltLeft', { alt: false })), true);
    assert.equal(tracker.isArmed, true);
    assert.equal(tracker.handleKeyUp(keyEvent('keyup', 'AltLeft', { alt: false })), true);
    assert.equal(tracker.isArmed, false);
    assert.equal(triggers, 1);

    // Pressing another non-modifier key while armed cancels arming
    assert.equal(tracker.handleKeyDown(keyEvent('keydown', 'AltLeft', { alt: true })), true);
    assert.equal(tracker.isArmed, true);
    assert.equal(tracker.handleKeyDown(keyEvent('keydown', 'KeyA', { alt: true })), false);
    assert.equal(tracker.isArmed, false);
    assert.equal(tracker.handleKeyUp(keyEvent('keyup', 'KeyA', { alt: true })), false);
    assert.equal(tracker.handleKeyUp(keyEvent('keyup', 'AltLeft', { alt: false })), false);
    assert.equal(triggers, 1);
  });

  it('bare Alt only fires for a short uninterrupted tap of the same key', () => {
    let triggers = 0;
    const tracker = new HotkeyTracker({ onTrigger: () => { triggers++; } });
    tracker.setConfig({ ctrl: false, alt: true, shift: false, key: '' });
    const down = (code = 'AltLeft', mods = {}) =>
      tracker.handleKeyDown(keyEvent('keydown', code, { alt: true, time: 100, ...mods }));
    const up = (code = 'AltLeft', mods = {}) =>
      tracker.handleKeyUp(keyEvent('keyup', code, { time: 200, ...mods }));

    assert.equal(down(), true);
    assert.equal(up('AltLeft', { time: 500 }), true);
    assert.equal(down('AltRight'), true);
    assert.equal(up('AltRight', { time: 501 }), false);

    for (const interrupt of [
      () => down('ShiftLeft', { shift: true }),
      () => down('ControlLeft', { ctrl: true }),
      () => down('MetaLeft', { meta: true }),
      () => down('AltRight'),
      () => down('AltLeft', { repeat: true }),
      () => up('ShiftLeft', { alt: true }),
      () => up('AltRight', { alt: true }),
      () => tracker.cancelAltTap(),
      () => tracker.reset(),
    ]) {
      assert.equal(down(), true);
      interrupt();
      assert.equal(up(), false);
    }
    assert.equal(down('AltRight', { altGraph: true }), false);
    assert.equal(up('AltRight'), false);
    down('KeyA', { alt: false });
    assert.equal(down(), false);
    up('KeyA', { alt: true });
    assert.equal(up(), false);
    assert.equal(triggers, 1);
    assert.equal(down(), true);
    assert.equal(up(), true);
    assert.equal(triggers, 2);
  });

  it('handles e.repeat: returns false when disarmed, true (consumes) when armed', () => {
    let triggers = 0;
    const tracker = new HotkeyTracker({ onTrigger: () => { triggers++; } });
    tracker.setConfig({ ctrl: false, alt: true, shift: false, key: 'T' });

    // Disarmed repeat is ignored
    assert.equal(tracker.handleKeyDown(keyEvent('keydown', 'KeyT', { alt: true, repeat: true })), false);
    assert.equal(tracker.isArmed, false);

    // Arm Alt+T
    assert.equal(tracker.handleKeyDown(keyEvent('keydown', 'AltLeft', { alt: true })), false);
    assert.equal(tracker.handleKeyDown(keyEvent('keydown', 'KeyT', { alt: true })), true);
    assert.equal(tracker.isArmed, true);

    // Repeat while armed returns true to allow preventDefault
    assert.equal(tracker.handleKeyDown(keyEvent('keydown', 'KeyT', { alt: true, repeat: true })), true);
    assert.equal(tracker.isArmed, true);
    assert.equal(triggers, 0);

    assert.equal(tracker.handleKeyUp(keyEvent('keyup', 'KeyT', { alt: true })), true);
    assert.equal(triggers, 1);
  });

  it('resets arming when a superset non-modifier key is pressed while armed', () => {
    let triggers = 0;
    const tracker = new HotkeyTracker({ onTrigger: () => { triggers++; } });
    tracker.setConfig({ ctrl: false, alt: true, shift: false, key: 'T' });

    tracker.handleKeyDown(keyEvent('keydown', 'AltLeft', { alt: true }));
    assert.equal(tracker.handleKeyDown(keyEvent('keydown', 'KeyT', { alt: true })), true);
    assert.equal(tracker.isArmed, true);

    // Extra non-modifier key resets arming
    assert.equal(tracker.handleKeyDown(keyEvent('keydown', 'KeyX', { alt: true })), false);
    assert.equal(tracker.isArmed, false);

    assert.equal(tracker.handleKeyUp(keyEvent('keyup', 'KeyT', { alt: true })), false);
    assert.equal(tracker.handleKeyUp(keyEvent('keyup', 'AltLeft', { alt: false })), false);
    assert.equal(triggers, 0);
  });

  it('clears held keys on macOS Meta keyup so ghost keys do not stick', () => {
    let triggers = 0;
    const tracker = new HotkeyTracker({ onTrigger: () => { triggers++; } });
    tracker.setConfig({
      ctrl: false,
      alt: false,
      shift: false,
      meta: true,
      key: '',
      codes: ['KeyK', 'KeyJ'],
    });

    // Press Meta + K (not enough to arm), then Meta keyup happens while KeyK keyup is swallowed
    tracker.handleKeyDown(keyEvent('keydown', 'MetaLeft', { meta: true }));
    assert.equal(tracker.handleKeyDown(keyEvent('keydown', 'KeyK', { meta: true })), false);
    assert.equal(tracker.handleKeyUp(keyEvent('keyup', 'MetaLeft', { meta: false })), false);

    // Later pressing Meta + J must NOT spuriously arm as if K were still held
    tracker.handleKeyDown(keyEvent('keydown', 'MetaLeft', { meta: true }));
    assert.equal(tracker.handleKeyDown(keyEvent('keydown', 'KeyJ', { meta: true })), false);
    assert.equal(tracker.isArmed, false);
    assert.equal(triggers, 0);
  });

  it('evaluates forceSelectActive on keydown and keyup', () => {
    const altT = { ctrl: false, alt: true, shift: false, key: 'T' };
    const noMod = { ctrl: false, alt: false, shift: false, key: 'F8' };
    const ctrlShiftK = { ctrl: true, alt: false, shift: true, key: 'K' };

    assert.equal(forceSelectActive(noMod, keyEvent('keydown', 'F8')), false);
    assert.equal(forceSelectActive(null, keyEvent('keydown', 'AltLeft', { alt: true })), false);

    assert.equal(forceSelectActive(altT, keyEvent('keydown', 'AltLeft', { alt: false })), true);
    assert.equal(forceSelectActive(altT, keyEvent('keydown', 'KeyA', { alt: true })), true);
    assert.equal(forceSelectActive(altT, keyEvent('keydown', 'KeyA', { alt: false })), false);
    assert.equal(forceSelectActive(altT, keyEvent('keyup', 'AltLeft', { alt: false })), false);
    assert.equal(forceSelectActive(altT, keyEvent('keyup', 'KeyT', { alt: true })), true);

    assert.equal(forceSelectActive(ctrlShiftK, keyEvent('keydown', 'ControlLeft', { ctrl: true })), false);
    assert.equal(
      forceSelectActive(ctrlShiftK, keyEvent('keydown', 'ShiftLeft', { ctrl: true, shift: true })),
      true
    );
    assert.equal(
      forceSelectActive(ctrlShiftK, keyEvent('keyup', 'ShiftLeft', { ctrl: true, shift: false })),
      false
    );
  });

  it('shouldPreventAltDefault prevents Chrome Alt menu focus steal when Alt hotkeys exist', () => {
    const altT = { ctrl: false, alt: true, shift: false, key: 'T' };
    const ctrlK = { ctrl: true, alt: false, shift: false, key: 'K' };

    assert.equal(shouldPreventAltDefault([altT], keyEvent('keydown', 'AltLeft', { alt: true })), true);
    assert.equal(shouldPreventAltDefault([altT], keyEvent('keyup', 'AltRight', { alt: false })), true);
    assert.equal(shouldPreventAltDefault([ctrlK, altT], keyEvent('keydown', 'AltLeft', { alt: true })), true);

    // Do not hijack IME / OS combos (Shift+Alt, Ctrl+Alt, Meta+Alt)
    assert.equal(shouldPreventAltDefault([altT], keyEvent('keydown', 'AltLeft', { alt: true, shift: true })), false);
    assert.equal(shouldPreventAltDefault([altT], keyEvent('keydown', 'AltLeft', { alt: true, ctrl: true })), false);
    assert.equal(shouldPreventAltDefault([altT], keyEvent('keyup', 'AltLeft', { meta: true })), false);

    // Do not intercept non-Alt keys or when no Alt hotkey is configured
    assert.equal(shouldPreventAltDefault([altT], keyEvent('keydown', 'KeyA', { alt: true })), false);
    assert.equal(shouldPreventAltDefault([altT], keyEvent('keydown', 'ControlLeft', { ctrl: true })), false);
    assert.equal(shouldPreventAltDefault([ctrlK, null], keyEvent('keydown', 'AltLeft', { alt: true })), false);
  });
});

// ============================================================
// 2. translate-provider.ts
// ============================================================

function makeJwt(expOffsetSec) {
  const b64url = (obj) =>
    Buffer.from(JSON.stringify(obj), 'utf8')
      .toString('base64')
      .replace(/=/g, '')
      .replace(/\+/g, '-')
      .replace(/\//g, '_');
  const header = b64url({ alg: 'HS256', typ: 'JWT' });
  const payload = b64url({ exp: Math.floor(Date.now() / 1000) + expOffsetSec });
  return `${header}.${payload}.sig`;
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('translate-provider.ts', () => {
  const {
    mapBingLang,
    resolveLLMUrl,
    detectMyMemorySourceLang,
    translateBatch,
    llmOCR,
  } = providerMod;

  let originalFetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('mapBingLang maps zh/zh-CN/zh-TW/auto/empty/other languages', () => {
    assert.equal(mapBingLang('zh-CN'), 'zh-Hans');
    assert.equal(mapBingLang('zh'), 'zh-Hans');
    assert.equal(mapBingLang('ZH-cn'), 'zh-Hans');
    assert.equal(mapBingLang('zh-TW'), 'zh-Hant');
    assert.equal(mapBingLang('auto'), '');
    assert.equal(mapBingLang(''), '');
    assert.equal(mapBingLang('ja'), 'ja');
  });

  it('resolveLLMUrl strips trailing slashes and avoids doubling endpoint suffix', () => {
    assert.equal(
      resolveLLMUrl('https://api.openai.com/v1/', 'chat-completions'),
      'https://api.openai.com/v1/chat/completions'
    );
    assert.equal(
      resolveLLMUrl('https://api.openai.com/v1///', 'responses'),
      'https://api.openai.com/v1/responses'
    );
    assert.equal(
      resolveLLMUrl('https://api.openai.com/v1/chat/completions/', 'chat-completions'),
      'https://api.openai.com/v1/chat/completions'
    );
    assert.equal(
      resolveLLMUrl('https://api.openai.com/v1/responses', 'responses'),
      'https://api.openai.com/v1/responses'
    );
  });

  it('detectMyMemorySourceLang detects ja, ko, zh-CN, ru, and en', () => {
    assert.equal(detectMyMemorySourceLang('日本語のテスト'), 'ja');
    assert.equal(detectMyMemorySourceLang('カタカナ'), 'ja');
    assert.equal(detectMyMemorySourceLang('안녕하세요'), 'ko');
    assert.equal(detectMyMemorySourceLang('你好世界'), 'zh-CN');
    assert.equal(detectMyMemorySourceLang('Привет мир'), 'ru');
    assert.equal(detectMyMemorySourceLang('Hello world'), 'en');
  });

  it('GoogleProvider uses GET for short text and POST form-urlencoded when encoded > 1000 bytes', async () => {
    const calls = [];
    globalThis.fetch = async (url, init = {}) => {
      calls.push({ url: String(url), init });
      return jsonResponse([[['翻译结果', 'source']]]);
    };

    const googleSettings = {
      to: 'zh-CN',
      provider: 'google',
      autoPopup: true,
      hotkey: { ctrl: false, alt: true, shift: false, key: 'T' },
    };

    // Short text -> GET
    const shortRes = await translateBatch(['hello'], { from: 'auto', to: 'zh-CN' }, googleSettings);
    assert.deepEqual(shortRes, ['翻译结果']);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].init.method ?? 'GET', 'GET');
    assert.match(calls[0].url, /^https:\/\/translate\.googleapis\.com\/translate_a\/single\?/);
    assert.match(calls[0].url, /&q=hello$/);

    // Encoded > 1000 bytes (both ASCII >1000 and multi-byte CJK >1000 encoded) -> POST
    calls.length = 0;
    const longText = '中'.repeat(120); // 120 chars * 9 = 1080 encoded bytes
    assert.ok(encodeURIComponent(longText).length > 1000);
    const longRes = await translateBatch([longText], { from: 'zh-CN', to: 'en' }, googleSettings);
    assert.deepEqual(longRes, ['翻译结果']);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].init.method, 'POST');
    assert.equal(
      calls[0].init.headers['Content-Type'],
      'application/x-www-form-urlencoded;charset=UTF-8'
    );
    assert.equal(calls[0].init.body, new URLSearchParams({ q: longText }).toString());
    assert.equal(calls[0].url.includes('&q='), false);
  });

  it('BingProvider coalesces concurrent session fetches, sends zh-Hans, and refreshes once on 401', async () => {
    const bingSettings = {
      to: 'zh-CN',
      provider: 'bing',
      autoPopup: true,
      hotkey: { ctrl: false, alt: true, shift: false, key: 'T' },
    };

    const makeBingPage = (ig, key, token) =>
      `<html><script>IG:"${ig}";var params_AbusePreventionHelper = [${key},"${token}",3600000];</script><div data-iid="translator.5023"></div></html>`;
    let authCalls = 0;
    const translateCalls = [];

    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      if (u === 'https://www.bing.com/translator') {
        authCalls++;
        await new Promise((r) => setTimeout(r, 15));
        return new Response(makeBingPage('IG-1', '111111', 'tok-1'), { status: 200 });
      }
      translateCalls.push({ url: u, params: new URLSearchParams(init.body) });
      const text = new URLSearchParams(init.body).get('text');
      return jsonResponse([{ translations: [{ text: `译:${text}` }] }]);
    };

    const [r1, r2] = await Promise.all([
      translateBatch(['hello'], { from: 'auto', to: 'zh-CN' }, bingSettings),
      translateBatch(['world'], { from: '', to: 'zh' }, bingSettings),
    ]);

    assert.deepEqual(r1, ['译:hello']);
    assert.deepEqual(r2, ['译:world']);
    assert.equal(authCalls, 1, 'concurrent requests must share a single session fetch');
    assert.equal(translateCalls.length, 2);
    for (const c of translateCalls) {
      assert.match(c.url, /^https:\/\/www\.bing\.com\/ttranslatev3\?isVertical=1&IG=IG-1&IID=translator\.5023\./);
      assert.equal(c.params.get('fromLang'), 'auto-detect');
      assert.equal(c.params.get('to'), 'zh-Hans');
      assert.equal(c.params.get('token'), 'tok-1');
      assert.equal(c.params.get('key'), '111111');
    }

    // 401 session refresh test
    authCalls = 0;
    translateCalls.length = 0;
    let firstTranslate = true;
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      if (u === 'https://www.bing.com/translator') {
        authCalls++;
        return new Response(makeBingPage('IG-2', '222222', 'tok-2'), { status: 200 });
      }
      translateCalls.push({ url: u, params: new URLSearchParams(init.body) });
      if (firstTranslate) {
        firstTranslate = false;
        return new Response('Unauthorized', { status: 401 });
      }
      return jsonResponse([{ translations: [{ text: '刷新后成功' }] }]);
    };

    const refreshed = await translateBatch(['retry'], { from: 'en', to: 'zh-CN' }, bingSettings);
    assert.deepEqual(refreshed, ['刷新后成功']);
    assert.equal(authCalls, 1);
    assert.equal(translateCalls.length, 2);
    assert.equal(translateCalls[0].params.get('token'), 'tok-1');
    assert.equal(translateCalls[1].params.get('token'), 'tok-2');
  });

  it('MyMemoryProvider uses heuristic source lang, short-circuits equal langs, and chunks >450-char text', async () => {
    const mmSettings = {
      to: 'zh-CN',
      provider: 'mymemory',
      autoPopup: true,
      hotkey: { ctrl: false, alt: true, shift: false, key: 'T' },
    };

    const urls = [];
    globalThis.fetch = async (url) => {
      const u = String(url);
      urls.push(u);
      const q = new URL(u).searchParams.get('q') ?? '';
      return jsonResponse({ responseStatus: 200, responseData: { translatedText: `[${q}]` } });
    };

    // Heuristic source lang (never autodetect)
    const r = await translateBatch(['Hello world'], { from: 'auto', to: 'zh-CN' }, mmSettings);
    assert.deepEqual(r, ['[Hello world]']);
    assert.equal(urls.length, 1);
    const lp = new URL(urls[0]).searchParams.get('langpair');
    assert.equal(lp, 'en|zh-CN');
    assert.equal(urls[0].includes('autodetect'), false);

    // Short-circuit when detected source == target (no fetch)
    urls.length = 0;
    const sameEn = await translateBatch(['Hello world'], { from: 'auto', to: 'en' }, mmSettings);
    const sameZh = await translateBatch(['你好世界'], { from: 'auto', to: 'zh' }, mmSettings);
    assert.deepEqual(sameEn, ['Hello world']);
    assert.deepEqual(sameZh, ['你好世界']);
    assert.equal(urls.length, 0);

    // Chunk > 450-char text and rejoin cleanly (each remaining slice > 450 forces 3 chunks)
    const partA = 'A'.repeat(260) + '.';
    const partB = 'B'.repeat(300) + '.';
    const partC = 'C'.repeat(200) + '.';
    const longInput = `${partA} ${partB}\n${partC}`;
    assert.ok(longInput.length > 450);

    const out = await translateBatch([longInput], { from: 'auto', to: 'zh-CN' }, mmSettings);
    assert.equal(urls.length, 3);
    for (const u of urls) {
      const q = new URL(u).searchParams.get('q') ?? '';
      assert.ok(q.length <= 450, `chunk length ${q.length} exceeds 450`);
    }
    assert.equal(out[0], `[${partA}] [${partB}]\n[${partC}]`);
  });

  it('LLMProvider and llmOCR handle chat-completions, responses, reasoning models, and empty OCR output', async () => {
    const calls = [];
    globalThis.fetch = async (url, init = {}) => {
      const body = JSON.parse(init.body);
      calls.push({ url: String(url), headers: init.headers, body });
      if (body.model === 'o3-mini') {
        return jsonResponse({
          output: [
            { type: 'reasoning', summary: [] },
            { type: 'message', content: [{ type: 'output_text', text: '推理译文' }] },
          ],
        });
      }
      if (String(url).endsWith('/responses')) {
        return jsonResponse({ output_text: 'Responses结果' });
      }
      if (Array.isArray(body.messages?.[1]?.content)) {
        const imgUrl = body.messages[1].content[0]?.image_url?.url;
        if (imgUrl === 'data:image/png;base64,EMPTY') {
          return jsonResponse({ choices: [{ message: { content: '""' } }] });
        }
        if (imgUrl === 'data:image/png;base64,BLANK') {
          return jsonResponse({ choices: [{ message: { content: '   ' } }] });
        }
        return jsonResponse({ choices: [{ message: { content: 'OCR文字' } }] });
      }
      return jsonResponse({ choices: [{ message: { content: 'Chat译文' } }] });
    };

    const baseSettings = {
      to: 'zh-CN',
      provider: 'llm',
      autoPopup: true,
      hotkey: { ctrl: false, alt: true, shift: false, key: 'T' },
    };

    // 1) chat-completions translation
    const chatSettings = {
      ...baseSettings,
      llm: {
        baseURL: 'https://llm.example.com/v1/',
        apiKey: 'sk-chat',
        model: 'gpt-4o-mini',
        api: 'chat-completions',
        temperature: 0.2,
      },
    };
    const chatOut = await translateBatch(['Hello'], { from: 'en', to: 'zh-CN' }, chatSettings);
    assert.deepEqual(chatOut, ['Chat译文']);
    assert.equal(calls[0].url, 'https://llm.example.com/v1/chat/completions');
    assert.equal(calls[0].headers.Authorization, 'Bearer sk-chat');
    assert.equal(calls[0].body.temperature, 0.2);
    assert.equal(calls[0].body.messages[1].content, 'Hello');

    // 2) responses translation
    calls.length = 0;
    const respSettings = {
      ...baseSettings,
      llm: {
        baseURL: 'https://llm.example.com/v1',
        apiKey: 'sk-resp',
        model: 'gpt-4o',
        api: 'responses',
        temperature: 0.3,
      },
    };
    const respOut = await translateBatch(['Hello'], { from: 'auto', to: 'zh-CN' }, respSettings);
    assert.deepEqual(respOut, ['Responses结果']);
    assert.equal(calls[0].url, 'https://llm.example.com/v1/responses');
    assert.equal(calls[0].body.temperature, 0.3);
    assert.equal(calls[0].body.input[1].content, 'Hello');

    // 3) chat-completions OCR payload (image_url)
    calls.length = 0;
    const ocrChat = await llmOCR('data:image/png;base64,ABC', chatSettings);
    assert.equal(ocrChat, 'OCR文字');
    assert.deepEqual(calls[0].body.messages[1].content, [
      { type: 'image_url', image_url: { url: 'data:image/png;base64,ABC' } },
      { type: 'text', text: '提取这张图片中的所有文字。' },
    ]);

    // 4) responses OCR payload (input_image)
    calls.length = 0;
    const ocrResp = await llmOCR('data:image/png;base64,XYZ', respSettings);
    assert.equal(ocrResp, 'Responses结果');
    assert.deepEqual(calls[0].body.input[1].content, [
      { type: 'input_image', image_url: 'data:image/png;base64,XYZ' },
      { type: 'input_text', text: '提取这张图片中的所有文字。' },
    ]);

    // 5) reasoning model (o3-mini) omits temperature in both translate and OCR
    calls.length = 0;
    const o3Settings = {
      ...baseSettings,
      llm: {
        baseURL: 'https://llm.example.com/v1',
        apiKey: 'sk-o3',
        model: 'o3-mini',
        api: 'responses',
        temperature: 0.7,
      },
    };
    const o3Trans = await translateBatch(['Reason'], { to: 'zh-CN' }, o3Settings);
    assert.deepEqual(o3Trans, ['推理译文']);
    assert.equal('temperature' in calls[0].body, false);

    const o3Ocr = await llmOCR('data:image/png;base64,O3', o3Settings);
    assert.equal(o3Ocr, '推理译文');
    assert.equal('temperature' in calls[1].body, false);

    // 6) empty OCR output returns '' instead of throwing
    assert.equal(await llmOCR('data:image/png;base64,EMPTY', chatSettings), '');
    assert.equal(await llmOCR('data:image/png;base64,BLANK', chatSettings), '');

    // 7) Anthropic direct browser access header & English localized errors
    calls.length = 0;
    const claudeSettings = {
      ...baseSettings,
      uiLang: 'en',
      llm: {
        baseURL: 'https://api.anthropic.com/v1',
        apiKey: 'sk-ant',
        model: 'claude-3-5-haiku-latest',
        api: 'chat-completions',
        temperature: 0.2,
      },
    };
    await translateBatch(['Hello'], { to: 'zh-CN' }, claudeSettings);
    assert.equal(calls[0].headers['anthropic-dangerous-direct-browser-access'], 'true');

    const { describeProviderById } = providerMod;
    assert.equal(describeProviderById('google', { ...baseSettings, uiLang: 'en' }).name, 'Google Translate (Free)');
    await assert.rejects(
      () => translateBatch(['Hi'], { to: 'zh-CN' }, { ...baseSettings, uiLang: 'en', llm: { baseURL: 'https://api.openai.com/v1', apiKey: '', model: 'gpt-4o-mini', api: 'chat-completions', temperature: 0.2 } }),
      /API Key/i
    );
  });

  it('llmTranslateStream and llmAskStream parse chat-completions SSE, responses SSE, and JSON fallback', async () => {
    const { llmTranslateStream, llmAskStream } = providerMod;
    const enc = new TextEncoder();
    const sseResponse = (chunks) =>
      new Response(
        new ReadableStream({
          start(controller) {
            for (const c of chunks) controller.enqueue(enc.encode(c));
            controller.close();
          },
        }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } }
      );

    const baseSettings = {
      to: 'zh-CN',
      provider: 'llm',
      autoPopup: true,
      hotkey: { ctrl: false, alt: true, shift: false, key: 'T' },
    };

    // 1) chat/completions SSE split mid-line across chunks + keepalive comment + [DONE]
    let capturedBody = null;
    globalThis.fetch = async (_url, init) => {
      capturedBody = JSON.parse(init.body);
      return sseResponse([
        ': keepalive\n\ndata: {"choices":[{"delta":{"content":"你"}}]}\n\n',
        'data: {"choices":[{"delta":',
        '{"content":"好，"}}]}\n\ndata: {"choices":[{"delta":{"content":"世界"}}]}\n\ndata: [DONE]\n\n',
      ]);
    };
    const deltas1 = [];
    const r1 = await llmTranslateStream(
      'Hello world',
      { from: 'en', to: 'zh-CN' },
      {
        ...baseSettings,
        llm: { baseURL: 'https://llm.test/v1', apiKey: 'sk-1', model: 'gpt-4o-mini', api: 'chat-completions', temperature: 0.2 },
      },
      { onDelta: (d) => deltas1.push(d) }
    );
    assert.equal(capturedBody.stream, true);
    assert.deepEqual(deltas1, ['你', '好，', '世界']);
    assert.equal(r1.text, '你好，世界');

    // 2) responses SSE (response.output_text.delta)
    globalThis.fetch = async (_url, init) => {
      capturedBody = JSON.parse(init.body);
      return sseResponse([
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"解释："}\n\n',
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"这是一个概念。"}\n\n',
        'event: response.completed\ndata: {"type":"response.completed","response":{"output_text":"解释：这是一个概念。"}}\n\n',
      ]);
    };
    const deltas2 = [];
    const r2 = await llmAskStream(
      { text: 'QUIC', prompt: '给我解释解释这个是什么' },
      {
        ...baseSettings,
        llm: { baseURL: 'https://llm.test/v1', apiKey: 'sk-2', model: 'gpt-4o', api: 'responses', temperature: 0.3 },
      },
      { onDelta: (d) => deltas2.push(d) }
    );
    assert.equal(capturedBody.stream, true);
    assert.deepEqual(deltas2, ['解释：', '这是一个概念。']);
    assert.equal(r2.answer, '解释：这是一个概念。');

    // 3) Graceful fallback when proxy ignores stream:true and returns application/json
    globalThis.fetch = async () =>
      jsonResponse({ choices: [{ message: { content: '非流式回落结果' } }] });
    const deltas3 = [];
    const r3 = await llmTranslateStream(
      'Fallback',
      { to: 'zh-CN' },
      {
        ...baseSettings,
        llm: { baseURL: 'https://llm.test/v1', apiKey: 'sk-3', model: 'gpt-4o-mini', api: 'chat-completions', temperature: 0.2 },
      },
      { onDelta: (d) => deltas3.push(d) }
    );
    assert.deepEqual(deltas3, ['非流式回落结果']);
    assert.equal(r3.text, '非流式回落结果');

    // 4) Non-SSE JSON returned with text/plain content-type
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: '纯文本JSON回落' } }] }), {
        status: 200,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      });
    const deltas4 = [];
    const r4 = await llmTranslateStream(
      'PlainJson',
      { to: 'zh-CN' },
      {
        ...baseSettings,
        llm: { baseURL: 'https://llm.test/v1', apiKey: 'sk-4', model: 'gpt-4o-mini', api: 'chat-completions', temperature: 0.2 },
      },
      { onDelta: (d) => deltas4.push(d) }
    );
    assert.deepEqual(deltas4, ['纯文本JSON回落']);
    assert.equal(r4.text, '纯文本JSON回落');

    // 5) SSE choice.message.content & responses response.output_text.done
    globalThis.fetch = async () =>
      sseResponse([`data: ${JSON.stringify({ choices: [{ delta: {}, message: { content: 'SSE消息体' } }] })}\n\n`]);
    const deltas5 = [];
    const r5 = await llmTranslateStream(
      'MsgFallback',
      { to: 'zh-CN' },
      {
        ...baseSettings,
        llm: { baseURL: 'https://llm.test/v1', apiKey: 'sk-5', model: 'gpt-4o-mini', api: 'chat-completions', temperature: 0.2 },
      },
      { onDelta: (d) => deltas5.push(d) }
    );
    assert.deepEqual(deltas5, ['SSE消息体']);
    assert.equal(r5.text, 'SSE消息体');

    globalThis.fetch = async () =>
      sseResponse([`data: ${JSON.stringify({ type: 'response.output_text.done', text: 'ResponsesDone文本' })}\n\n`]);
    const deltas6 = [];
    const r6 = await llmAskStream(
      { text: 'QUIC', prompt: '解释' },
      {
        ...baseSettings,
        llm: { baseURL: 'https://llm.test/v1', apiKey: 'sk-6', model: 'gpt-4o', api: 'responses', temperature: 0.3 },
      },
      { onDelta: (d) => deltas6.push(d) }
    );
    assert.deepEqual(deltas6, ['ResponsesDone文本']);
    assert.equal(r6.answer, 'ResponsesDone文本');

    // 6) HTTP 200 JSON { error: { message } } surfaces in callLLM and callLLMStream (both JSON and text/plain)
    globalThis.fetch = async () => jsonResponse({ error: { message: 'Model Not Exist' } });
    await assert.rejects(
      () =>
        translateBatch(['Hi'], { to: 'zh-CN' }, {
          ...baseSettings,
          llm: { baseURL: 'https://llm.test/v1', apiKey: 'sk-err', model: 'bad-model', api: 'chat-completions', temperature: 0.2 },
        }),
      /Model Not Exist/
    );
    await assert.rejects(
      () =>
        llmTranslateStream(
          'Hi',
          { to: 'zh-CN' },
          {
            ...baseSettings,
            llm: { baseURL: 'https://llm.test/v1', apiKey: 'sk-err', model: 'bad-model', api: 'chat-completions', temperature: 0.2 },
          },
          { onDelta: () => {} }
        ),
      /Model Not Exist/
    );
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ error: { message: 'Plain Error Body' } }), {
        status: 200,
        headers: { 'Content-Type': 'text/plain' },
      });
    await assert.rejects(
      () =>
        llmTranslateStream(
          'Hi',
          { to: 'zh-CN' },
          {
            ...baseSettings,
            llm: { baseURL: 'https://llm.test/v1', apiKey: 'sk-err', model: 'bad-model', api: 'chat-completions', temperature: 0.2 },
          },
          { onDelta: () => {} }
        ),
      /Plain Error Body/
    );
  });

  it('emits onThinking once for reasoning deltas in chat-completions and responses APIs', async () => {
    const { llmTranslateStream, llmAskStream } = providerMod;
    const enc = new TextEncoder();
    const sseResponse = (chunks) =>
      new Response(
        new ReadableStream({
          start(controller) {
            for (const c of chunks) controller.enqueue(enc.encode(c));
            controller.close();
          },
        }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } }
      );
    const baseSettings = {
      to: 'zh-CN',
      provider: 'llm',
      autoPopup: true,
      hotkey: { ctrl: false, alt: true, shift: false, key: 'T' },
    };

    // chat/completions reasoning_content -> triggers onThinking once, ignores duplicate reasoning chunks
    globalThis.fetch = async () =>
      sseResponse([
        'data: {"choices":[{"delta":{"reasoning_content":"分析中..."}}]}\n\n',
        'data: {"choices":[{"delta":{"reasoning_content":"继续分析"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"最终"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"译文"}}]}\n\n',
        'data: [DONE]\n\n',
      ]);
    let thinking1 = 0;
    const deltas1 = [];
    const r1 = await llmTranslateStream(
      'cipher',
      { to: 'zh-CN' },
      {
        ...baseSettings,
        llm: { baseURL: 'https://llm.test/v1', apiKey: 'sk-r1', model: 'deepseek-reasoner', api: 'chat-completions', temperature: 0.2 },
      },
      {
        onThinking: () => { thinking1++; },
        onDelta: (d) => deltas1.push(d),
      }
    );
    assert.equal(thinking1, 1);
    assert.deepEqual(deltas1, ['最终', '译文']);
    assert.equal(r1.text, '最终译文');

    // responses reasoning summary/text delta -> triggers onThinking once before output_text
    globalThis.fetch = async () =>
      sseResponse([
        'data: {"type":"response.reasoning_summary_text.delta","delta":"thinking step 1"}\n\n',
        'data: {"type":"response.reasoning_text.delta","delta":"thinking step 2"}\n\n',
        'data: {"type":"response.output_text.delta","delta":"答案"}\n\n',
        'data: {"type":"response.completed","response":{"output_text":"答案"}}\n\n',
      ]);
    let thinking2 = 0;
    const deltas2 = [];
    const r2 = await llmAskStream(
      { text: 'AES', prompt: '解释' },
      {
        ...baseSettings,
        llm: { baseURL: 'https://llm.test/v1', apiKey: 'sk-r2', model: 'o4-mini', api: 'responses', temperature: 0.2 },
      },
      {
        onThinking: () => { thinking2++; },
        onDelta: (d) => deltas2.push(d),
      }
    );
    assert.equal(thinking2, 1);
    assert.deepEqual(deltas2, ['答案']);
    assert.equal(r2.answer, '答案');
  });

  it('injects disambiguation context/pageTitle into LLM translate prompts only when provided', async () => {
    const captured = [];
    globalThis.fetch = async (_url, init) => {
      captured.push(JSON.parse(init.body));
      return jsonResponse({ choices: [{ message: { content: '苹果' } }] });
    };
    const settings = {
      to: 'zh-CN',
      provider: 'llm',
      autoPopup: true,
      hotkey: { ctrl: false, alt: true, shift: false, key: 'T' },
      llm: { baseURL: 'https://llm.test/v1', apiKey: 'sk-ctx', model: 'gpt-4o-mini', api: 'chat-completions', temperature: 0.2 },
    };

    await translateBatch(
      ['Apple'],
      { to: 'zh-CN', context: 'Fresh Apple harvest in autumn', pageTitle: 'Orchard Guide' },
      settings
    );
    const withCtx = captured[0];
    assert.match(withCtx.messages[0].content, /参考上下文/);
    assert.match(withCtx.messages[1].content, /Orchard Guide/);
    assert.match(withCtx.messages[1].content, /Fresh Apple harvest in autumn/);
    assert.match(withCtx.messages[1].content, /\[待翻译文本\]\nApple$/);

    await translateBatch(['Apple'], { to: 'zh-CN' }, settings);
    const withoutCtx = captured[1];
    assert.equal(withoutCtx.messages[1].content, 'Apple');
    assert.doesNotMatch(withoutCtx.messages[0].content, /参考上下文/);
  });

  it('LLMProvider omits temperature for gpt-5 reasoning models', async () => {
    let capturedBody = null;
    globalThis.fetch = async (_url, init) => {
      capturedBody = JSON.parse(init.body);
      return jsonResponse({ choices: [{ message: { content: 'GPT-5译文' } }] });
    };
    const out = await translateBatch(['Hello'], { to: 'zh-CN' }, {
      to: 'zh-CN',
      provider: 'llm',
      autoPopup: true,
      hotkey: { ctrl: false, alt: true, shift: false, key: 'T' },
      llm: {
        baseURL: 'https://llm.test/v1',
        apiKey: 'sk-g5',
        model: 'gpt-5-mini',
        api: 'chat-completions',
        temperature: 0.2,
      },
    });
    assert.deepEqual(out, ['GPT-5译文']);
    assert.equal('temperature' in capturedBody, false);
  });

  it('md5Hex matches RFC 1321 test vectors and UTF-8 strings', () => {
    const { md5Hex } = providerMod;
    assert.equal(md5Hex(''), 'd41d8cd98f00b204e9800998ecf8427e');
    assert.equal(md5Hex('a'), '0cc175b9c0f1b6a831c399e269772661');
    assert.equal(md5Hex('abc'), '900150983cd24fb0d6963f7d28e17f72');
    assert.equal(md5Hex('message digest'), 'f96b697d7cb7938d525a2f31aaf161d0');
    assert.equal(md5Hex('你好'), '7eca689f0d3389d9dea66ae112e5cfd7');
  });

  it('DeepLProvider supports Free (:fx), Pro, and custom DeepLX endpoints', async () => {
    const { mapDeepLLang } = providerMod;
    assert.equal(mapDeepLLang('zh-CN', true, false), 'ZH-HANS');
    assert.equal(mapDeepLLang('zh-TW', true, false), 'ZH-HANT');
    assert.equal(mapDeepLLang('zh-CN', true, true), 'ZH');
    assert.equal(mapDeepLLang('auto', false, false), '');

    const calls = [];
    globalThis.fetch = async (url, init = {}) => {
      calls.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
      if (String(url).includes('deeplx.local')) {
        return jsonResponse({ code: 200, data: `DX:${JSON.parse(init.body).text}` });
      }
      const req = JSON.parse(init.body);
      return jsonResponse({
        translations: req.text.map((t) => ({ text: `DL:${t}` })),
      });
    };

    const base = { to: 'zh-CN', provider: 'deepl', autoPopup: true, hotkey: { ctrl: false, alt: true, shift: false, key: 'T' } };
    // Free API (:fx)
    const freeRes = await translateBatch(['hi', 'bye'], { to: 'zh-CN' }, { ...base, deepl: { apiKey: 'key-1:fx', baseURL: '' } });
    assert.deepEqual(freeRes, ['DL:hi', 'DL:bye']);
    assert.equal(calls[0].url, 'https://api-free.deepl.com/v2/translate');
    assert.equal(calls[0].headers.Authorization, 'DeepL-Auth-Key key-1:fx');
    assert.equal(calls[0].body.target_lang, 'ZH-HANS');

    // Pro API
    calls.length = 0;
    await translateBatch(['hi'], { from: 'en', to: 'ja' }, { ...base, deepl: { apiKey: 'pro-key', baseURL: '' } });
    assert.equal(calls[0].url, 'https://api.deepl.com/v2/translate');
    assert.equal(calls[0].body.source_lang, 'EN');
    assert.equal(calls[0].body.target_lang, 'JA');

    // DeepLX custom endpoint
    calls.length = 0;
    const dxRes = await translateBatch(['hello'], { to: 'zh-CN' }, { ...base, deepl: { apiKey: 'tok', baseURL: 'http://deeplx.local/translate' } });
    assert.deepEqual(dxRes, ['DX:hello']);
    assert.equal(calls[0].url, 'http://deeplx.local/translate');
    assert.equal(calls[0].headers.Authorization, 'Bearer tok');
    assert.equal(calls[0].body.target_lang, 'ZH');
  });

  it('YoudaoProvider, BaiduProvider, and TencentProvider sign requests and parse responses', async () => {
    const { mapYoudaoLang, mapBaiduLang, mapTencentLang, sha256Hex, md5Hex } = providerMod;
    assert.equal(mapYoudaoLang('zh-CN'), 'zh-CHS');
    assert.equal(mapBaiduLang('ja'), 'jp');
    assert.equal(mapTencentLang('zh-TW'), 'zh-TW');

    const base = { to: 'zh-CN', autoPopup: true, hotkey: { ctrl: false, alt: true, shift: false, key: 'T' } };

    // 1) Youdao v3 SHA-256
    let ydParams = null;
    globalThis.fetch = async (url, init = {}) => {
      assert.equal(String(url), 'https://openapi.youdao.com/api');
      ydParams = new URLSearchParams(init.body);
      return jsonResponse({ errorCode: '0', translation: ['有道译文'] });
    };
    const ydRes = await translateBatch(['hello'], { from: 'auto', to: 'zh-CN' }, {
      ...base,
      provider: 'youdao',
      youdao: { appKey: 'yd-app', appSecret: 'yd-sec' },
    });
    assert.deepEqual(ydRes, ['有道译文']);
    assert.equal(ydParams.get('signType'), 'v3');
    const expectedYdSign = await sha256Hex(
      `yd-apphello${ydParams.get('salt')}${ydParams.get('curtime')}yd-sec`
    );
    assert.equal(ydParams.get('sign'), expectedYdSign);

    // 2) Baidu MD5 + multi-line trans_result
    let bdParams = null;
    globalThis.fetch = async (url, init = {}) => {
      assert.equal(String(url), 'https://fanyi-api.baidu.com/api/trans/vip/translate');
      bdParams = new URLSearchParams(init.body);
      return jsonResponse({
        trans_result: [
          { src: 'line1', dst: '第一行' },
          { src: 'line2', dst: '第二行' },
        ],
      });
    };
    const bdRes = await translateBatch(['line1\nline2'], { from: 'auto', to: 'zh-CN' }, {
      ...base,
      provider: 'baidu',
      baidu: { appId: 'bd-id', secretKey: 'bd-sec' },
    });
    assert.deepEqual(bdRes, ['第一行\n第二行']);
    assert.equal(
      bdParams.get('sign'),
      md5Hex(`bd-idline1\nline2${bdParams.get('salt')}bd-sec`)
    );

    // 3) Tencent TC3-HMAC-SHA256 + TextTranslateBatch chunking (>1800 chars)
    const tcCalls = [];
    globalThis.fetch = async (url, init = {}) => {
      assert.equal(String(url), 'https://tmt.tencentcloudapi.com');
      const body = JSON.parse(init.body);
      tcCalls.push({ headers: init.headers, body });
      return jsonResponse({
        Response: {
          TargetTextList: body.SourceTextList.map((s) => `TC:${s.length}`),
        },
      });
    };
    const bigA = 'a'.repeat(1000);
    const bigB = 'b'.repeat(1000);
    const tcRes = await translateBatch([bigA, bigB], { from: 'en', to: 'zh-CN' }, {
      ...base,
      provider: 'tencent',
      tencent: { secretId: 'tc-id', secretKey: 'tc-sec', region: 'ap-shanghai' },
    });
    assert.deepEqual(tcRes, ['TC:1000', 'TC:1000']);
    assert.equal(tcCalls.length, 2, 'should chunk SourceTextList when > 1800 chars');
    assert.equal(tcCalls[0].headers['X-TC-Action'], 'TextTranslateBatch');
    assert.equal(tcCalls[0].headers['X-TC-Region'], 'ap-shanghai');
    assert.match(
      tcCalls[0].headers.Authorization,
      /^TC3-HMAC-SHA256 Credential=tc-id\/\d{4}-\d{2}-\d{2}\/tmt\/tc3_request, SignedHeaders=content-type;host, Signature=[0-9a-f]{64}$/
    );
  });

  it('supports multiple custom LLM profiles (llm:<slug>) via listProviders and translateBatch', async () => {
    const { listProviders, describeProviderById } = providerMod;
    const settings = {
      to: 'zh-CN',
      provider: 'llm:deepseek',
      autoPopup: true,
      hotkey: { ctrl: false, alt: true, shift: false, key: 'T' },
      customLLMs: [
        {
          id: 'llm:deepseek',
          name: 'DeepSeek',
          baseURL: 'https://api.deepseek.com/v1',
          apiKey: 'sk-ds',
          model: 'deepseek-chat',
          api: 'chat-completions',
          temperature: 0.1,
        },
      ],
    };
    const list = listProviders(settings);
    assert.ok(list.some((p) => p.id === 'llm:deepseek' && p.customLLM === true));
    assert.match(describeProviderById('llm:deepseek', settings).name, /DeepSeek · deepseek-chat/);

    globalThis.fetch = async (url, init) => {
      assert.equal(String(url), 'https://api.deepseek.com/v1/chat/completions');
      const body = JSON.parse(init.body);
      assert.equal(body.model, 'deepseek-chat');
      return jsonResponse({ choices: [{ message: { content: 'DS译文' } }] });
    };
    const out = await translateBatch(['hi'], { to: 'zh-CN' }, settings);
    assert.deepEqual(out, ['DS译文']);

    // Local Ollama endpoint works without API Key and omits Authorization header
    let capturedHeaders = null;
    globalThis.fetch = async (url, init) => {
      assert.equal(String(url), 'http://127.0.0.1:11434/v1/chat/completions');
      capturedHeaders = init.headers;
      return jsonResponse({ choices: [{ message: { content: '本地译文' } }] });
    };
    const localOut = await translateBatch(['hi'], { to: 'zh-CN' }, {
      ...settings,
      provider: 'llm',
      llm: {
        baseURL: 'http://127.0.0.1:11434/v1',
        apiKey: '',
        model: 'qwen2.5:7b',
        api: 'chat-completions',
        temperature: 0.2,
      },
    });
    assert.deepEqual(localOut, ['本地译文']);
    assert.equal('Authorization' in capturedHeaders, false);

    // llmOCR falls back to first configured custom LLM when default llm has no key
    globalThis.fetch = async (url, init) => {
      assert.equal(String(url), 'https://api.deepseek.com/v1/chat/completions');
      const body = JSON.parse(init.body);
      assert.equal(body.model, 'deepseek-chat');
      return jsonResponse({ choices: [{ message: { content: '自定义OCR' } }] });
    };
    const ocrCustom = await llmOCR('data:image/png;base64,CUSTOM', {
      ...settings,
      llm: { baseURL: 'https://api.openai.com/v1', apiKey: '', model: 'gpt-4o-mini', api: 'chat-completions', temperature: 0.2 },
    });
    assert.equal(ocrCustom, '自定义OCR');
  });
});

// ============================================================
// 3. background.ts integration
// ============================================================

function createChromeMock() {
  const store = new Map();
  let messageListener = null;
  let connectListener = null;
  let commandListener = null;
  const tabMessages = [];
  const runtimeBroadcasts = [];
  const ttsEvents = [];

  const clone = (v) => (v === undefined ? undefined : structuredClone(v));

  const chromeMock = {
    runtime: {
      lastError: undefined,
      getURL: (path) => 'chrome-extension://transbox-test/' + path,
      onMessage: {
        addListener(fn) {
          messageListener = fn;
        },
      },
      onConnect: {
        addListener(fn) {
          connectListener = fn;
        },
      },
      onInstalled: {
        addListener() {},
      },
      sendMessage(msg, cb) {
        runtimeBroadcasts.push(msg);
        cb?.(undefined);
      },
    },
    storage: {
      local: {
        async get(keys) {
          const out = {};
          if (keys == null) {
            for (const [k, v] of store.entries()) out[k] = clone(v);
            return out;
          }
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) {
            if (store.has(k)) out[k] = clone(store.get(k));
          }
          return out;
        },
        async set(obj) {
          for (const [k, v] of Object.entries(obj)) {
            store.set(k, clone(v));
          }
        },
        async remove(keys) {
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) store.delete(k);
        },
      },
    },
    i18n: {
      getUILanguage() {
        return 'zh-CN';
      },
    },
    commands: {
      onCommand: {
        addListener(fn) {
          commandListener = fn;
        },
      },
    },
    contextMenus: {
      removeAll(cb) {
        cb?.();
      },
      create(_opts, cb) {
        cb?.();
      },
      onClicked: { addListener() {} },
    },
    action: {
      async setBadgeBackgroundColor() {},
      async setBadgeText() {},
    },
    tabs: {
      async query() {
        return [];
      },
      async sendMessage(tabId, payload) {
        tabMessages.push({ tabId, payload });
      },
      async get() {
        return undefined;
      },
      async captureVisibleTab() {
        return '';
      },
    },
    windows: { WINDOW_ID_CURRENT: -2 },
    scripting: {
      async executeScript() {
        return [];
      },
    },
    tts: {
      stop() {},
      speak(text, opts) {
        ttsEvents.push({ text, opts });
      },
    },
  };

  function sendRuntimeMessage(msg, sender = {}) {
    assert.ok(messageListener, 'background.ts should register runtime.onMessage listener');
    return new Promise((resolve) => {
      messageListener(msg, sender, (res) => resolve(res));
    });
  }

  function openStreamPort(name = 'transbox-stream') {
    assert.ok(connectListener, 'background.ts should register runtime.onConnect listener');
    const serverMsgListeners = [];
    const serverDiscListeners = [];
    const clientEvents = [];
    let closed = false;
    let resolveDone = null;
    const donePromise = new Promise((r) => {
      resolveDone = r;
    });
    const serverPort = {
      name,
      onMessage: { addListener: (fn) => serverMsgListeners.push(fn) },
      onDisconnect: { addListener: (fn) => serverDiscListeners.push(fn) },
      postMessage(ev) {
        if (closed) throw new Error('Port closed');
        clientEvents.push(clone(ev));
        if (ev?.type === 'done' || ev?.type === 'error') resolveDone?.(clientEvents);
      },
      disconnect() {
        closed = true;
      },
    };
    connectListener(serverPort);
    return {
      send(msg) {
        for (const fn of serverMsgListeners) fn(clone(msg));
      },
      disconnect() {
        if (closed) return;
        closed = true;
        for (const fn of serverDiscListeners) fn();
        resolveDone?.(clientEvents);
      },
      events: clientEvents,
      waitDone: () => donePromise,
    };
  }

  return {
    chromeMock, store, sendRuntimeMessage, openStreamPort, tabMessages, runtimeBroadcasts, ttsEvents,
    fireCommand: (command) => commandListener(command),
  };
}

describe('background.ts integration', () => {
  let originalChrome;
  let originalFetch;
  let chromeEnv;

  before(async () => {
    originalChrome = globalThis.chrome;
    chromeEnv = createChromeMock();
    globalThis.chrome = chromeEnv.chromeMock;
    await import(pathToFileURL(join(buildDir, 'background.mjs')).href);
  });

  after(() => {
    globalThis.chrome = originalChrome;
  });

  beforeEach(async () => {
    originalFetch = globalThis.fetch;
    chromeEnv.store.clear();
    chromeEnv.tabMessages.length = 0;
    chromeEnv.runtimeBroadcasts.length = 0;
    chromeEnv.ttsEvents.length = 0;
    await chromeEnv.sendRuntimeMessage({ type: 'CLEAR_CACHE' });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('requests a translation-box toggle from the Chrome shortcut, not from the popup open action', { timeout: 2000 }, async (test) => {
    const { chromeMock, fireCommand, sendRuntimeMessage } = chromeEnv;
    test.mock.method(chromeMock.tabs, 'query', async () => [{ id: 7, url: 'https://example.test/' }]);
    let notifySent;
    const sent = new Promise((resolve) => {
      notifySent = resolve;
    });
    const send = test.mock.method(chromeMock.tabs, 'sendMessage', async (tabId, payload) => {
      notifySent({ tabId, payload });
    });
    fireCommand('open-translate-box');
    assert.deepEqual(await sent, { tabId: 7, payload: { type: 'DO_OPEN_BOX', toggle: true } });

    assert.equal((await sendRuntimeMessage({ type: 'OPEN_BOX_ACTIVE' })).ok, true);
    assert.deepEqual(send.mock.calls[1].arguments, [7, { type: 'DO_OPEN_BOX' }]);
  });

  it('GET_SETTINGS returns expected defaults and providers list', async () => {
    const res = await chromeEnv.sendRuntimeMessage({ type: 'GET_SETTINGS' });
    assert.equal(res.ok, true);
    assert.deepEqual(res.settings, {
      to: 'zh-CN',
      provider: 'google',
      autoPopup: true,
      autoCloseOnLeave: false,
      autoCloseDelayMs: 500,
      autoFallback: true,
      fallbackProvider: 'bing',
      tts: true,
      bilingual: false,
      theme: 'auto',
      uiLang: 'auto',
      llmStream: true,
      multiEnabled: false,
      multiProviders: [],
      providerOrder: [],
      hotkey: { ctrl: false, alt: true, shift: false, meta: false, key: 'T', codes: [] },
      aiPrompts: [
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
      ],
      llm: {
        baseURL: 'https://api.openai.com/v1',
        apiKey: '',
        model: 'gpt-4o-mini',
        api: 'chat-completions',
        temperature: 0.2,
      },
      customLLMs: [],
      deepl: { apiKey: '', baseURL: '' },
      youdao: { appKey: '', appSecret: '' },
      baidu: { appId: '', secretKey: '' },
      tencent: { secretId: '', secretKey: '', region: 'ap-beijing' },
    });
    assert.deepEqual(res.provider, {
      name: 'Google 翻译（免 Key）',
      mock: false,
      id: 'google',
    });
    assert.deepEqual(
      res.providers.map((p) => p.id),
      ['google', 'bing', 'mymemory', 'deepl', 'youdao', 'baidu', 'tencent', 'llm', 'mock']
    );
    assert.equal(res.providers.find((p) => p.id === 'llm')?.needsConfig, true);
    assert.equal(res.providers.find((p) => p.id === 'deepl')?.needsConfig, true);
  });

  it('TRANSLATE_BATCH handles noFallback, automatic fallback, and LLM model cache busting', async () => {
    // 1) noFallback: true fails directly without calling fallbackProvider
    await chromeEnv.chromeMock.storage.local.set({
      settings: { provider: 'bing', autoFallback: true, fallbackProvider: 'google' },
    });
    const requestedUrls = [];
    globalThis.fetch = async (url) => {
      const u = String(url);
      requestedUrls.push(u);
      if (u.includes('bing.com')) {
        return new Response('Bing Down', { status: 500 });
      }
      return jsonResponse([[['Google译文', 'hello']]]);
    };

    const noFb = await chromeEnv.sendRuntimeMessage({
      type: 'TRANSLATE_BATCH',
      texts: ['hello'],
      noFallback: true,
    });
    assert.equal(noFb.ok, false);
    assert.match(noFb.error, /Bing/);
    assert.equal(
      requestedUrls.some((u) => u.includes('translate.googleapis.com')),
      false
    );

    // 2) noFallback omitted -> falls back to fallbackProvider ('google')
    requestedUrls.length = 0;
    const withFb = await chromeEnv.sendRuntimeMessage({
      type: 'TRANSLATE_BATCH',
      texts: ['hello'],
    });
    assert.equal(withFb.ok, true);
    assert.deepEqual(withFb.results, ['Google译文']);
    assert.equal(withFb.provider?.id, 'google');
    assert.equal(withFb.provider?.fallback, true);
    assert.equal(withFb.cached, 0);

    // 3) Changing LLM model busts cache key
    let llmFetchCount = 0;
    const seenModels = [];
    globalThis.fetch = async (_url, init) => {
      llmFetchCount++;
      const body = JSON.parse(init.body);
      seenModels.push(body.model);
      return jsonResponse({
        choices: [{ message: { content: `model=${body.model}` } }],
      });
    };

    await chromeEnv.chromeMock.storage.local.set({
      settings: {
        provider: 'llm',
        autoFallback: false,
        llm: {
          baseURL: 'https://llm.test/v1',
          apiKey: 'sk-bg',
          model: 'gpt-4o-mini',
          api: 'chat-completions',
          temperature: 0.2,
        },
      },
    });

    const first = await chromeEnv.sendRuntimeMessage({ type: 'TRANSLATE_BATCH', texts: ['cache me'] });
    assert.equal(first.ok, true);
    assert.deepEqual(first.results, ['model=gpt-4o-mini']);
    assert.equal(first.cached, 0);
    assert.equal(llmFetchCount, 1);

    const hit = await chromeEnv.sendRuntimeMessage({ type: 'TRANSLATE_BATCH', texts: ['cache me'] });
    assert.equal(hit.ok, true);
    assert.deepEqual(hit.results, ['model=gpt-4o-mini']);
    assert.equal(hit.cached, 1);
    assert.equal(llmFetchCount, 1);

    // Change LLM model -> cache miss
    await chromeEnv.chromeMock.storage.local.set({
      settings: {
        provider: 'llm',
        autoFallback: false,
        llm: {
          baseURL: 'https://llm.test/v1',
          apiKey: 'sk-bg',
          model: 'gpt-4o',
          api: 'chat-completions',
          temperature: 0.2,
        },
      },
    });

    const busted = await chromeEnv.sendRuntimeMessage({ type: 'TRANSLATE_BATCH', texts: ['cache me'] });
    assert.equal(busted.ok, true);
    assert.deepEqual(busted.results, ['model=gpt-4o']);
    assert.equal(busted.cached, 0);
    assert.equal(llmFetchCount, 2);
    assert.deepEqual(seenModels, ['gpt-4o-mini', 'gpt-4o']);
  });

  it('exports and restores all data, including unsaved cache and vocabulary metadata', async () => {
    const { chromeMock, sendRuntimeMessage, store } = chromeEnv;
    const popup = { url: chromeMock.runtime.getURL('popup/popup.html') };
    const settings = {
      provider: 'llm',
      to: 'zh-CN',
      autoFallback: false,
      hotkey: { ctrl: false, alt: true, shift: false, key: '', codes: ['KeyQ'] },
      llm: { baseURL: 'https://llm.test/v1', apiKey: 'fixture-key', model: 'test', api: 'responses' },
      customLLMs: [{ id: 'llm:custom', name: 'Custom', apiKey: 'fixture-custom-key' }],
      aiPrompts: [{ id: 'custom', name: 'Explain', prompt: 'Explain {text}', hotkey: {} }],
    };
    const words = [{ id: 'saved-id', word: 'hello', translation: '你好', time: 100, context: 'hello there' }];
    const oldCache = { entries: { 'llm|zh-CN|auto|expired': { t: 1, v: ['expired'] } } };
    await chromeMock.storage.local.set({ settings, words, transboxCache: oldCache });
    globalThis.fetch = async () => jsonResponse({ output_text: 'cached translation' });
    const translated = await sendRuntimeMessage({ type: 'TRANSLATE_BATCH', texts: ['backup me'] });
    assert.equal(translated.ok, true);

    const result = await sendRuntimeMessage({ type: 'EXPORT_BACKUP' }, popup);
    assert.equal(result.ok, true);
    const backup = JSON.parse(JSON.stringify(result.backup));
    assert.equal(backup.format, 'transbox-backup');
    assert.equal(backup.version, 1);
    assert.deepEqual(backup.data.settings, settings);
    assert.deepEqual(backup.data.words, words);
    assert.deepEqual(Object.values(backup.data.transboxCache.entries).map(({ v }) => v),
      [['cached translation']]);

    await sendRuntimeMessage({ type: 'CLEAR_WORDS' });
    await chromeMock.storage.local.set({ settings: { provider: 'bing', uiLang: 'en' } });
    await sendRuntimeMessage({ type: 'CLEAR_CACHE' });
    assert.equal((await sendRuntimeMessage({ type: 'RESTORE_BACKUP', backup }, popup)).ok, true);
    assert.deepEqual(store.get('words'), words);
    assert.equal(store.get('settings').llm.apiKey, 'fixture-key');
    assert.equal(store.get('settings').customLLMs[0].apiKey, 'fixture-custom-key');
    assert.deepEqual(store.get('settings').hotkey.codes, ['KeyQ']);
    assert.equal(store.get('settings').uiLang, 'auto');
    assert.deepEqual(store.get('transboxCache'), backup.data.transboxCache);
    globalThis.fetch = async () => assert.fail('restored cache should not call a provider');
    const hit = await sendRuntimeMessage({ type: 'TRANSLATE_BATCH', texts: ['backup me'] });
    assert.equal(hit.cached, 1);
    assert.deepEqual(hit.results, ['cached translation']);

    const empty = { ...backup, data: { settings: {}, words: [], transboxCache: { entries: {} } } };
    assert.equal((await sendRuntimeMessage({ type: 'RESTORE_BACKUP', backup: empty }, popup)).ok, true);
    assert.deepEqual(store.get('words'), []);
    assert.deepEqual(store.get('transboxCache'), { entries: {} });
  });

  it('restores settings and vocabulary without the cache when the backup exceeds local storage quota', async (test) => {
    const { chromeMock, sendRuntimeMessage, store } = chromeEnv;
    const popup = { url: chromeMock.runtime.getURL('popup/popup.html') };
    const local = chromeMock.storage.local;
    const originalSet = local.set;
    const quota = 10 * 1024 * 1024;
    test.mock.method(local, 'set', async (items) => {
      const next = new Map([...store, ...Object.entries(items)]);
      const bytes = [...next].reduce((sum, [k, v]) =>
        sum + Buffer.byteLength(k) + Buffer.byteLength(JSON.stringify(v)), 0);
      if (bytes > quota) throw new Error('Resource::kQuotaBytes quota exceeded');
      await originalSet(items);
    });

    const settings = { provider: 'llm', autoFallback: false, llm: { apiKey: 'fixture-key' } };
    const words = [{ id: 'saved', word: 'hello', translation: '你好', time: 100 }];
    await local.set({ settings, words });
    globalThis.fetch = async () => jsonResponse({
      choices: [{ message: { content: 'x'.repeat(quota) } }],
    });
    assert.equal((await sendRuntimeMessage({ type: 'TRANSLATE_BATCH', texts: ['large'] })).ok, true);
    const { ok, backup } = await sendRuntimeMessage({ type: 'EXPORT_BACKUP' }, popup);
    assert.equal(ok, true);
    assert.ok(Buffer.byteLength(JSON.stringify(backup)) > quota);

    await sendRuntimeMessage({ type: 'CLEAR_CACHE' });
    await sendRuntimeMessage({ type: 'CLEAR_WORDS' });
    assert.deepEqual(await sendRuntimeMessage({ type: 'RESTORE_BACKUP', backup }, popup),
      { ok: true, cacheRestored: false });
    assert.equal(store.get('settings').llm.apiKey, 'fixture-key');
    assert.deepEqual(store.get('words'), words);
    assert.deepEqual(store.get('transboxCache').entries, {});
    const after = await sendRuntimeMessage({ type: 'EXPORT_BACKUP' }, popup);
    assert.equal(Object.keys(after.backup.data.transboxCache.entries).length, 0);
  });

  it('rejects invalid versions, malformed backups and non-popup requests without writing', async () => {
    const { chromeMock, sendRuntimeMessage, store } = chromeEnv;
    const popup = { url: chromeMock.runtime.getURL('popup/popup.html') };
    const outside = { url: 'https://example.test/', tab: { id: 1 } };
    const data = { settings: { provider: 'bing' }, words: [], transboxCache: { entries: {} } };
    const backup = { format: 'transbox-backup', version: 1, data };
    await chromeMock.storage.local.set({ settings: { provider: 'mock' } });
    assert.equal((await sendRuntimeMessage({ type: 'EXPORT_BACKUP' }, outside)).ok, false);
    assert.equal((await sendRuntimeMessage({ type: 'RESTORE_BACKUP', backup }, outside)).ok, false);
    for (const invalid of [
      { ...backup, version: 2 },
      { ...backup, data: { ...data, settings: { llm: { apiKey: 123 } } } },
      { ...backup, data: { ...data, words: [{ id: 'missing-fields' }] } },
      { ...backup, data: { ...data, transboxCache: { entries: { 'a|b': { v: [1], t: 0 } } } } },
    ]) {
      const result = await sendRuntimeMessage({ type: 'RESTORE_BACKUP', backup: invalid }, popup);
      assert.equal(result.ok, false);
    }
    assert.deepEqual([...store.entries()], [['settings', { provider: 'mock' }]]);
  });

  it('ADD_WORD / IMPORT_WORDS serialize concurrent adds, support 划译助手 format, and evict oldest at 5000 cap', async () => {
    // Concurrent ADD_WORD calls must not lose items
    const concurrent = Array.from({ length: 10 }, (_, i) =>
      chromeEnv.sendRuntimeMessage({
        type: 'ADD_WORD',
        item: { word: `word-${i}`, translation: `译-${i}` },
      })
    );
    const addResults = await Promise.all(concurrent);
    assert.equal(addResults.every((r) => r.ok && r.duplicated === false), true);

    const storedAfterConcurrent = chromeEnv.store.get('words');
    assert.equal(storedAfterConcurrent.length, 10);
    for (let i = 0; i < 10; i++) {
      assert.ok(storedAfterConcurrent.some((w) => w.word === `word-${i}`));
    }

    // 划译助手 { text, translation, provider } import format
    const imp = await chromeEnv.sendRuntimeMessage({
      type: 'IMPORT_WORDS',
      items: [
        { text: 'serendipity', translation: '意外之喜', provider: 'bing' },
        { word: 'word-0', translation: '译-0' }, // duplicate
        { text: '', translation: '' }, // empty -> skipped
        null, // invalid -> skipped
      ],
    });
    assert.deepEqual(imp, { ok: true, added: 1, skipped: 3 });
    const importedItem = chromeEnv.store.get('words').find((w) => w.word === 'serendipity');
    assert.equal(importedItem?.translation, '意外之喜');
    assert.equal(importedItem?.provider, 'bing');

    // ADD_WORD at 5000 cap evicts oldest instead of returning duplicated: true
    const capped = Array.from({ length: 5000 }, (_, i) => ({
      id: `id-${4999 - i}`,
      word: `w-${4999 - i}`,
      translation: `t-${4999 - i}`,
      time: 4999 - i,
    }));
    await chromeEnv.chromeMock.storage.local.set({ words: capped });

    const atCap = await chromeEnv.sendRuntimeMessage({
      type: 'ADD_WORD',
      item: { word: 'brand-new', translation: '全新的' },
    });
    assert.deepEqual(atCap, { ok: true, duplicated: false });

    const finalWords = chromeEnv.store.get('words');
    assert.equal(finalWords.length, 5000);
    assert.equal(finalWords[0].word, 'brand-new');
    assert.equal(finalWords.some((w) => w.word === 'w-0'), false, 'oldest word should be evicted');
  });

  it('OCR message calls llmOCR and returns { ok: true, text }', async () => {
    await chromeEnv.chromeMock.storage.local.set({
      settings: {
        llm: {
          baseURL: 'https://llm.test/v1',
          apiKey: 'sk-ocr',
          model: 'gpt-4o',
          api: 'chat-completions',
          temperature: 0,
        },
      },
    });

    let capturedBody = null;
    globalThis.fetch = async (_url, init) => {
      capturedBody = JSON.parse(init.body);
      return jsonResponse({ choices: [{ message: { content: '截图中的文本' } }] });
    };

    const res = await chromeEnv.sendRuntimeMessage({
      type: 'OCR',
      dataUrl: 'data:image/png;base64,AAAA',
    });
    assert.deepEqual(res, { ok: true, text: '截图中的文本' });
    assert.equal(capturedBody.messages[1].content[0].type, 'image_url');
    assert.equal(capturedBody.messages[1].content[0].image_url.url, 'data:image/png;base64,AAAA');

    const missing = await chromeEnv.sendRuntimeMessage({ type: 'OCR', dataUrl: '' });
    assert.deepEqual(missing, { ok: false, error: '缺少截图数据' });
  });

  it('supports concurrent multi-provider TRANSLATE_BATCH (explicit provider) and TRANSLATE_MULTI with custom LLMs', async () => {
    await chromeEnv.chromeMock.storage.local.set({
      settings: {
        provider: 'google',
        llm: {
          baseURL: 'https://llm1.test/v1',
          apiKey: 'sk-1',
          model: 'gpt-4o-mini',
          api: 'chat-completions',
          temperature: 0.2,
        },
        deepl: { apiKey: 'dl:fx', baseURL: '' },
        customLLMs: [
          {
            id: 'llm:deepseek',
            name: 'DeepSeek',
            baseURL: 'https://deepseek.test/v1',
            apiKey: 'sk-ds',
            model: 'deepseek-chat',
            api: 'chat-completions',
            temperature: 0.2,
          },
          {
            id: 'llm:gemini',
            name: 'Gemini',
            baseURL: 'https://gemini.test/v1',
            apiKey: 'sk-gm',
            model: 'gemini-2.5-flash',
            api: 'chat-completions',
            temperature: 0.2,
          },
        ],
      },
    });

    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('translate.googleapis.com')) {
        return jsonResponse([[['Google结果', 'hi']]]);
      }
      if (u.includes('api-free.deepl.com')) {
        return jsonResponse({ translations: [{ text: 'DeepL结果' }] });
      }
      if (u.includes('llm1.test')) {
        return jsonResponse({ choices: [{ message: { content: 'LLM1结果' } }] });
      }
      if (u.includes('deepseek.test')) {
        return jsonResponse({ choices: [{ message: { content: 'DeepSeek结果' } }] });
      }
      if (u.includes('gemini.test')) {
        return jsonResponse({ choices: [{ message: { content: 'Gemini结果' } }] });
      }
      return new Response('unexpected: ' + u + ' ' + String(init.body || ''), { status: 500 });
    };

    // 1) Concurrent independent TRANSLATE_BATCH calls (progressive floating-card path)
    const ids = ['google', 'deepl', 'llm', 'llm:deepseek', 'llm:gemini'];
    const individual = await Promise.all(
      ids.map((id) =>
        chromeEnv.sendRuntimeMessage({
          type: 'TRANSLATE_BATCH',
          texts: ['hi'],
          provider: id,
          noFallback: true,
        })
      )
    );
    assert.deepEqual(
      individual.map((r) => r.results?.[0]),
      ['Google结果', 'DeepL结果', 'LLM1结果', 'DeepSeek结果', 'Gemini结果']
    );

    // 2) TRANSLATE_MULTI shares the same cache with explicit TRANSLATE_BATCH
    const multi = await chromeEnv.sendRuntimeMessage({
      type: 'TRANSLATE_MULTI',
      texts: ['hi'],
      providers: ids,
    });
    assert.equal(multi.ok, true);
    assert.equal(multi.providers.length, 5);
    assert.equal(multi.providers.every((p) => p.cached === true), true);
    assert.deepEqual(
      multi.providers.map((p) => p.results?.[0]),
      ['Google结果', 'DeepL结果', 'LLM1结果', 'DeepSeek结果', 'Gemini结果']
    );
  });

  it('TTS_SPEAK prevents stale interrupted race and forwards id/error in TTS_ENDED', async () => {
    const r1 = await chromeEnv.sendRuntimeMessage(
      { type: 'TTS_SPEAK', text: 'first', lang: 'en-US', id: 'card:google' },
      { tab: { id: 42 } }
    );
    assert.equal(r1.ok, true);
    const r2 = await chromeEnv.sendRuntimeMessage(
      { type: 'TTS_SPEAK', text: 'second', lang: 'zh-CN', id: 'card:bing' },
      { tab: { id: 42 } }
    );
    assert.equal(r2.ok, true);
    assert.equal(chromeEnv.ttsEvents.length, 2);

    // Firing stale interrupted event from utterance 1 must NOT send TTS_ENDED
    chromeEnv.ttsEvents[0].opts.onEvent({ type: 'interrupted' });
    assert.equal(chromeEnv.tabMessages.length, 0);

    // Firing error event from utterance 2 forwards id + error to tab 42
    chromeEnv.ttsEvents[1].opts.onEvent({ type: 'error', errorMessage: 'no_voice' });
    assert.equal(chromeEnv.tabMessages.length, 1);
    assert.deepEqual(chromeEnv.tabMessages[0], {
      tabId: 42,
      payload: { type: 'TTS_ENDED', id: 'card:bing', error: 'no_voice' },
    });

    // Popup TTS (no sender.tab) broadcasts via runtime.sendMessage
    await chromeEnv.sendRuntimeMessage({ type: 'TTS_SPEAK', text: 'word', lang: 'en-US', id: 'word:1' });
    chromeEnv.ttsEvents[2].opts.onEvent({ type: 'end' });
    assert.deepEqual(chromeEnv.runtimeBroadcasts[0], { type: 'TTS_ENDED', id: 'word:1' });
  });

  it('background localizes fallback suffix and error messages when uiLang is en', async () => {
    await chromeEnv.chromeMock.storage.local.set({
      settings: {
        provider: 'google',
        to: 'zh-CN',
        autoFallback: true,
        fallbackProvider: 'mymemory',
        uiLang: 'en',
      },
    });
    globalThis.fetch = async (url) => {
      if (String(url).includes('translate.googleapis.com')) {
        return new Response('boom', { status: 503 });
      }
      return jsonResponse({ responseStatus: 200, responseData: { translatedText: '你好' } });
    };
    const r = await chromeEnv.sendRuntimeMessage({ type: 'TRANSLATE_BATCH', texts: ['hello'] });
    assert.equal(r.ok, true);
    assert.equal(r.provider.fallback, true);
    assert.equal(r.provider.name.includes('(Auto fallback)'), true);
    assert.equal(/[\u4e00-\u9fff]/.test(r.provider.name), false, `CJK leak: ${r.provider.name}`);

    const unk = await chromeEnv.sendRuntimeMessage({ type: 'NO_SUCH_TYPE' });
    assert.equal(unk.ok, false);
    assert.equal(unk.error.includes('Unknown message'), true);
    assert.equal(/[\u4e00-\u9fff]/.test(unk.error), false, `CJK leak: ${unk.error}`);
  });

  it('ASK_AI calls llmAsk with {text} template, context, auto customLLM fallback, and persists custom aiPrompts', async () => {
    await chromeEnv.chromeMock.storage.local.set({
      settings: {
        provider: 'google',
        llm: { baseURL: 'https://api.openai.com/v1', apiKey: '', model: 'gpt-4o-mini', api: 'chat-completions', temperature: 0.2 },
        customLLMs: [
          {
            id: 'llm:deepseek',
            name: 'DeepSeek',
            baseURL: 'https://api.deepseek.com/v1',
            apiKey: 'sk-ds-ask',
            model: 'deepseek-chat',
            api: 'chat-completions',
            temperature: 0.2,
          },
        ],
        aiPrompts: [],
      },
    });

    // Empty aiPrompts array explicitly saved by user must be preserved (not reset to defaults)
    const emptyCheck = await chromeEnv.sendRuntimeMessage({ type: 'GET_SETTINGS' });
    assert.deepEqual(emptyCheck.settings.aiPrompts, []);

    const calls = [];
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), body: JSON.parse(init.body) });
      return jsonResponse({ choices: [{ message: { content: '这是一个清晰简洁的解释。' } }] });
    };

    // 1) Auto-fallback to configured custom LLM when default settings.llm has no apiKey
    const r1 = await chromeEnv.sendRuntimeMessage({
      type: 'ASK_AI',
      text: 'ephemeral',
      prompt: '给我讲解讲解这个词汇',
      context: 'The beauty of cherry blossoms is ephemeral.',
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.answer, '这是一个清晰简洁的解释。');
    assert.equal(r1.provider.id, 'llm:deepseek');
    assert.equal(calls[0].url, 'https://api.deepseek.com/v1/chat/completions');
    assert.equal(calls[0].body.messages[1].content.includes('给我讲解讲解这个词汇'), true);
    assert.equal(calls[0].body.messages[1].content.includes('ephemeral'), true);
    assert.equal(calls[0].body.messages[1].content.includes('cherry blossoms'), true);

    // 2) {text} placeholder substitution
    const r2 = await chromeEnv.sendRuntimeMessage({
      type: 'ASK_AI',
      text: 'QUIC',
      prompt: '请用三句话介绍 {text} 的原理',
    });
    assert.equal(r2.ok, true);
    assert.equal(calls[1].body.messages[1].content, '请用三句话介绍 QUIC 的原理');

    // 3) Missing text / missing prompt validation
    const badText = await chromeEnv.sendRuntimeMessage({ type: 'ASK_AI', text: '  ', prompt: '解释' });
    assert.equal(badText.ok, false);
    const badPrompt = await chromeEnv.sendRuntimeMessage({ type: 'ASK_AI', text: 'hello', prompt: '' });
    assert.equal(badPrompt.ok, false);

    // 4) autoCloseOnLeave & autoCloseDelayMs clamping (100..10000ms)
    await chromeEnv.chromeMock.storage.local.set({
      settings: { autoCloseOnLeave: true, autoCloseDelayMs: 50 },
    });
    const low = await chromeEnv.sendRuntimeMessage({ type: 'GET_SETTINGS' });
    assert.equal(low.settings.autoCloseOnLeave, true);
    assert.equal(low.settings.autoCloseDelayMs, 100);

    await chromeEnv.chromeMock.storage.local.set({
      settings: { autoCloseOnLeave: true, autoCloseDelayMs: 25000 },
    });
    const high = await chromeEnv.sendRuntimeMessage({ type: 'GET_SETTINGS' });
    assert.equal(high.settings.autoCloseDelayMs, 10000);
  });

  it('STREAM_TRANSLATE and STREAM_ASK_AI stream chunks over Port, cache results, and abort on disconnect', async () => {
    await chromeEnv.chromeMock.storage.local.set({
      settings: {
        provider: 'llm',
        to: 'zh-CN',
        llm: {
          baseURL: 'https://stream.test/v1',
          apiKey: 'sk-stream',
          model: 'gpt-4o-mini',
          api: 'chat-completions',
          temperature: 0.2,
        },
      },
    });

    const enc = new TextEncoder();
    let fetchCount = 0;
    globalThis.fetch = async () => {
      fetchCount++;
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"流式"}}]}\n\n'));
            controller.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"译文"}}]}\n\n'));
            controller.enqueue(enc.encode('data: [DONE]\n\n'));
            controller.close();
          },
        }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
      );
    };

    // 1) STREAM_TRANSLATE emits chunks then done, and populates cache
    const p1 = chromeEnv.openStreamPort();
    p1.send({ type: 'STREAM_TRANSLATE', text: 'stream test', provider: 'llm', to: 'zh-CN' });
    const ev1 = await p1.waitDone();
    assert.deepEqual(
      ev1.filter((e) => e.type === 'chunk').map((e) => e.delta),
      ['流式', '译文']
    );
    const done1 = ev1.at(-1);
    assert.equal(done1.type, 'done');
    assert.equal(done1.text, '流式译文');
    assert.equal(done1.cached, false);
    assert.equal(fetchCount, 1);

    // 2) Second STREAM_TRANSLATE hits cache immediately without fetch
    const p2 = chromeEnv.openStreamPort();
    p2.send({ type: 'STREAM_TRANSLATE', text: 'stream test', provider: 'llm', to: 'zh-CN' });
    const ev2 = await p2.waitDone();
    assert.equal(ev2.length, 1);
    assert.equal(ev2[0].type, 'done');
    assert.equal(ev2[0].text, '流式译文');
    assert.equal(ev2[0].cached, true);
    assert.equal(fetchCount, 1);

    // 3) STREAM_ASK_AI streams answer chunks
    const p3 = chromeEnv.openStreamPort();
    p3.send({ type: 'STREAM_ASK_AI', text: 'TCP', prompt: '给我解释解释这个是什么' });
    const ev3 = await p3.waitDone();
    assert.deepEqual(
      ev3.filter((e) => e.type === 'chunk').map((e) => e.delta),
      ['流式', '译文']
    );
    assert.equal(ev3.at(-1).type, 'done');
    assert.equal(ev3.at(-1).text, '流式译文');

    // 4) Disconnecting port aborts the in-flight fetch signal
    let capturedSignal = null;
    globalThis.fetch = (_url, init) => {
      capturedSignal = init.signal;
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    };
    const p4 = chromeEnv.openStreamPort();
    p4.send({ type: 'STREAM_ASK_AI', text: 'UDP', prompt: '解释' });
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(capturedSignal && !capturedSignal.aborted);
    p4.disconnect();
    assert.equal(capturedSignal.aborted, true);

    // 5) STREAM_TRANSLATE / STREAM_ASK_AI error propagation cleans up without hanging timers
    const origSetTimeout = globalThis.setTimeout;
    const pendingTimers = [];
    globalThis.setTimeout = (fn, ms, ...args) => {
      const id = origSetTimeout(fn, ms, ...args);
      pendingTimers.push(id);
      return id;
    };
    try {
      globalThis.fetch = async () =>
        new Response(JSON.stringify({ error: { message: 'Invalid model deepseek-flash' } }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      const p5 = chromeEnv.openStreamPort();
      p5.send({ type: 'STREAM_TRANSLATE', text: 'AES-GCM', provider: 'llm', to: 'zh-CN', noFallback: true });
      const ev5 = await p5.waitDone();
      assert.equal(ev5.at(-1).type, 'error');
      assert.match(ev5.at(-1).error, /Invalid model deepseek-flash/);
      assert.match(ev5.at(-1).provider?.name || '', /gpt-4o-mini/);
      p5.disconnect();

      const p6 = chromeEnv.openStreamPort();
      p6.send({ type: 'STREAM_ASK_AI', text: 'AES-GCM', prompt: '解释' });
      const ev6 = await p6.waitDone();
      assert.equal(ev6.at(-1).type, 'error');
      assert.match(ev6.at(-1).error, /Invalid model deepseek-flash/);
      p6.disconnect();
    } finally {
      globalThis.setTimeout = origSetTimeout;
      for (const id of pendingTimers) clearTimeout(id);
    }
  });

  it('auto-switches Chinese source text to en when target language is zh-CN unless explicit to is given', async () => {
    await chromeEnv.chromeMock.storage.local.set({
      settings: {
        provider: 'google',
        to: 'zh-CN',
        autoFallback: false,
        llm: {
          baseURL: 'https://llm.test/v1',
          apiKey: 'sk-zhtoEn',
          model: 'gpt-4o-mini',
          api: 'chat-completions',
          temperature: 0.2,
        },
      },
    });

    const seen = [];
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('translate.googleapis.com')) {
        const tl = new URL(u).searchParams.get('tl');
        seen.push({ kind: 'google', tl });
        return jsonResponse([[['symmetric encryption', '对称加密']]]);
      }
      const body = JSON.parse(init.body);
      seen.push({ kind: 'llm', sys: body.messages?.[0]?.content || '' });
      return jsonResponse({ choices: [{ message: { content: 'symmetric encryption' } }] });
    };

    const batchRes = await chromeEnv.sendRuntimeMessage({
      type: 'TRANSLATE_BATCH',
      texts: ['对称加密'],
    });
    assert.equal(batchRes.ok, true);
    assert.equal(seen.at(-1).tl, 'en');

    const multiRes = await chromeEnv.sendRuntimeMessage({
      type: 'TRANSLATE_MULTI',
      texts: ['对称加密'],
      providers: ['google', 'llm'],
      noCache: true,
    });
    assert.equal(multiRes.ok, true);
    const multiGoogle = seen.filter((s) => s.kind === 'google').at(-1);
    const multiLlm = seen.filter((s) => s.kind === 'llm').at(-1);
    assert.equal(multiGoogle.tl, 'en');
    assert.match(multiLlm.sys, /英语/);

    const pStream = chromeEnv.openStreamPort();
    pStream.send({ type: 'STREAM_TRANSLATE', text: '对称加密', provider: 'llm', noCache: true });
    const streamEv = await pStream.waitDone();
    assert.equal(streamEv.at(-1).type, 'done');
    assert.match(seen.filter((s) => s.kind === 'llm').at(-1).sys, /英语/);
    pStream.disconnect();

    // Explicit target language overrides auto ZH->EN switching
    const explicitJa = await chromeEnv.sendRuntimeMessage({
      type: 'TRANSLATE_BATCH',
      texts: ['对称加密'],
      to: 'ja',
      noCache: true,
    });
    assert.equal(explicitJa.ok, true);
    assert.equal(seen.filter((s) => s.kind === 'google').at(-1).tl, 'ja');

    const explicitZhTw = await chromeEnv.sendRuntimeMessage({
      type: 'TRANSLATE_BATCH',
      texts: ['对称加密'],
      to: 'zh-TW',
      noCache: true,
    });
    assert.equal(explicitZhTw.ok, true);
    assert.equal(seen.filter((s) => s.kind === 'google').at(-1).tl, 'zh-TW');
  });

  it('isolates LLM cache entries by context/pageTitle while ignoring context for non-LLM providers', async () => {
    await chromeEnv.chromeMock.storage.local.set({
      settings: {
        provider: 'llm',
        to: 'zh-CN',
        autoFallback: false,
        llm: {
          baseURL: 'https://llm.test/v1',
          apiKey: 'sk-ctx-cache',
          model: 'gpt-4o-mini',
          api: 'chat-completions',
          temperature: 0.2,
        },
      },
    });
    await chromeEnv.sendRuntimeMessage({ type: 'CLEAR_CACHE' });

    const seen = [];
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('translate.googleapis.com')) {
        const q = new URL(u).searchParams.get('q');
        seen.push({ kind: 'google', q });
        return jsonResponse([[['苹果', q]]]);
      }
      const body = JSON.parse(init.body);
      const userText = body.messages?.[1]?.content || '';
      seen.push({ kind: 'llm', userText });
      const out = userText.includes('M4') ? '苹果公司' : '苹果水果';
      return jsonResponse({ choices: [{ message: { content: out } }] });
    };

    const r1 = await chromeEnv.sendRuntimeMessage({
      type: 'TRANSLATE_BATCH',
      texts: ['Apple'],
      context: 'Fresh Apple juice',
      pageTitle: 'Farm',
    });
    assert.deepEqual(r1.results, ['苹果水果']);
    assert.equal(r1.cached, 0);

    // Same context + pageTitle hits LLM cache
    const r2 = await chromeEnv.sendRuntimeMessage({
      type: 'TRANSLATE_BATCH',
      texts: ['Apple'],
      context: 'Fresh Apple juice',
      pageTitle: 'Farm',
    });
    assert.deepEqual(r2.results, ['苹果水果']);
    assert.equal(r2.cached, 1);
    assert.equal(seen.filter((s) => s.kind === 'llm').length, 1);

    // Different context misses cache and forwards new context
    const r3 = await chromeEnv.sendRuntimeMessage({
      type: 'TRANSLATE_BATCH',
      texts: ['Apple'],
      context: 'Apple silicon M4 Mac',
      pageTitle: 'Apple Store',
    });
    assert.deepEqual(r3.results, ['苹果公司']);
    assert.equal(r3.cached, 0);
    assert.equal(seen.filter((s) => s.kind === 'llm').length, 2);

    // Non-LLM provider ignores context/pageTitle and shares single cache entry
    await chromeEnv.sendRuntimeMessage({
      type: 'TRANSLATE_BATCH',
      texts: ['Apple'],
      provider: 'google',
      context: 'Context A',
      pageTitle: 'Page A',
    });
    const g2 = await chromeEnv.sendRuntimeMessage({
      type: 'TRANSLATE_BATCH',
      texts: ['Apple'],
      provider: 'google',
      context: 'Context B',
      pageTitle: 'Page B',
    });
    assert.equal(g2.cached, 1);
    assert.equal(seen.filter((s) => s.kind === 'google').length, 1);
    assert.equal(seen.filter((s) => s.kind === 'google')[0].q, 'Apple');
  });

  it('coalesces concurrent identical in-flight translate requests and lets noCache bypass', async () => {
    await chromeEnv.chromeMock.storage.local.set({
      settings: {
        provider: 'google',
        to: 'zh-CN',
        autoFallback: false,
      },
    });
    await chromeEnv.sendRuntimeMessage({ type: 'CLEAR_CACHE' });

    let releaseFirst;
    const firstGate = new Promise((r) => { releaseFirst = r; });
    let fetchCount = 0;
    globalThis.fetch = async (url) => {
      fetchCount++;
      const idx = fetchCount;
      if (idx === 1) await firstGate;
      const q = new URL(String(url)).searchParams.get('q');
      return jsonResponse([[['并发译文' + idx, q]]]);
    };

    const pA = chromeEnv.sendRuntimeMessage({ type: 'TRANSLATE_BATCH', texts: ['Concurrent'] });
    const pB = chromeEnv.sendRuntimeMessage({ type: 'TRANSLATE_BATCH', texts: ['Concurrent'] });
    await new Promise((r) => setTimeout(r, 10));
    // Explicit noCache=true skips in-flight coalescing
    const pBypass = chromeEnv.sendRuntimeMessage({
      type: 'TRANSLATE_BATCH',
      texts: ['Concurrent'],
      noCache: true,
    });
    await new Promise((r) => setTimeout(r, 10));
    releaseFirst();

    const [resA, resB, resBypass] = await Promise.all([pA, pB, pBypass]);
    assert.equal(fetchCount, 2);
    assert.deepEqual(resA.results, ['并发译文1']);
    assert.deepEqual(resB.results, ['并发译文1']);
    resA.results[0] = 'mutated';
    assert.deepEqual(resB.results, ['并发译文1']);
    assert.deepEqual(resBypass.results, ['并发译文2']);
  });

  it('forwards thinking stream event and disambiguation context over STREAM_TRANSLATE port', async () => {
    await chromeEnv.chromeMock.storage.local.set({
      settings: {
        provider: 'llm',
        to: 'zh-CN',
        autoFallback: false,
        llm: {
          baseURL: 'https://llm.test/v1',
          apiKey: 'sk-stream-think',
          model: 'deepseek-reasoner',
          api: 'chat-completions',
          temperature: 0.2,
        },
      },
    });

    let capturedBody = null;
    const enc = new TextEncoder();
    globalThis.fetch = async (_url, init) => {
      capturedBody = JSON.parse(init.body);
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              enc.encode('data: {"choices":[{"delta":{"reasoning_content":"思考中"}}]}\n\n')
            );
            controller.enqueue(
              enc.encode('data: {"choices":[{"delta":{"content":"分组密码"}}]}\n\n')
            );
            controller.enqueue(enc.encode('data: [DONE]\n\n'));
            controller.close();
          },
        }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
      );
    };

    const p = chromeEnv.openStreamPort();
    p.send({
      type: 'STREAM_TRANSLATE',
      text: 'block cipher',
      provider: 'llm',
      context: 'AES-GCM is a block cipher mode',
      pageTitle: 'Crypto Docs',
      noCache: true,
    });
    const evs = await p.waitDone();
    p.disconnect();

    assert.equal(evs.some((e) => e.type === 'thinking'), true);
    assert.equal(evs.some((e) => e.type === 'chunk' && e.delta === '分组密码'), true);
    assert.equal(evs.at(-1).type, 'done');
    assert.equal(evs.at(-1).text, '分组密码');
    assert.match(capturedBody.messages[1].content, /AES-GCM is a block cipher mode/);
    assert.match(capturedBody.messages[1].content, /Crypto Docs/);
  });
});

// ============================================================
// 4. Build & Manifest & Zip integrity
// ============================================================

describe('Build, Manifest & Zip integrity', () => {
  it('static/manifest.json and manifest.json have identical contents, version 0.9.0, and valid _locales', () => {
    const staticRaw = readFileSync(join(rootDir, 'static/manifest.json'), 'utf8');
    const rootRaw = readFileSync(join(rootDir, 'manifest.json'), 'utf8');
    assert.equal(staticRaw, rootRaw);

    const parsed = JSON.parse(staticRaw);
    assert.equal(parsed.version, '0.9.0');
    assert.equal(parsed.default_locale, 'zh_CN');

    const zhMsgs = JSON.parse(readFileSync(join(rootDir, 'static/_locales/zh_CN/messages.json'), 'utf8'));
    const enMsgs = JSON.parse(readFileSync(join(rootDir, 'static/_locales/en/messages.json'), 'utf8'));
    assert.deepEqual(Object.keys(zhMsgs).sort(), Object.keys(enMsgs).sort());
    for (const key of ['extName', 'extDesc', 'actionTitle', 'cmdOpenBox', 'cmdPageTranslate', 'cmdScreenshotOcr']) {
      assert.ok(zhMsgs[key]?.message && enMsgs[key]?.message, `missing locale key: ${key}`);
    }
  });

  it('dist/manifest.json matches and all referenced JS/HTML/_locales paths exist in dist/ and TransBox-0.9.0.zip', () => {
    const staticRaw = readFileSync(join(rootDir, 'static/manifest.json'), 'utf8');
    const distManifestPath = join(rootDir, 'dist/manifest.json');
    assert.equal(existsSync(distManifestPath), true, 'dist/manifest.json must exist');
    const distRaw = readFileSync(distManifestPath, 'utf8');
    assert.equal(distRaw, staticRaw);

    const manifest = JSON.parse(distRaw);
    const referenced = [
      '_locales/zh_CN/messages.json',
      '_locales/en/messages.json',
    ];
    if (manifest.background?.service_worker) {
      referenced.push(manifest.background.service_worker);
    }
    for (const cs of manifest.content_scripts ?? []) {
      for (const js of cs.js ?? []) {
        referenced.push(js);
      }
    }
    if (manifest.action?.default_popup) {
      referenced.push(manifest.action.default_popup);
    }

    assert.ok(referenced.length > 0, 'manifest should reference extension entry paths');

    const zipPath = join(rootDir, 'TransBox-0.9.0.zip');
    assert.equal(existsSync(zipPath), true, 'TransBox-0.9.0.zip must exist');
    const zipEntries = new Set(
      execFileSync('unzip', ['-Z1', zipPath], { encoding: 'utf8' })
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)
    );

    assert.equal(zipEntries.has('manifest.json'), true, 'manifest.json must be inside zip');

    for (const relPath of referenced) {
      const distFile = join(rootDir, 'dist', relPath);
      assert.equal(existsSync(distFile), true, `missing in dist/: ${relPath}`);
      assert.ok(statSync(distFile).size > 0, `empty file in dist/: ${relPath}`);
      assert.equal(zipEntries.has(relPath), true, `missing in TransBox-0.9.0.zip: ${relPath}`);
    }
  });
});
