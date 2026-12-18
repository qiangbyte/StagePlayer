import type { ProgramItem } from './program-store.js';
// 内置主祷文页面随应用分发，节目单只存标识，不依赖本机文稿路径。
export function defaultPrayer(id: string): ProgramItem {
  return {
    id, type:'blank', blankKind:'prayer', servicePart:'prayer',
    name:'主祷文 · 太6:9-13', title:'主耶稣教导我们祷告', path:'',
  };
}

export function prayerImage() {
  const img = new Image();
  img.className = 'out-prayer';
  img.alt = '主耶稣教导我们祷告 · 马太福音 6:9-13';
  img.style.cssText = 'display:block;width:100%;height:100%;object-fit:contain;pointer-events:none';
  img.src = new URL('../assets/lords-prayer.svg', import.meta.url).href;
  return img;
}

export function previewPrayer() {
  const dialog = document.createElement('dialog');
  dialog.className = 'director-sheet svc-dialog';
  dialog.id = 'svc-prayer-preview';
  dialog.innerHTML = '<header><strong>内置主祷文</strong><span>太6:9-13 · 仅预览</span><button class="mini-btn">关闭</button></header><section></section>';
  dialog.querySelector('section')!.append(prayerImage());
  dialog.querySelector('button')!.onclick = () => dialog.close();
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog);
  dialog.showModal();
}
