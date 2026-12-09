// ============================================================
// TransBox 译盒 - 截图框选与裁剪引擎
// 职责：在页面顶层展示全屏半透明遮罩供用户框选区域，
//       使用离屏 Canvas 按真实像素比例裁剪后回调给 content.ts。
//
// 与 content.ts 处于同一隔离世界，通过 window.__transboxOCR 通信。
// 契约见 src/global.d.ts（active / start / cancel）。
// ============================================================

import { setUILang, t } from '../i18n';
import type { Settings } from '../types';

(() => {
  if (window !== window.top || window.__transboxOCR) return;

  void chrome.storage.local.get('settings').then((d: { settings?: Partial<Settings> }) => {
    setUILang(d?.settings?.uiLang);
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.settings?.newValue) {
      setUILang((changes.settings.newValue as Partial<Settings>).uiLang);
    }
  });

  const HOST_ID = '__transbox_crop_host__';
  const MIN_CROP_SIZE = 8;

  const CROP_CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    .overlay {
      position: fixed;
      inset: 0;
      z-index: 2147483647;
      background: rgba(0, 0, 0, 0.32);
      cursor: crosshair;
      user-select: none;
      -webkit-user-select: none;
      touch-action: none;
    }
    .overlay.dragging {
      background: transparent;
    }
    .box {
      position: fixed;
      display: none;
      border: 2px solid #2f6fed;
      background: transparent;
      box-shadow: 0 0 0 99999px rgba(0, 0, 0, 0.38);
      pointer-events: none;
      z-index: 1;
    }
    .tip {
      position: fixed;
      top: 18px;
      left: 50%;
      transform: translateX(-50%);
      z-index: 2;
      padding: 7px 16px;
      border-radius: 999px;
      background: rgba(30, 34, 41, 0.9);
      color: #ffffff;
      border: 1px solid rgba(255, 255, 255, 0.12);
      box-shadow: 0 4px 18px rgba(0, 0, 0, 0.28);
      backdrop-filter: blur(8px);
      -webkit-backdrop-filter: blur(8px);
      font: 13px/1.4 -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
      white-space: nowrap;
      pointer-events: none;
      transition: opacity 0.15s ease;
    }
    .size {
      position: fixed;
      display: none;
      z-index: 2;
      padding: 3px 8px;
      border-radius: 5px;
      background: rgba(30, 34, 41, 0.9);
      color: #ffffff;
      border: 1px solid rgba(255, 255, 255, 0.12);
      box-shadow: 0 2px 8px rgba(0, 0, 0, 0.25);
      font: 600 11px/1.2 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
      pointer-events: none;
    }
  `;

  interface CropRect {
    x: number;
    y: number;
    width: number;
    height: number;
  }

  type CropCallback = (croppedDataUrl: string, rect: CropRect) => void;

  interface OCRState {
    active: boolean;
    pointerDown: boolean;
    dragging: boolean;
    pointerId: number | null;
    startX: number;
    startY: number;
    dataUrl: string;
    onCropped: CropCallback | null;
    host: HTMLDivElement | null;
    overlay: HTMLDivElement | null;
    box: HTMLDivElement | null;
    tip: HTMLDivElement | null;
    size: HTMLDivElement | null;
  }

  const state: OCRState = {
    active: false,
    pointerDown: false,
    dragging: false,
    pointerId: null,
    startX: 0,
    startY: 0,
    dataUrl: '',
    onCropped: null,
    host: null,
    overlay: null,
    box: null,
    tip: null,
    size: null,
  };

  let suppressCtxTimer: number | undefined;
  let suppressMouseUpTimer: number | undefined;

  function clamp(val: number, min: number, max: number): number {
    return Math.max(min, Math.min(max, val));
  }

  function makeRect(x1: number, y1: number, x2: number, y2: number): CropRect {
    const left = Math.round(Math.min(x1, x2));
    const top = Math.round(Math.min(y1, y2));
    const right = Math.round(Math.max(x1, x2));
    const bottom = Math.round(Math.max(y1, y2));
    return {
      x: left,
      y: top,
      width: right - left,
      height: bottom - top,
    };
  }

  /** 将整页截图按当前视口与图像真实尺寸比例（兼容 HiDPI 与页面缩放）裁剪为 PNG DataURL */
  function cropImage(dataUrl: string, cssRect: CropRect): Promise<string> {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        try {
          const imgW = img.naturalWidth;
          const imgH = img.naturalHeight;
          if (!imgW || !imgH) {
            reject(new Error('截图尺寸无效'));
            return;
          }

          const scaleX = imgW / (window.innerWidth || imgW);
          const scaleY = imgH / (window.innerHeight || imgH);

          const rawSx = Math.round(cssRect.x * scaleX);
          const rawSy = Math.round(cssRect.y * scaleY);
          const rawEx = Math.round((cssRect.x + cssRect.width) * scaleX);
          const rawEy = Math.round((cssRect.y + cssRect.height) * scaleY);

          const sx = clamp(rawSx, 0, imgW - 1);
          const sy = clamp(rawSy, 0, imgH - 1);
          const ex = clamp(rawEx, sx + 1, imgW);
          const ey = clamp(rawEy, sy + 1, imgH);
          const sw = ex - sx;
          const sh = ey - sy;

          const canvas = document.createElement('canvas');
          canvas.width = sw;
          canvas.height = sh;
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            reject(new Error('无法创建 Canvas 2D 上下文'));
            return;
          }

          ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
          resolve(canvas.toDataURL('image/png'));
        } catch (err) {
          reject(err);
        }
      };
      img.onerror = () => reject(new Error('加载截图图像失败'));
      img.src = dataUrl;
    });
  }

  function releaseCapture(pointerId: number): void {
    if (!state.overlay) return;
    try {
      if (state.overlay.hasPointerCapture(pointerId)) {
        state.overlay.releasePointerCapture(pointerId);
      }
    } catch {
      // 忽略指针已隐式释放时的异常
    }
  }

  function resetDrag(): void {
    state.pointerDown = false;
    state.dragging = false;
    state.pointerId = null;
    state.overlay?.classList.remove('dragging');
    if (state.box) state.box.style.display = 'none';
    if (state.size) state.size.style.display = 'none';
    if (state.tip) state.tip.style.opacity = '1';
  }

  function renderSelection(rect: CropRect): void {
    if (state.box) {
      state.box.style.display = 'block';
      state.box.style.left = `${rect.x}px`;
      state.box.style.top = `${rect.y}px`;
      state.box.style.width = `${rect.width}px`;
      state.box.style.height = `${rect.height}px`;
    }

    if (state.size) {
      state.size.textContent = `${rect.width} × ${rect.height}`;
      state.size.style.display = 'block';

      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const pillW = state.size.offsetWidth || 72;
      const pillH = state.size.offsetHeight || 22;
      const gap = 6;

      const left = clamp(rect.x, 8, Math.max(8, vw - pillW - 8));
      let top = rect.y - pillH - gap;
      if (top < 8) {
        const belowTop = rect.y + rect.height + gap;
        top =
          belowTop + pillH <= vh - 8
            ? belowTop
            : clamp(rect.y + 6, 8, Math.max(8, vh - pillH - 8));
      }
      state.size.style.left = `${left}px`;
      state.size.style.top = `${top}px`;
    }

    if (state.tip) {
      const tr = state.tip.getBoundingClientRect();
      const overlaps =
        rect.x < tr.right + 8 &&
        rect.x + rect.width > tr.left - 8 &&
        rect.y < tr.bottom + 8 &&
        rect.y + rect.height > tr.top - 8;
      state.tip.style.opacity = overlaps ? '0.15' : '1';
    }
  }

  // ---------------- 取消后吞掉紧随其后的 contextmenu，避免右键取消弹出网页菜单 ----------------

  function clearContextMenuSuppressor(): void {
    if (suppressCtxTimer !== undefined) {
      clearTimeout(suppressCtxTimer);
      suppressCtxTimer = undefined;
    }
    window.removeEventListener('contextmenu', handleSuppressedContextMenu, true);
  }

  function handleSuppressedContextMenu(e: MouseEvent): void {
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    clearContextMenuSuppressor();
  }

  function suppressNextContextMenu(): void {
    clearContextMenuSuppressor();
    window.addEventListener('contextmenu', handleSuppressedContextMenu, true);
    suppressCtxTimer = window.setTimeout(clearContextMenuSuppressor, 500);
  }

  /** pointerup 退场后浏览器仍可能向页面派发兼容性 mouseup，捕获阶段吞掉当次释放避免误触发划词弹窗 */
  function clearMouseUpSuppressor(): void {
    if (suppressMouseUpTimer !== undefined) {
      clearTimeout(suppressMouseUpTimer);
      suppressMouseUpTimer = undefined;
    }
    window.removeEventListener('mouseup', handleSuppressedMouseUp, true);
  }

  function handleSuppressedMouseUp(e: MouseEvent): void {
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    clearMouseUpSuppressor();
  }

  function suppressNextMouseUp(): void {
    clearMouseUpSuppressor();
    window.addEventListener('mouseup', handleSuppressedMouseUp, true);
    suppressMouseUpTimer = window.setTimeout(clearMouseUpSuppressor, 350);
  }

  // ---------------- 交互事件处理 ----------------

  function onKeyDown(e: KeyboardEvent): void {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      cancel();
    }
  }

  function onContextMenu(e: MouseEvent): void {
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    cancel();
  }

  function onPointerDown(e: PointerEvent): void {
    if (!state.active) return;

    if (e.button === 2) {
      e.preventDefault();
      e.stopPropagation();
      suppressNextContextMenu();
      suppressNextMouseUp();
      cancel();
      return;
    }

    if (e.button !== 0 || state.pointerDown) return;

    e.preventDefault();
    e.stopPropagation();

    const x = clamp(e.clientX, 0, window.innerWidth);
    const y = clamp(e.clientY, 0, window.innerHeight);

    state.pointerDown = true;
    state.dragging = false;
    state.pointerId = e.pointerId;
    state.startX = x;
    state.startY = y;

    try {
      state.overlay?.setPointerCapture(e.pointerId);
    } catch {
      // 忽略部分环境不支持 pointer capture 的情况
    }
  }

  function onPointerMove(e: PointerEvent): void {
    if (!state.active || !state.pointerDown || e.pointerId !== state.pointerId) return;

    const x = clamp(e.clientX, 0, window.innerWidth);
    const y = clamp(e.clientY, 0, window.innerHeight);

    if (!state.dragging) {
      if (Math.abs(x - state.startX) < 2 && Math.abs(y - state.startY) < 2) {
        return;
      }
      state.dragging = true;
      state.overlay?.classList.add('dragging');
    }

    renderSelection(makeRect(state.startX, state.startY, x, y));
  }

  function onPointerUp(e: PointerEvent): void {
    if (!state.active || !state.pointerDown || e.pointerId !== state.pointerId) return;

    e.preventDefault();
    e.stopPropagation();

    const x = clamp(e.clientX, 0, window.innerWidth);
    const y = clamp(e.clientY, 0, window.innerHeight);
    const rect = makeRect(state.startX, state.startY, x, y);
    const valid =
      state.dragging && rect.width >= MIN_CROP_SIZE && rect.height >= MIN_CROP_SIZE;
    const dataUrl = state.dataUrl;
    const cb = state.onCropped;

    // 必须在裁剪/回调前先退出遮罩态，同时吞掉随后派发的兼容性 mouseup，避免误触发划词弹窗或遮挡浮窗
    suppressNextMouseUp();
    cancel();

    if (!valid || !dataUrl || !cb) return;

    void cropImage(dataUrl, rect).then(
      (croppedDataUrl) => {
        try {
          cb(croppedDataUrl, rect);
        } catch (err) {
          console.warn('[TransBox OCR] onCropped 回调异常:', err);
        }
      },
      (err) => {
        console.warn('[TransBox OCR] 裁剪截图失败:', err);
      }
    );
  }

  function onPointerCancel(e: PointerEvent): void {
    if (!state.active || !state.pointerDown || e.pointerId !== state.pointerId) return;
    releaseCapture(e.pointerId);
    resetDrag();
  }

  // ---------------- 生命周期管理 ----------------

  function mountOverlay(): boolean {
    const root = document.documentElement || document.body;
    if (!root) return false;

    const host = document.createElement('div');
    host.id = HOST_ID;
    const shadow = host.attachShadow({ mode: 'closed' });

    const style = document.createElement('style');
    style.textContent = CROP_CSS;

    const overlay = document.createElement('div');
    overlay.className = 'overlay';

    const box = document.createElement('div');
    box.className = 'box';

    const tip = document.createElement('div');
    tip.className = 'tip';
    tip.textContent = t('ocrCropTip');

    const size = document.createElement('div');
    size.className = 'size';

    overlay.addEventListener('pointerdown', onPointerDown);
    overlay.addEventListener('pointermove', onPointerMove);
    overlay.addEventListener('pointerup', onPointerUp);
    overlay.addEventListener('pointercancel', onPointerCancel);
    overlay.addEventListener('contextmenu', onContextMenu);

    overlay.append(box, tip, size);
    shadow.append(style, overlay);
    root.appendChild(host);

    state.host = host;
    state.overlay = overlay;
    state.box = box;
    state.tip = tip;
    state.size = size;
    return true;
  }

  function start(dataUrl: string, onCropped: CropCallback): void {
    cancel();
    clearContextMenuSuppressor();
    clearMouseUpSuppressor();
    if (!dataUrl) return;

    state.dataUrl = dataUrl;
    state.onCropped = onCropped;
    if (!mountOverlay()) {
      state.dataUrl = '';
      state.onCropped = null;
      return;
    }

    state.active = true;
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('contextmenu', onContextMenu, true);
  }

  function cancel(): void {
    if (state.pointerId !== null) {
      releaseCapture(state.pointerId);
    }

    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('contextmenu', onContextMenu, true);

    if (state.host?.parentNode) {
      state.host.parentNode.removeChild(state.host);
    }

    state.active = false;
    state.pointerDown = false;
    state.dragging = false;
    state.pointerId = null;
    state.startX = 0;
    state.startY = 0;
    state.dataUrl = '';
    state.onCropped = null;
    state.host = null;
    state.overlay = null;
    state.box = null;
    state.tip = null;
    state.size = null;
  }

  const api: NonNullable<Window['__transboxOCR']> = {
    get active(): boolean {
      return state.active;
    },
    start,
    cancel,
  };

  window.__transboxOCR = api;
})();
