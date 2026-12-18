// tsc 只生成 .ts 的声明，补齐源码中手写的声明，以免 Node 类型进入浏览器项目。
import { copyFileSync, readdirSync } from 'node:fs';

for (const name of readdirSync('core')) {
  if (name.endsWith('.d.ts')) copyFileSync('core/' + name, '.tmp-test/types/' + name);
}
