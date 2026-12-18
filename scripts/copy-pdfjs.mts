// 核心模块由 WebView 直接加载，主库、worker 与中文 CMap/标准字体必须来自同一版本并支持离线使用。
import {copyFileSync, cpSync, mkdirSync} from 'node:fs';
import {dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

const output = new URL('../src/lib/pdfjs/', import.meta.url);
mkdirSync(output, {recursive: true});
for (const name of ['pdf.min.mjs', 'pdf.worker.min.mjs']) {
  copyFileSync(new URL(import.meta.resolve('pdfjs-dist/build/' + name)), new URL(name, output));
}
const pdfRoot = dirname(dirname(fileURLToPath(import.meta.resolve('pdfjs-dist/build/pdf.min.mjs'))));
for (const dir of ['cmaps', 'standard_fonts']) {
  cpSync(`${pdfRoot}/${dir}`, fileURLToPath(new URL(`${dir}/`, output)), {recursive: true, force: true});
}
