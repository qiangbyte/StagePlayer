export interface Progress {
  file(index: number, message: string): void;
  stage(message: string, path?: string): void;
  ask<T>(prompt: () => Promise<T>): Promise<T>;
}
import { fileName } from './util.js';

let active = false;
export function importInProgress() {
  return active;
}

// 只在主控执行，由发起导入的入口持有。后台预热、投屏和遥控不创建此窗口。
export async function runImport<T>(title: string, paths: string[], work: (progress: Progress) => Promise<T>) {
  if (active || !paths.length) return null;
  const dialog = document.createElement('dialog');
  dialog.id = 'import-wait';
  dialog.setAttribute('aria-labelledby','import-title');
  dialog.setAttribute('aria-describedby','import-file import-phase');
  dialog.innerHTML = `<header><i aria-hidden="true"></i><strong id="import-title"></strong><span></span></header>
    <div id="import-file" dir="auto"></div>
    <div class="import-track" aria-hidden="true"></div>
    <footer><span role="status" id="import-phase"></span><time></time></footer>`;
  const find = (selector: string) => dialog.querySelector<HTMLElement>(selector)!;
  find('strong').textContent = title;
  const label = find('#import-file'), phase = find('#import-phase');
  const count = find('header span'), time = find('time');
  const start = performance.now();
  let timer;
  const elapsed = () => {
    time.textContent = '已用 ' + Math.floor((performance.now()-start)/1000) + ' 秒';
  };
  const progress: Progress = {
    file(index, message) {
      label.textContent = fileName(paths[index]);
      label.title = label.textContent;
      count.textContent = paths.length > 1 ? (index+1)+' / '+paths.length : '';
      phase.textContent = message;
    },
    stage(message, path) {
      if (path) {
        label.textContent = fileName(path).replace(/^[a-f0-9]{16}_/i, '');
        label.title = label.textContent;
        count.textContent = '';
      }
      phase.textContent = message;
    },
    // 确认框需要接收点击和键盘输入，等待答复期间仍拒绝重复导入。
    async ask(prompt) {
      dialog.close();
      try { return await prompt(); }
      finally { dialog.showModal(); }
    },
  };
  progress.file(0,'正在读取文件…');
  dialog.oncancel = e => e.preventDefault();
  active = true;
  try {
    document.body.append(dialog);
    dialog.showModal();
    elapsed();
    timer = setInterval(elapsed,1000);
    // 给浏览器一次绘制机会，窗口最小化时也能继续导入。
    if (!document.hidden) await new Promise(resolve => {
      const fallback = setTimeout(resolve,80);
      requestAnimationFrame(() => { clearTimeout(fallback); setTimeout(resolve,0); });
    });
    return await work(progress);
  } finally {
    clearInterval(timer);
    active = false;
    dialog.close();
    dialog.remove();
  }
}

export function documentPhase(type: string | undefined) {
  return type === 'ppt' ? '正在解析 PowerPoint 幻灯片…'
    : type === 'pdf' ? '正在读取 PDF 页面…' : '正在整理素材…';
}

// 现场补入单份文稿时仍允许翻页，与批量导入共用并发保护。
export async function runLiveImport<T>(title:string,work:(progress:Pick<Progress,'stage'>)=>Promise<T>){
  if(active)return null;
  const status=document.createElement('span');
  status.id='pg-arrival-progress';
  status.setAttribute('role','status');
  const stage=(message:string)=>{status.textContent=title+' · '+message;};
  stage('核对文件…');
  document.getElementById('pg-folder-sync')?.after(status);
  active=true;
  try{return await work({stage});}
  finally{active=false;status.remove();}
}
