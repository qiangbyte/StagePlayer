// 节目单重排仍由原生列表管理，自定义元素随列表挂载和卸载。
export function renderProgramStart(box: HTMLElement) {
  if (customElements.get('sp-program-start')) {
    const start = document.createElement('sp-program-start');
    start.className = 'program-start';
    box.replaceChildren(start);
    return;
  }
  box.innerHTML = `<section class="program-start">
    <h2>开始编排节目</h2><p>将音频、视频、图片或文稿拖到这里</p>
    <div class="start-actions">
      <button type="button" class="btn primary" id="pg-empty-folder">选择目录自动识别</button>
      <button type="button" class="btn" id="pg-empty-import">导入文件</button>
      <button type="button" class="btn" id="pg-empty-blank">新建空白页</button>
    </div>
  </section>`;
  box.querySelector<HTMLButtonElement>('#pg-empty-folder')!.onclick=()=>document.getElementById('pg-folder-new')?.click();
  for (const [id, kind] of [['import', 'mixed'], ['blank', 'blank']]) {
    box.querySelector<HTMLElement>('#pg-empty-' + id)!.onclick = () => document.getElementById('pg-add-' + kind)?.click();
  }
}
