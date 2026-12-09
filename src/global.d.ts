// 内容脚本注入的两个文件共享同一隔离世界，通过 window 上挂的命名空间通信
declare global {
  interface Window {
    /** content.ts 防重复注入标记 */
    __transboxContentLoaded?: boolean;
    /** page-translate.ts 的整页翻译 API */
    __transboxPage?: {
      /** 当前是否处于「已翻译」状态 */
      readonly active: boolean;
      /** 当前是否正在翻译（重入保护） */
      readonly running: boolean;
      /** 整页翻译 / 还原，结束时 resolve；失败时还原并 rethrow */
      toggle(): Promise<void>;
      /** 取消进行中的翻译并还原 */
      cancel(): void;
      /** 运行时切换双语对照模式 */
      setBilingual(v: boolean): void;
      /** 扩展刷新/卸载时的自清理 */
      destroy(): void;
    };
    /** screenshot-ocr.ts 的截图框选 API */
    __transboxOCR?: {
      readonly active: boolean;
      start(
        dataUrl: string,
        onCropped: (
          croppedDataUrl: string,
          rect: { x: number; y: number; width: number; height: number }
        ) => void
      ): void;
      cancel(): void;
    };
  }
}

export {};
