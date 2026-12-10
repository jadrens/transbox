// ============================================================
// TransBox 译盒 - 自定义热键引擎（共享）
//
//   - 弹窗负责「录制」任意按键组合 → HotkeyConfig（见 src/types.ts）
//   - 内容脚本用 HotkeyTracker 判定「何时触发」
//   - 热键诊断页同时使用 matchHotkeyKeyDown 与 HotkeyTracker 做完整诊断
//
//   录制式：不预设 Ctrl/Alt/Shift + 单键，任意 e.code 都能录，
//   支持 Win/Cmd、空格、方向键、标点、小键盘、多键和弦（如 Ctrl+K+J），
//   也支持「仅修饰键」（例如短按 Alt）。
// ============================================================

import type { HotkeyConfig } from './types';
import {
  isHotkeyValid,
  hotkeyCodes,
  hotkeyMods,
  modsFromKeyDown,
  modsFromKeyUp,
  modsEqual,
  isModifierCode,
  isModifierOnlyHotkey,
} from './types';

const ALT_TAP_MAX_MS = 400;

/** 判断某个 keydown 是否与配置「开始匹配」（供诊断页高亮，无状态） */
export function matchHotkeyKeyDown(config: HotkeyConfig | null | undefined, e: KeyboardEvent): boolean {
  if (!isHotkeyValid(config)) return false;
  const cfg = config as HotkeyConfig;
  if (!modsEqual(modsFromKeyDown(e), hotkeyMods(cfg))) return false;
  const codes = hotkeyCodes(cfg);
  if (codes.length === 0) {
    // 仅修饰键模式：必须是修饰键自身的 keydown
    return isModifierCode(e.code);
  }
  // 主键模式：按下的必须是该组合里的某个键（诊断页不追踪和弦，命中其一即高亮）
  return codes.includes(e.code);
}

export interface TrackerOptions {
  /** 匹配成功、松开时回调 */
  onTrigger: () => void;
  /** 返回 true 时跳过本次 keydown 的匹配（如：无修饰键且焦点在输入框） */
  shouldSkip?: (e: KeyboardEvent) => boolean;
}

/**
 * 有状态的「武装 → 松开触发」追踪器。
 *
 * 语义：
 *  - keydown 时若「修饰键状态 == 配置」且「所有非修饰键 code 都已按下」→ 武装；
 *  - 之后任意和弦成员（或修饰键）松开 → 触发一次；
 *  - 已武装期间若按下组合之外的非修饰键 → 取消武装（防止仅修饰键或超集组合键误触）；
 *  - 窗口失焦 / reset() 清空武装状态，避免卡死。
 */
export class HotkeyTracker {
  private config: HotkeyConfig | null = null;
  private armed = false;
  private altTap: { code: string; time: number } | null = null;
  /** 当前按住的非修饰键 e.code */
  private held = new Set<string>();

  constructor(private opts: TrackerOptions) {}

  setConfig(hk: HotkeyConfig | null | undefined): void {
    this.config = isHotkeyValid(hk) ? { ...(hk as HotkeyConfig) } : null;
    this.reset();
  }

  getConfig(): HotkeyConfig | null {
    return this.config;
  }

  reset(): void {
    this.armed = false;
    this.altTap = null;
    this.held.clear();
  }

  cancelAltTap(): void {
    this.altTap = null;
  }

  private get isAltTapConfig(): boolean {
    const cfg = this.config;
    return !!cfg?.alt && !cfg.ctrl && !cfg.shift && !cfg.meta && isModifierOnlyHotkey(cfg);
  }

