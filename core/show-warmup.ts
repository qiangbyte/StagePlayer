import type {Issue} from './program-audit.js';
import type {ProgramItem} from './program-store.js';
// 复用播放所用的文稿解析缓存，离屏逐页渲染，绝不调用播放接口。
export async function warmShow(items: ProgramItem[], signal: AbortSignal, progress: (current: number, total: number) => void) {
  const issues: Issue[]=[], checked=new Set<string>(), failures=new Set<string>();
  let pages=0, videos=0, lyrics=0, images=0;
  const stage=document.createElement('div');
  const report=(it: ProgramItem,detail: string,level: Issue['level']='err')=>issues.push({level,title:'预检 · '+(it.name||it.type),itemId:it.id,detail});
  for (const [i,it] of items.entries()) {
    signal.throwIfAborted();
    progress(i+1,items.length);
    const page=it.page??0;
    const key=JSON.stringify([it.type,it.path,page]);
    if (it.path && (checked.has(key)||failures.has(it.path))) continue;
    checked.add(key);
    try {
      if (it.type==='ppt') {
        const {mountSlidePreview}=await import('./ppt.js');
        if (!await mountSlidePreview(stage,it.path,page)) throw new Error('页码超出文稿范围');
        await Promise.all([...stage.querySelectorAll('img')].map(img=>img.decode())).catch(()=>{throw new Error('幻灯片内含无法解码的图片');});
        pages++;
      } else if (it.type==='pdf') {
        const {renderPdfThumbnail}=await import('./pdf.js');
        if (!await renderPdfThumbnail(it.path,page,signal)) throw new Error('PDF 页面渲染失败');
        pages++;
      } else if (it.type==='video') {
        const {verifyVideoFrame}=await import('./video.js');
        await verifyVideoFrame(it.path,signal);
        videos++;
      } else if (it.type==='image') {
        const {convertFileSrc}=await import('./util.js');
        const image=new Image();
        image.src=convertFileSrc(it.path);
        await image.decode();
        images++;
      } else if (it.type==='lyrics') {
        const {checkProgramLyric}=await import('./lyrics-show.js');
        const warning=checkProgramLyric(it);
        if (warning) report(it,warning,'warn');
        lyrics++;
      }
    } catch(e) {
      signal.throwIfAborted();
      if (it.path && it.type!=='ppt' && it.type!=='pdf') failures.add(it.path);
      report(it,(['ppt','pdf'].includes(it.type!)?'第 '+(page+1)+' 页 · ':'')+((e as Error).message||String(e)));
    } finally {
      stage.replaceChildren();
    }
    if (i%4===0) await new Promise(r=>setTimeout(r,0));
  }
  signal.throwIfAborted();
  issues.unshift({level:issues.length?'warn':'ok',title:'素材预加载完成',
    detail:'文稿 '+pages+' 页 · 视频首帧 '+videos+' 个 · 图片 '+images+' 张 · 歌词 '+lyrics+' 条。离屏检查不替代实际投影和试听。'});
  return issues;
}
