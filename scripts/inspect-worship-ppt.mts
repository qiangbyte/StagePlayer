import fs from 'fs';
import path from 'path';

const dir = path.resolve('.tmp-sample-worship-zip/ppt/slides');
const files = fs.readdirSync(dir)
  .filter((f) => /^slide\d+\.xml$/i.test(f))
  .sort((a, b) => parseInt(a.match(/\d+/)![0], 10) - parseInt(b.match(/\d+/)![0], 10));

function decode(t: string) {
  return t
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)));
}

function texts(xml: string) {
  const out = [];
  const re = /<a:t[^>]*>([\s\S]*?)<\/a:t>/g;
  let m;
  while ((m = re.exec(xml))) {
    const t = decode(m[1]).replace(/^[\s\u3000]+|[\s\u3000]+$/g, '');
    if (t) out.push(t);
  }
  return out;
}

function bgHint(xml: string) {
  const solid = xml.match(/<a:srgbClr val="([0-9A-Fa-f]{6})"/);
  const scheme = xml.match(/<a:schemeClr val="([^"]+)"/);
  const blip = /a:blip|bgRef|bg/.test(xml) && /r:embed=/.test(xml);
  return {
    solid: solid?.[1] || null,
    scheme: scheme?.[1] || null,
    hasBlip: blip,
  };
}

for (const f of files) {
  const xml = fs.readFileSync(path.join(dir, f), 'utf8');
  const t = texts(xml);
  const bg = bgHint(xml);
  console.log(`=== ${f} ===`);
  console.log('bg', JSON.stringify(bg));
  console.log(t.length ? t.map((x) => `  ${x}`).join('\n') : '  (no text)');
}
