// esbuild 构建脚本：src/*.ts → dist/*.js，并复制静态资源
// 用法：node build.mjs [--watch]
import * as esbuild from 'esbuild';
import { cp, mkdir, rm } from 'node:fs/promises';

const watch = process.argv.includes('--watch');
const isProd = process.env.NODE_ENV === 'production';

/** @type {import('esbuild').BuildOptions} */
const common = {
  bundle: true,
  format: 'iife', // 内容脚本与经典 Service Worker 都用自执行包
  target: ['chrome110'],
  sourcemap: isProd ? false : 'inline',
  minify: isProd,
  logLevel: 'info',
};

const entries = [
  { in: 'src/background.ts', out: 'background' },
  { in: 'src/content/page-translate.ts', out: 'content/page-translate' },
  { in: 'src/content/screenshot-ocr.ts', out: 'content/screenshot-ocr' },
  { in: 'src/content/content.ts', out: 'content/content' },
  { in: 'src/popup/popup.ts', out: 'popup/popup' },
  { in: 'src/test/hotkey-test.ts', out: 'test/hotkey-test' },
];

/** 复制静态资源（每次构建前清空 dist，避免残留旧版本 zip / 失效文件） */
async function copyStatic() {
  if (!watch) await rm('dist', { recursive: true, force: true });
  await mkdir('dist/popup', { recursive: true });
  await mkdir('dist/test', { recursive: true });
  await cp('static/manifest.json', 'dist/manifest.json');
  await cp('static/_locales', 'dist/_locales', { recursive: true });
  await cp('src/popup/popup.html', 'dist/popup/popup.html');
  await cp('src/popup/popup.css', 'dist/popup/popup.css');
  // hotkey-test.html 里 <link href="popup.css"> 是相对 test/ 目录的，
  // 之前没复制导致诊断页样式 404。
  await cp('src/popup/popup.css', 'dist/test/popup.css');
  await cp('src/test/hotkey-test.html', 'dist/test/hotkey-test.html');
}

await mkdir('dist', { recursive: true });
await copyStatic();

const contexts = await Promise.all(
  entries.map((e) =>
    esbuild.context({ ...common, entryPoints: [e.in], outfile: `dist/${e.out}.js` })
  )
);

if (watch) {
  // 监听模式下静态文件变化也重新复制
  await Promise.all(contexts.map((c) => c.watch()));
  const { watch: fsWatch } = await import('node:fs');
  for (const f of [
    'src/popup/popup.html',
    'src/popup/popup.css',
    'src/test/hotkey-test.html',
    'static/manifest.json',
    'static/_locales/zh_CN/messages.json',
    'static/_locales/en/messages.json',
  ]) {
    try {
      fsWatch(f, () => void copyStatic());
    } catch {
      /* 文件不存在时忽略 */
    }
  }
  console.log('[TransBox] watching for changes…');
} else {
  await Promise.all(contexts.map((c) => c.rebuild()));
  await Promise.all(contexts.map((c) => c.dispose()));
  console.log('[TransBox] build complete → dist/');
}
