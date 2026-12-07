import fs from 'fs';

const master = fs.readFileSync('.tmp-sample-worship-zip/ppt/slideMasters/slideMaster1.xml', 'utf8');
const bg = master.match(/<p:bg[\s\S]*?<\/p:bg>/);
console.log('master bg:', bg ? bg[0].slice(0, 800) : null);

const theme = fs.readFileSync('.tmp-sample-worship-zip/ppt/theme/theme1.xml', 'utf8');
for (const key of ['dk1', 'lt1', 'dk2', 'lt2', 'accent1', 'bg1', 'bg2']) {
  const m = theme.match(new RegExp(`<a:${key}[\\s\\S]*?<\\/a:${key}>`));
  console.log(key, m ? m[0].replace(/\s+/g, ' ').slice(0, 160) : null);
}

const layout = fs.readFileSync('.tmp-sample-worship-zip/ppt/slideLayouts/slideLayout1.xml', 'utf8');
const lbg = layout.match(/<p:bg[\s\S]*?<\/p:bg>/);
console.log('layout1 bg:', lbg ? lbg[0].slice(0, 500) : '(inherit)');
