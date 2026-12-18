// 核心模块由 WebView 直接加载，主库和 worker 必须来自同一版本并支持离线使用。
import {copyFileSync, mkdirSync} from 'node:fs';

const output = new URL('../src/lib/pdfjs/', import.meta.url);
mkdirSync(output, {recursive: true});
for (const name of ['pdf.min.mjs', 'pdf.worker.min.mjs']) {
  copyFileSync(new URL(import.meta.resolve('pdfjs-dist/build/' + name)), new URL(name, output));
}