  /** 返回 true = 该事件被消费（应 preventDefault + stopPropagation） */
  handleKeyDown(e: KeyboardEvent): boolean {
    if (this.isAltTapConfig) {
      if (!isModifierCode(e.code)) this.held.add(e.code);
      if (this.altTap || e.repeat || this.held.size || e.getModifierState?.('AltGraph') ||
        !matchHotkeyKeyDown(this.config, e) || this.opts.shouldSkip?.(e)) {
        this.cancelAltTap();
        return false;
      }
      this.altTap = { code: e.code, time: e.timeStamp };
      return true;
    }

    // 已武装且持续按住时，重复 keydown 仍需消费以便内容脚本 preventDefault() 拦截连击输入
    if (e.repeat) return this.armed;
    const cfg = this.config;
    if (!cfg) return false;

    if (!isModifierCode(e.code)) this.held.add(e.code);

    if (this.armed) {
      // 仅修饰键模式（期间按了非修饰键）或主键/和弦模式（期间按了组合之外的非修饰键）→ 取消武装，防止误触超集组合
      if (!isModifierCode(e.code) && (isModifierOnlyHotkey(cfg) || !hotkeyCodes(cfg).includes(e.code))) {
        this.reset();
        return false;
      }
      return false;
    }

    if (this.opts.shouldSkip?.(e)) return false;
    if (!modsEqual(modsFromKeyDown(e), hotkeyMods(cfg))) return false;

    const codes = hotkeyCodes(cfg);
    if (codes.length === 0) {
      // 仅修饰键：修饰键自身 keydown（modsFromKeyDown 已用 e.code 补齐自身标志）
      if (!isModifierCode(e.code)) return false;
      this.armed = true;
      return true;
    }

    // 主键 / 和弦：所有要求的键都按住时才武装
    if (!codes.every((c) => this.held.has(c))) return false;
    this.armed = true;
    return true;
  }

  /** 返回 true = 本次 keyup 触发了热键 */
  handleKeyUp(e: KeyboardEvent): boolean {
    if (!isModifierCode(e.code)) this.held.delete(e.code);
    const isMeta = e.code === 'MetaLeft' || e.code === 'MetaRight';
    if (this.isAltTapConfig) {
      if (isMeta) this.held.clear();
      const tap = this.altTap;
      this.cancelAltTap();
      if (!tap || tap.code !== e.code || e.repeat || e.altKey || e.ctrlKey || e.shiftKey ||
        e.metaKey || e.getModifierState?.('AltGraph') || e.timeStamp - tap.time > ALT_TAP_MAX_MS) {
        return false;
      }
      this.opts.onTrigger();
      return true;
    }
    if (!this.armed || !this.config) {
      // macOS 按住 Meta(Cmd) 期间常吞掉普通键的 keyup，松开 Meta 时清空残留避免鬼键
      if (isMeta) this.held.clear();
      return false;
    }

    const cfg = this.config;
    const expected = hotkeyMods(cfg);
    const codes = hotkeyCodes(cfg);
    // 修饰键状态不再匹配，或某个要求的非修饰键已松开 → 触发
    const modsChanged = !modsEqual(modsFromKeyUp(e), expected);
    const codeReleased = codes.some((c) => !this.held.has(c));
    // 在判定 codeReleased 之后再清 held（防止 macOS 下 Cmd+键 松开时非修饰键 keyup 被吞导致鬼键残留）
    if (isMeta) this.held.clear();
    if (modsChanged || codeReleased) {
      this.reset();
      this.opts.onTrigger();
      return true;
    }
    return false;
  }

  get isArmed(): boolean {
    return this.armed || this.altTap !== null;
  }
}

/**
 * 「按住热键修饰键时强制可选中」用的状态判定。
 * 与热键本身解耦：只要配置的修饰键都处于按下状态就开启。
 */
export function forceSelectActive(hk: HotkeyConfig | null | undefined, e: KeyboardEvent): boolean {
  if (!isHotkeyValid(hk)) return false;
  const expected = hotkeyMods(hk as HotkeyConfig);
  if (!expected.ctrl && !expected.alt && !expected.shift && !expected.meta) return false;
  const cur = e.type === 'keyup' ? modsFromKeyUp(e) : modsFromKeyDown(e);
  return (
    (!expected.ctrl || cur.ctrl) &&
    (!expected.alt || cur.alt) &&
    (!expected.shift || cur.shift) &&
    (!expected.meta || cur.meta)
  );
}

/**
 * 当任意已配置热键使用 Alt 修饰键时，在 Alt 自身 keydown / keyup 上调用 preventDefault()，
 * 阻止 Chrome（Linux / Windows）把焦点切到浏览器工具栏菜单导致页面选区失焦。
 * 仅在未同时按住 Ctrl / Shift / Meta 时生效，避免干扰系统输入法切换（如 Shift+Alt）或 Ctrl+Alt 组合。
 */
export function shouldPreventAltDefault(
  configs: ReadonlyArray<HotkeyConfig | null | undefined>,
  e: KeyboardEvent
): boolean {
  const isAlt = e.code === 'AltLeft' || e.code === 'AltRight' || e.key === 'Alt';
  if (!isAlt) return false;
  if (e.ctrlKey || e.shiftKey || e.metaKey) return false;
  return configs.some((cfg) => isHotkeyValid(cfg) && !!cfg!.alt);
}
