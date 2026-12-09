// 打包 dist/ → TransBox-<version>.zip（可直接发布或手动加载）
//
// 注意：输出文件放在项目根目录（而不是 dist/ 里），否则
// `zip -r .` 会把上一次生成的 zip 一起打进新包，越打越大。
import { readFile, readdir, rm, stat } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { relative, join } from 'node:path';

const { version } = JSON.parse(await readFile('package.json', 'utf8'));
const out = `TransBox-${version}.zip`;
const outAbs = join(process.cwd(), out);

/** 递归列出 dist/ 内所有文件（相对路径），排除 zip 自身 */
async function walk(dir) {
  const collected = [];
  for (const name of await readdir(dir)) {
    const full = join(dir, name);
    const rel = relative('dist', full);
    if (rel === out || name.endsWith('.zip')) continue; // 永不打包 zip
    const st = await stat(full);
    if (st.isDirectory()) collected.push(...(await walk(full)));
    else collected.push(rel);
  }
  return collected;
}

const files = await walk('dist');
if (!files.length) throw new Error('dist/ 为空，请先 npm run build');

await rm(outAbs, { force: true });

// 用显式文件列表打包，避免 `zip -r .` 把包自身或残留文件收进去
execFileSync('zip', ['-X', outAbs, ...files], { cwd: 'dist', stdio: 'inherit' });
console.log(`[TransBox] packaged → ${out}（${files.length} 个文件）`);
