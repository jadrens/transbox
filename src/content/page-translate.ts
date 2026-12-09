// ============================================================
// TransBox 译盒 - 整页翻译引擎
// 职责：收集页面可见文本节点 → 批量送翻译接口 → 就地替换（或双语对照）；
//       再次触发还原原文，进行中再次触发则取消。
//
// 与 content.ts 处于同一隔离世界，通过 window.__transboxPage 通信。
// 契约见 src/global.d.ts（active / running / toggle / cancel / setBilingual / destroy）。
// ============================================================

import { setUILang, t } from '../i18n';
import { resolveTargetLang } from '../types';
import type { Settings, UILang } from '../types';

(() => {
  if (window.__transboxPage) return;
  // 整页翻译只在顶层框架执行（避免 iframe 各自翻译造成进度提示与请求重复）
  if (window !== window.top) return;

  chrome.storage.onChanged?.addListener((changes, area) => {
    if (area === 'local' && changes.settings?.newValue) {
      setUILang((changes.settings.newValue as Partial<Settings>).uiLang);
    }
  });

  const SEG_ATTR = 'data-tb-seg';
  // 不翻译的元素（精确匹配可编辑属性，不误伤 contenteditable="false"）
  const SKIP_SELECTOR =
    'script, style, noscript, iframe, svg, canvas, code, pre, kbd, samp, ' +
    'textarea, input, select, template, option, [contenteditable=""], ' +
    '[contenteditable="true"], [contenteditable="plaintext-only"], ' +
    '[aria-hidden="true"], [hidden], [data-tb-seg], ' +
    '[translate="no"], .notranslate, math, ' +
    '#__transbox_host__, #__transbox_progress__, #__transbox_crop_host__';

  /** 单条文本切分目标（远小于 4000 的批量上限，留足余量） */
  const SPLIT_AT = 800;
  /** 并发批次数 */
  const CONCURRENCY = 3;
  /** 单批上限（与 background.MAX_BATCH_* 保持一致） */
  const MAX_ITEMS = 50;
  const MAX_CHARS = 4000;

  interface SegData {
    original: string;
    leading: string;
    trailing: string;
    translated: string;
  }

  interface PageState {
    active: boolean;
    running: boolean;
    runId: number;
    bilingual: boolean;
    host: HTMLDivElement | null;
    tip: HTMLElement | null;
    btn: HTMLButtonElement | null;
    progressRunning: boolean;
    hideTimer: number | undefined;
  }

  const state: PageState = {
    active: false,
    running: false,
    runId: 0,
    bilingual: false,
    host: null,
    tip: null,
    btn: null,
    progressRunning: false,
    hideTimer: undefined,
  };

  /**
   * 每段译文与原文的真正数据源。用 WeakMap 而非 dataset：
   *  - 长文本塞进 data-* 开销大且可能被页面脚本读取；
   *  - seg 被还原替换后引用自动释放，无内存泄漏。
   */
  const segData = new WeakMap<Element, SegData>();

  const page = {
    get active(): boolean {
      return state.active;
    },
    get running(): boolean {
      return state.running;
    },

    /** 整页翻译 / 还原；进行中再次调用 = 取消 */
    async toggle(): Promise<void> {
      if (state.running) {
        cancel();
        return;
      }
      if (state.active) {
        restore();
        state.active = false;
        return;
      }
      const myRun = ++state.runId;
      state.active = true;
      try {
        await translatePage(myRun);
      } catch (e) {
        if (state.runId === myRun) {
          // 若仍在运行态说明是未预期的异常中断，需要清理进行中提示；
          // 若已在 translatePage() 内部转入失败态并展示错误提示，则保留提示给用户查看。
          const wasRunning = state.running;
          state.running = false;
          state.active = false;
          restore(!wasRunning);
        }
        throw e;
      }
    },

    /** 取消进行中的翻译并还原 */
    cancel(): void {
      if (!state.running && !state.active) {
        removeProgress();
        return;
      }
      state.runId++;
      state.running = false;
      restore();
      state.active = false;
      showProgress(t('pageCancelled'), { autoHideMs: 1500, running: false });
    },

    /** 运行时切换双语对照模式（不重新请求翻译） */
    setBilingual(v: boolean): void {
      const next = !!v;
      if (next === state.bilingual) return;
      state.bilingual = next;
      if (state.active) {
        document.querySelectorAll<HTMLElement>(`[${SEG_ATTR}]`).forEach((seg) => {
          const d = segData.get(seg);
          if (d) renderSeg(seg, d, next);
        });
      }
    },

    /** 扩展刷新/卸载时的自清理 */
    destroy(): void {
      state.runId++;
      restore();
      removeProgress();
      state.active = false;
      state.running = false;
    },
  };

  window.__transboxPage = page;

  // ============================================================
  // 文本收集
  // ============================================================

  function isVisible(parent: HTMLElement, cache: Map<Element, boolean>): boolean {
    const cached = cache.get(parent);
    if (cached !== undefined) return cached;
    let ok = true;
    try {
      // Chrome 105+：一次调用覆盖 display/visibility/opacity/content-visibility
      const cv = (parent as HTMLElement & { checkVisibility?: (o: object) => boolean }).checkVisibility;
      if (typeof cv === 'function') {
        ok = cv.call(parent, { checkOpacity: true, checkVisibilityCSS: true });
      } else {
        const style = getComputedStyle(parent);
        ok =
          style.visibility !== 'hidden' &&
          style.display !== 'none' &&
          parseFloat(style.opacity || '1') !== 0;
      }
    } catch {
      ok = true; // 判断失败时宁可翻译，不要静默丢内容
    }
    cache.set(parent, ok);
    return ok;
  }

  /** 纯空白 / 纯标点（对翻译没意义，还浪费请求） */
  function isNoise(text: string): boolean {
    return !/[\p{L}\p{N}]/u.test(text);
  }

  function collectTextNodes(): Text[] {
    if (!document.body) return [];
    const nodes: Text[] = [];
    const visCache = new Map<Element, boolean>();
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode(node: Node): number {
        const text = node.nodeValue;
        if (!text || !text.trim() || isNoise(text)) return NodeFilter.FILTER_REJECT;
        const parent = node.parentElement;
        if (!parent || parent.closest(SKIP_SELECTOR)) return NodeFilter.FILTER_REJECT;
        if (!isVisible(parent, visCache)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    let node: Node | null;
    while ((node = walker.nextNode())) nodes.push(node as Text);
    return nodes;
  }

  /**
   * 在 [Math.floor(limit / 2), limit] 区间内从后往前找最佳切分偏移量：
   *  1. 句末标点（[.!?。！？]，若后续空白也在 limit 内则一并带上，否则切在标点后）；
   *  2. 子句标点（[,，;；:：、]，切在标点后）；
   *  3. 空白字符（\s，切在 i + 1）；
   *  4. 兜底返回 limit。
   * 最终校验不把 UTF-16 代理对（emoji / 生僻汉字）从中间劈开。
   */
  function findSplitOffset(s: string, limit: number): number {
    if (s.length <= limit) return s.length;
    const min = Math.floor(limit / 2);
    const start = limit - 1;
    let cut = -1;

    for (let i = start; i >= min; i--) {
      if (/[.!?。！？]/.test(s[i])) {
        let end = i + 1;
        while (end < s.length && end <= limit && /\s/.test(s[end])) end++;
        cut = end <= limit ? end : i + 1;
        break;
      }
    }

    if (cut < 0) {
      for (let i = start; i >= min; i--) {
        if (/[,，;；:：、]/.test(s[i])) {
          cut = i + 1;
          break;
        }
      }
    }

    if (cut < 0) {
      for (let i = start; i >= min; i--) {
        if (/\s/.test(s[i])) {
          cut = i + 1;
          break;
        }
      }
    }

    if (cut < 0) cut = limit;

    if (cut > 0 && cut < s.length) {
      const code = s.charCodeAt(cut - 1);
      if (code >= 0xd800 && code <= 0xdbff) {
        if (cut > 1) cut--;
        else cut++;
      }
    }

    return cut;
  }

  /**
   * 把过长的 Text 节点切成 ≤SPLIT_AT 的片段（尽量在句末/子句标点或空白处切），
   * 保证后续每批都远小于 background 的 4000 字符上限，不会被整批拒绝。
   */
  function splitLongNodes(nodes: Text[]): Text[] {
    const out: Text[] = [];
    for (const node of nodes) {
      // 只记录「本节点通过 splitText 新产生的片段」，避免误收相邻的无关文本节点
      // （否则会造成同一节点被重复翻译 / 重复 wrap）。
      const parts: Text[] = [node];
      let cur: Text = node;
      while (cur.nodeValue && cur.nodeValue.length > SPLIT_AT) {
        const s = cur.nodeValue;
        const cut = findSplitOffset(s, SPLIT_AT);
        if (cut <= 0 || cut >= s.length) break;
        cur = cur.splitText(cut);
        parts.push(cur);
      }
      for (const p of parts) {
        if (p.nodeValue && p.nodeValue.trim() && !isNoise(p.nodeValue)) out.push(p);
      }
    }
    return out;
  }

  /** 把文本节点切分为请求批次（遵守接口契约的批量上限） */
  function makeBatches(nodes: Text[], maxItems: number, maxChars: number): Text[][] {
    const batches: Text[][] = [];
    let cur: Text[] = [];
    let chars = 0;
    for (const node of nodes) {
      const text = (node.nodeValue ?? '').trim();
      if (!text) continue;
      if (cur.length >= maxItems || (cur.length > 0 && chars + text.length > maxChars)) {
        batches.push(cur);
        cur = [];
        chars = 0;
      }
      cur.push(node);
      chars += text.length;
    }
    if (cur.length) batches.push(cur);
    return batches;
  }

  // ============================================================
  // 替换 / 还原 / 双语渲染
  // ============================================================

  /** 用 <span data-tb-seg> 包住一个 Text 节点，并按需渲染单语或双语 */
  function wrapNode(node: Text, d: SegData): HTMLElement {
    const seg = document.createElement('span');
    seg.setAttribute(SEG_ATTR, '');
    node.parentNode!.replaceChild(seg, node);
    segData.set(seg, d);
    renderSeg(seg, d, state.bilingual);
    return seg;
  }

  /** 根据模式重建 seg 的子节点；样式全部内联，不依赖页面样式表 */
  function renderSeg(seg: HTMLElement, d: SegData, bilingual: boolean): void {
    // 清空（此时 seg 内的节点都是我们自己的）
    while (seg.firstChild) seg.removeChild(seg.firstChild);

    if (bilingual) {
      seg.appendChild(document.createTextNode(d.original));
      const trans = document.createElement('span');
      trans.setAttribute('data-tb-trans', '');
      // 内联样式：跨 Shadow DOM 边界也生效，且不被页面 CSS 覆盖；
      // 若原文末尾带空白（常用于分隔紧随其后的 <a>/<b>/<code> 等行内标签），补一点右外边距避免译文粘连
      trans.style.cssText =
        'opacity:.78;margin-left:.45em;' +
        (d.trailing ? 'margin-right:.35em;' : '') +
        'border-left:2px solid #2f6fed;padding-left:.45em;font-style:normal;color:inherit;';
      trans.appendChild(document.createTextNode(d.translated));
      seg.appendChild(trans);
    } else {
      seg.appendChild(document.createTextNode(d.leading + d.translated + d.trailing));
    }
  }

  interface BatchResponse {
    ok: boolean;
    results?: string[];
    error?: string;
  }

  interface SettingsMsgResponse {
    ok?: boolean;
    settings?: { to?: string; bilingual?: boolean; uiLang?: UILang };
  }

  /** 安全发送扩展消息：捕获异常并读取 lastError，避免后台休眠/断开产生未捕获拒绝 */
  function sendMsg<T>(msg: Record<string, unknown>): Promise<T | undefined> {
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

  function batchFailed(): BatchResponse {
    return { ok: false, error: t('errSendFailed') };
  }

  async function requestTranslation(texts: string[], to: string): Promise<BatchResponse> {
    const res = await sendMsg<BatchResponse>({ type: 'TRANSLATE_BATCH', texts, to });
    return res ?? batchFailed();
  }

  // ============================================================
  // 翻译主流程
  // ============================================================

  async function translatePage(myRun: number): Promise<void> {
    const cancelled = (): boolean => state.runId !== myRun;
    const r = await sendMsg<SettingsMsgResponse>({ type: 'GET_SETTINGS' });
    if (cancelled()) return;
    const configuredTo: string = r?.settings?.to || 'zh-CN';
    setUILang(r?.settings?.uiLang);
    if (typeof r?.settings?.bilingual === 'boolean') state.bilingual = r.settings.bilingual;

    const rawNodes = collectTextNodes();
    const nodes = splitLongNodes(rawNodes);
    if (!nodes.length) {
      showProgress(t('pageNoText'), { autoHideMs: 2000, running: false });
      // 没有内容可翻译：不算进入「已翻译」状态
      state.active = false;
      return;
    }
    const sample = nodes
      .slice(0, 40)
      .map((n) => (n.nodeValue ?? '').trim())
      .join(' ');
    const to = resolveTargetLang(sample, configuredTo);
    const batches = makeBatches(nodes, MAX_ITEMS, MAX_CHARS);
    const total = batches.length;
    const totalSegs = batches.reduce((n, b) => n + b.length, 0);
    const started = performance.now();

    state.running = true;
    showProgress(t('pageProgress', { done: 0, total }), { running: true });

    let done = 0;
    let okSegs = 0;
    let lastError = '';
    const failed: number[] = [];
    let next = 0;

    /** 处理一批：批内去重后请求翻译，失败重试一次；成功则就地替换 */
    async function runBatch(index: number): Promise<void> {
      if (cancelled()) return;
      const batch = batches[index];
      const items = batch
        .map((node) => {
          const raw = node.nodeValue ?? '';
          const leading = raw.match(/^\s*/)?.[0] ?? '';
          const trailing = raw.match(/\s*$/)?.[0] ?? '';
          const trimmed = raw.trim();
          return { node, raw, leading, trailing, trimmed };
        })
        .filter((item) => item.node.parentNode && item.trimmed.length > 0);
      if (items.length === 0) return;

      const uniqueTexts = [...new Set(items.map((item) => item.trimmed))];
      let resp = await requestTranslation(uniqueTexts, to).catch(batchFailed);
      if ((!resp?.ok || !resp.results || resp.results.length !== uniqueTexts.length) && !cancelled()) {
        if (!resp?.ok && resp?.error) lastError = resp.error;
        // 偶发抖动 / 条数不符：整批重试一次
        resp = await requestTranslation(uniqueTexts, to).catch(batchFailed);
      }
      if (cancelled()) return;
      if (!resp?.ok || !resp.results || resp.results.length !== uniqueTexts.length) {
        if (!resp?.ok && resp?.error) lastError = resp.error;
        failed.push(index + 1);
        return; // 跳过该批：节点保持原文，不 wrap
      }

      const translatedMap = new Map<string, string>();
      uniqueTexts.forEach((text, i) => {
        translatedMap.set(text, resp!.results![i] ?? text);
      });

      for (const item of items) {
        // 片段可能在等待期间被页面脚本移除，逐个校验
        if (!item.node.parentNode) continue;
        const translated = translatedMap.get(item.trimmed) ?? item.trimmed;
        wrapNode(item.node, {
          original: item.raw,
          leading: item.leading,
          trailing: item.trailing,
          translated,
        });
        okSegs++;
      }
    }

    async function worker(): Promise<void> {
      while (!cancelled()) {
        const i = next++;
        if (i >= total) return;
        await runBatch(i);
        if (cancelled()) return;
        done++;
        showProgress(t('pageProgress', { done, total }), { running: true });
      }
    }

    await Promise.all(
      Array.from({ length: Math.min(CONCURRENCY, total) }, () => worker())
    );

    if (cancelled()) {
      // 已被取消或已被新一轮整页翻译接管，绝不覆盖新状态
      return;
    }
    state.running = false;

    if (okSegs === 0) {
      // 全部失败：先还原干净并展示具体错误提示，再抛错让 toggle() 的 catch 复位 active
      const errDetail = lastError || t('pageCheckSettings');
      restore();
      showProgress(t('pageFailed', { err: errDetail }), { autoHideMs: 5000, running: false });
      throw new Error(t('pageFailed', { err: errDetail }));
    }

    const secs = ((performance.now() - started) / 1000).toFixed(1);
    if (failed.length) {
      showProgress(
        t('pageDonePartial', { ok: okSegs, total: totalSegs, secs, failed: failed.length }),
        { autoHideMs: 4000, running: false }
      );
    } else {
      showProgress(t('pageDoneAll', { ok: okSegs, total: totalSegs, secs }), {
        autoHideMs: 2500,
        running: false,
      });
    }
  }

  function restore(keepProgress = false): void {
    const parents = new Set<Node>();
    for (const seg of document.querySelectorAll<HTMLElement>(`[${SEG_ATTR}]`)) {
      const parent = seg.parentNode;
      if (!parent) continue;
      const d = segData.get(seg);
      const text = d ? d.original : seg.textContent || '';
      parent.replaceChild(document.createTextNode(text), seg);
      parents.add(parent);
    }
    for (const parent of parents) {
      if (parent.isConnected) parent.normalize();
    }
    if (!keepProgress) removeProgress();
  }

  /** page.cancel 的轻量包装（供对象方法与内部复用） */
  function cancel(): void {
    page.cancel();
  }

  // ============================================================
  // 进度提示（Shadow DOM 隔离样式）
  // ============================================================

  interface ProgressOptions {
    autoHideMs?: number;
    running?: boolean;
  }

  function showProgress(text: string, opts?: ProgressOptions): void {
    if (!state.host) {
      state.host = document.createElement('div');
      state.host.id = '__transbox_progress__';
      const shadow = state.host.attachShadow({ mode: 'closed' });
      const style = document.createElement('style');
      style.textContent = `
        :host { all: initial; }
        * { box-sizing: border-box; }
        .tip {
          position: fixed; right: 16px; bottom: 16px; z-index: 2147483647;
          padding: 8px 10px 8px 14px; border-radius: 8px;
          background: rgba(30,34,41,.92); color: #fff;
          font: 13px/1.4 -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
          box-shadow: 0 4px 16px rgba(0,0,0,.25);
          display: flex; align-items: center; gap: 10px; max-width: 340px;
        }
        .txt { flex: 1; }
        .x {
          border: 0; background: rgba(255,255,255,.14); color: #fff;
          border-radius: 5px; cursor: pointer; font: inherit;
          padding: 2px 7px; white-space: nowrap;
        }
        .x:hover { background: rgba(255,255,255,.28); }
      `;
      const tip = document.createElement('div');
      tip.className = 'tip';
      const txt = document.createElement('span');
      txt.className = 'txt';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'x';
      btn.addEventListener('click', () => {
        if (state.progressRunning) cancel();
        else removeProgress();
      });
      tip.append(txt, btn);
      shadow.append(style, tip);
      state.tip = txt;
      state.btn = btn;
      document.documentElement.appendChild(state.host);
    }

    const isRunning = !!opts?.running;
    state.progressRunning = isRunning;
    state.tip!.textContent = text;
    state.btn!.textContent = isRunning ? t('pageBtnCancel') : '✕';
    state.host.style.display = '';
    clearTimeout(state.hideTimer);
    state.hideTimer = undefined;
    if (opts?.autoHideMs) {
      state.hideTimer = window.setTimeout(() => {
        // 只在「已结束（非运行态）」时自动隐藏，避免把进行中的提示抹掉
        if (!state.running) removeProgress();
      }, opts.autoHideMs);
    }
  }

  function removeProgress(): void {
    clearTimeout(state.hideTimer);
    state.hideTimer = undefined;
    if (state.host?.parentNode) state.host.parentNode.removeChild(state.host);
    state.host = null;
    state.tip = null;
    state.btn = null;
    state.progressRunning = false;
  }
})();
