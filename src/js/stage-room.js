// 主控的操作模式和画面回退。只持有上一帧和临时插播前的帧，不写入节目单。
import {on} from './sp-bus.js';
import {toast,esc,lsGet,lsSet,convertFileSrc,fileName,invoke} from './util.js';
import {getCurrentProgramEvent as eventNow, programActiveItem as active, clearProgramFilter, programStep} from './program.js';
import {activate,programTransition} from './program-activate.js';
import {previewProgram,standbyOnClick,sharedStandby,paintMode} from './program-standby.js';
import {mountStandbyThumb} from './program-thumbs.js';
import {getCurrentOutput,claimOutputSeq,pushToOutput,isOutputBlack,isOutputFrozen} from './output-main.js';
import {renderOutput} from './output-core.js';
import {captureLyricPosition,getLyricsRemoteState,playLyricsItem,lyricsStep,isLyricsTextCleared,addLyricSongs} from './lyrics-show.js';
import {defaultLshowBg} from './lyrics-show-render.js';
import {bibleQuickNavigate} from './bible-quick.js';
import {captionReadiness,checkCaptionLink} from './lan-caption.js';
import {resendStage,getLanClearSubState,toggleLanClearSub} from './lan-sync.js';
import {partsForKind,partLabel,servicePreparation,isSermonPart} from './service-plan.js';
import {openMediaBgPicker} from './media-bg-picker.js';
import {ensureLocalMedia} from './media-vault.js';

const LS_EMERGENCY_BG = 'sp.stage.emergencyBg';
const EMERGENCY_PRESETS = {
  'warm-gold': {
    label: '教会暖金',
    accent: '#e8c56a',
    light: false,
    bg: 'radial-gradient(ellipse at 50% 22%, #3a2a18 0%, #19120e 48%, #09070a 100%)',
  },
  'holy-night': {
    label: '圣夜深蓝',
    accent: '#92bef0',
    light: false,
    bg: 'radial-gradient(ellipse at 25% 15%, #204568 0%, #101f36 52%, #070b14 100%)',
  },
  'pine-calm': {
    label: '静谧松影',
    accent: '#9fd1b2',
    light: false,
    bg: 'radial-gradient(ellipse at 50% 25%, #19382b 0%, #0d1d17 52%, #060a08 100%)',
  },
  'dusk-violet': {
    label: '暮光圣紫',
    accent: '#d1b4e2',
    light: false,
    bg: 'radial-gradient(ellipse at 30% 18%, #352048 0%, #181126 52%, #09070e 100%)',
  },
  'soft-ivory': {
    label: '柔光暖白',
    accent: '#8c6b3f',
    light: true,
    bg: 'radial-gradient(ellipse at 50% 30%, #fffaf2 0%, #ede3d3 64%, #d9cebc 100%)',
  },
  'pure-black': {
    label: '纯净黑底',
    accent: '#e8c56a',
    light: false,
    bg: '#000000',
  },
};

function defaultEmergencyBg() {
  return {
    mode: 'gradient', // gradient | image | video
    preset: 'warm-gold',
    image: '',
    video: '',
    dim: 0,
    title: '',
    subtitle: '',
  };
}

function loadEmergencyBg() {
  const saved = lsGet(LS_EMERGENCY_BG, null);
  const base = defaultEmergencyBg();
  if (!saved || typeof saved !== 'object') return base;
  const mode = ['gradient', 'image', 'video'].includes(saved.mode) ? saved.mode : 'gradient';
  const preset = EMERGENCY_PRESETS[saved.preset] ? saved.preset : base.preset;
  const dim = Number.isFinite(+saved.dim) ? Math.min(0.85, Math.max(0, +saved.dim)) : 0;
  return {
    mode,
    preset,
    image: String(saved.image || '').trim(),
    video: String(saved.video || '').trim(),
    dim,
    title: String(saved.title || '').trim(),
    subtitle: String(saved.subtitle || '').trim(),
  };
}

function saveEmergencyBg(cfg) {
  return lsSet(LS_EMERGENCY_BG, cfg);
}

function emergencyBgPayload(cfg = loadEmergencyBg()) {
  const preset = EMERGENCY_PRESETS[cfg.preset] || EMERGENCY_PRESETS['warm-gold'];
  const title = String(cfg.title || '').trim();
  const subtitle = String(cfg.subtitle || '').trim();
  const dim = Number.isFinite(+cfg.dim) ? Math.min(0.85, Math.max(0, +cfg.dim)) : 0;
  if (cfg.mode === 'video' && cfg.video) {
    const lines = [];
    if (title) lines.push(title);
    if (subtitle) lines.push(subtitle);
    return {
      kind: 'lyricshow',
      emergencyBg: true,
      songId: '__emergency_bg__',
      title: title || '应急背景',
      lines,
      jianpu: [],
      secOf: lines.map(() => 0),
      sections: lines.length ? [{ type: 'cover', name: 'T 歌名页', start: 0, end: lines.length }] : [],
      active: lines.length ? 0 : -1,
      preview: -1,
      autoPlay: false,
      step: 1,
      view: 'page',
      bg: { ...defaultLshowBg(), mode: 'video', video: cfg.video, dim, anim: false },
      style: {
        scale: 1,
        font: 'fzchs',
        anim: 'none',
        showLabel: false,
        showTitle: false,
        showJianpu: false,
        letterSpacing: 0.08,
        lineHeight: 1.35,
        textColor: '#ffffff',
        chromaBox: false,
        valign: 'center',
        textFx: 'depth',
      },
    };
  }
  let bgImage = '';
  if (cfg.mode === 'image' && cfg.image) {
    try { bgImage = convertFileSrc(cfg.image); }
    catch { bgImage = cfg.image; }
  }
  return {
    kind: 'blank',
    emergencyBg: true,
    allowEmptyTitle: true,
    blankKind: 'title',
    title,
    subtitle,
    body: '',
    accent: preset.accent,
    bg: preset.bg,
    bgImage,
    dim: bgImage ? dim : 0,
    light: bgImage ? false : !!preset.light,
  };
}

const $=id=>document.getElementById(id);
let current,previous,pinned,temporary='',eventId,mode='manage',lockOwned=false;
let viewKey='', observer, warningTimer, lastWarning='';
const live=()=>mode==='live';

function syncEvent() {
  const id=eventNow()?.id;
  if (eventId===id) return;
  eventId=id;
  current=previous=pinned=null;
  temporary=viewKey='';
}
function pin(kind) {
  syncEvent();
  if (!temporary) pinned=current;
  temporary=kind;
}
function record(out) {
  syncEvent();
  const keepTemp = temporary === '背景'
    ? !!out?.emergencyBg
    : out?.kind === ({'经文':'bible','诗歌':'lyricshow'})[temporary];
  if (temporary && out!==pinned?.out && !keepTemp) {
    temporary='';
    pinned=null;
  }
  if (pinned && out===pinned.out) {
    current=pinned;
    pinned=null;
    temporary='';
  } else {
    const item=!temporary && current?.item?.type==='lyrics' && out?.kind==='lyricshow'
      && out.songId && current.out.songId===out.songId ? current.item : undefined;
    if (current && current.out!==out && !temporary) previous=current;
    current=out?.kind && out.kind!=='none' ? {out,item,lyric:captureLyricPosition(out)} : null;
  }
  queueMicrotask(paint);
}
function targetFrame() {
  return temporary ? pinned : previous;
}
async function restore() {
  syncEvent();
  const frame=targetFrame();
  if (!frame) return;
  if (programTransition()?.phase==='loading') return toast('请等待节目加载或先取消切换');
  const item=frame.item && eventNow()?.items.find(it=>it.id===frame.item.id);
  if (frame.item && (!item || item.type!==frame.item.type || item.path!==frame.item.path || item.page!==frame.item.page))
    return toast('原节目已移除或替换，请重新选择');
  const send=seq=>{
    frame.lyric?.();
    return pushToOutput(frame.out,seq);
  };
  const ok=item ? await activate(item,send) : send(claimOutputSeq());
  if (ok) {
    pinned=null;
    temporary='';
    if (current) current.item=item;
    paint();
  }
}

export function stageInterruptionStep(delta) {
  if (!temporary) return false;
  if (temporary==='经文' && bibleQuickNavigate(delta)) return true;
  if (temporary==='诗歌' && getCurrentOutput()?.kind==='lyricshow') {
    lyricsStep(delta);
    return true;
  }
  if (temporary==='背景') {toast('应急背景中 · 点「返回原画面」继续');return true;}
  return false;
}

function normSongQuery(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/祢/g, '你')
    .replace(/[祂牠]/g, '他')
    .replace(/惟/g, '唯')
    .replace(/[\s　·•.,，。！？!?:：;；、\-—_()（）\[\]【】《》]+/g, '');
}

function pickSong() {
  const songs=getLyricsRemoteState().songs;
  const dialog=document.createElement('dialog');
  dialog.className='director-sheet svc-dialog';
  dialog.id='room-song';
  dialog.innerHTML='<header><strong>临时诗歌</strong><span>直搜本地 8.5 万首歌库，播放后可「返回原画面」</span><button class="mini-btn">取消</button></header>'+
    '<div class="room-song-bar"><input placeholder="输入歌名、作者或歌词（支持 你/祢、他/祂）" aria-label="搜索临时诗歌">'+
    '<label class="room-song-save" title="从 8.5 万首诗歌库点播时，顺手存入歌词库方便下次复用"><input type="checkbox" id="room-song-keep" checked> 顺手存库</label></div>'+
    '<section></section>';
  const input=dialog.querySelector('.room-song-bar input'), list=dialog.querySelector('section');
  const keepChk=dialog.querySelector('#room-song-keep');
  let dbHits=[], dbLoading=false, dbTimer=0, searchSeq=0, picking=false;

  function render() {
    list.replaceChildren();
    const raw=input.value.trim();
    const qn=normSongQuery(raw);
    const localHits=qn ? songs.filter(s=>normSongQuery(s.title).includes(qn)) : songs.slice(0,30);

    if (localHits.length) {
      const hd=document.createElement('div');
      hd.className='room-song-sec';
      hd.textContent='已入歌词库（'+localHits.length+'）';
      list.append(hd);
      for (const song of localHits) {
        const btn=document.createElement('button');
        btn.innerHTML='<div><strong>'+esc(song.title)+'</strong></div><span class="room-song-tag is-lib">歌词库 · 播放</span>';
        btn.onclick=()=>{
          const saved={temporary,pinned};
          try {
            pin('诗歌');
            if (!playLyricsItem({songId:song.id},claimOutputSeq())) throw new Error('没有可播放的歌词');
            dialog.close();
          } catch(err) {({temporary,pinned}=saved);toast(err.message);}
        };
        list.append(btn);
      }
    }

    if (raw) {
      const hd=document.createElement('div');
      hd.className='room-song-sec';
      hd.textContent=dbLoading ? '本地诗歌库（8.5 万首）检索中…' : '本地诗歌库（'+dbHits.length+'）';
      list.append(hd);
      for (const item of dbHits) {
        const btn=document.createElement('button');
        const sub=[item.authorName, item.preview].filter(Boolean).join(' · ');
        btn.innerHTML='<div><strong>'+esc(item.name)+'</strong>'+(sub?'<small>'+esc(sub)+'</small>':'')+'</div>'+
          '<span class="room-song-tag">诗歌库 · 立即播</span>';
        btn.onclick=async()=>{
          if (picking) return;
          picking=true;
          btn.disabled=true;
          const saved={temporary,pinned};
          try {
            const detail=await invoke('songdb_get',{songId:item.id});
            if (!dialog.isConnected) return;
            const {normalizeDbSongText}=await import('./song-db-ui.js');
            if (!dialog.isConnected) return;
            const norm=normalizeDbSongText(detail);
            const draft={
              title: norm.title || item.name,
              text: norm.text,
              singer: norm.singer || detail.authorName || item.authorName || '',
              lyricist: norm.lyricist || detail.lyricist || '',
              bg: defaultLshowBg(),
              category: '临时诗歌',
              source: 'songdb',
            };
            pin('诗歌');
            let targetItem;
            if (keepChk?.checked) {
              const savedSongs=addLyricSongs([draft]);
              targetItem={songId:savedSongs[0]?.id, name:draft.title, text:draft.text, bg:draft.bg};
            } else {
              targetItem={id:'tmp-'+item.id, name:draft.title, text:draft.text, bg:draft.bg};
            }
            if (!playLyricsItem(targetItem,claimOutputSeq())) throw new Error('没有可播放的歌词');
            dialog.close();
          } catch(err) {
            btn.disabled=false;
            ({temporary,pinned}=saved);
            if (dialog.isConnected) toast('播放失败：'+(err?.message||err));
          } finally {
            picking=false;
          }
        };
        list.append(btn);
      }
    }

    if (!localHits.length && !dbHits.length && !dbLoading) {
      const empty=document.createElement('div');
      empty.className='room-song-empty';
      empty.textContent=raw ? '未找到匹配歌曲，可尝试缩短关键词' : '输入歌名即可秒搜已入库与 8.5 万首本地诗歌库';
      list.append(empty);
    }
  }

  function scheduleDbSearch() {
    clearTimeout(dbTimer);
    const raw=input.value.trim();
    const seq=++searchSeq;
    if (!raw) { dbHits=[]; dbLoading=false; render(); return; }
    dbLoading=true;
    render();
    dbTimer=setTimeout(async()=>{
      try {
        const res=await invoke('songdb_search',{query:raw, lang:0, searchLyrics:false, limit:24});
        if (seq!==searchSeq || !dialog.isConnected) return;
        dbHits=Array.isArray(res)?res:[];
      } catch {
        if (seq!==searchSeq || !dialog.isConnected) return;
        dbHits=[];
      } finally {
        if (seq===searchSeq && dialog.isConnected) {
          dbLoading=false;
          render();
        }
      }
    },140);
  }

  input.oninput=scheduleDbSearch;
  dialog.querySelector('header button').onclick=()=>dialog.close();
  dialog.onclose=()=>{clearTimeout(dbTimer);dialog.remove();};
  document.body.append(dialog);
  render();
  dialog.showModal();
  input.focus();
}

function pushEmergencyBg(cfg = loadEmergencyBg()) {
  if (cfg.mode === 'image' && !cfg.image) {
    toast('未选择应急背景图，已使用预设渐变');
  } else if (cfg.mode === 'video' && !cfg.video) {
    toast('未选择应急背景视频，已使用预设渐变');
  }
  pin('背景');
  pushToOutput(emergencyBgPayload(cfg), claimOutputSeq());
}

function openEmergencyBgEditor() {
  if ($('room-bg-dialog')) return;
  const draft = loadEmergencyBg();
  const mask = document.createElement('div');
  mask.className = 'sp-modal-mask';
  mask.id = 'room-bg-dialog';
  mask.innerHTML = `<div class="sp-modal-card room-bg-card" role="dialog" aria-modal="true" aria-label="自定义应急背景">
    <header>
      <strong>自定义应急背景</strong>
      <span>支持图片 / 循环视频 / 渐变配色，可选叠加欢迎词，留空即纯净画面</span>
      <button type="button" class="mini-btn" data-act="close">取消</button>
    </header>
    <div class="room-bg-body">
      <div class="room-bg-preview-wrap">
        <div class="room-bg-preview out-stage" id="room-bg-preview"></div>
      </div>
      <div class="room-bg-form">
        <div class="room-bg-modes" role="tablist">
          <button type="button" class="mini-btn" data-mode="gradient">精选渐变</button>
          <button type="button" class="mini-btn" data-mode="image">自定义图片</button>
          <button type="button" class="mini-btn" data-mode="video">循环视频</button>
        </div>
        <div class="room-bg-pane" data-pane="gradient">
          <div class="room-bg-presets">
            ${Object.entries(EMERGENCY_PRESETS).map(([k, v]) => `
              <button type="button" class="room-bg-swatch" data-preset="${esc(k)}" style="background:${esc(v.bg)}">
                <span>${esc(v.label)}</span>
              </button>`).join('')}
          </div>
        </div>
        <div class="room-bg-pane" data-pane="media">
          <div class="room-bg-media-row">
            <button type="button" class="btn primary" data-act="pick-media">选择图片 / 视频素材…</button>
            <button type="button" class="mini-btn" data-act="clear-media">清除素材</button>
          </div>
          <div class="room-bg-file muted" id="room-bg-file">尚未选择素材</div>
          <label class="room-bg-dim-row">
            <span>画面压暗 <em id="room-bg-dim-val">0%</em>（纯背景图建议 0%，加文字可调暗）</span>
            <input type="range" id="room-bg-dim" min="0" max="0.8" step="0.05" value="${draft.dim}" />
          </label>
        </div>
        <div class="room-bg-text-grid">
          <label>主标题（可选，留空不显示字）
            <input type="text" id="room-bg-title" placeholder="例如：主日敬拜（留空即纯背景）" value="${esc(draft.title)}" />
          </label>
          <label>副标题（可选）
            <input type="text" id="room-bg-sub" placeholder="例如：欢迎来到教会" value="${esc(draft.subtitle)}" />
          </label>
        </div>
      </div>
    </div>
    <footer class="room-bg-foot">
      <button type="button" class="mini-btn" data-act="reset">恢复默认</button>
      <div class="room-bg-foot-right">
        <button type="button" class="btn" data-act="save">仅保存</button>
        <button type="button" class="btn primary" data-act="save-push">保存并立即投屏</button>
      </div>
    </footer>
  </div>`;

  const close = () => {
    document.removeEventListener('keydown', onKey, true);
    mask.remove();
  };
  const onKey = (e) => {
    if (e.key !== 'Escape') return;
    // 若上方还盖着素材选择器弹窗，交给顶层弹窗处理 Esc
    const masks = document.querySelectorAll('.sp-modal-mask:not(.hidden)');
    if (masks[masks.length - 1] !== mask) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    close();
  };

  const previewEl = mask.querySelector('#room-bg-preview');
  const fileEl = mask.querySelector('#room-bg-file');
  const dimInput = mask.querySelector('#room-bg-dim');
  const dimVal = mask.querySelector('#room-bg-dim-val');
  const titleInput = mask.querySelector('#room-bg-title');
  const subInput = mask.querySelector('#room-bg-sub');

  const syncUi = () => {
    for (const b of mask.querySelectorAll('[data-mode]')) {
      b.classList.toggle('accent', b.dataset.mode === draft.mode);
    }
    const isMedia = draft.mode === 'image' || draft.mode === 'video';
    mask.querySelector('[data-pane="gradient"]').hidden = isMedia;
    mask.querySelector('[data-pane="media"]').hidden = !isMedia;
    for (const sw of mask.querySelectorAll('.room-bg-swatch')) {
      sw.classList.toggle('active', sw.dataset.preset === draft.preset);
    }
    const curPath = draft.mode === 'video' ? draft.video : draft.image;
    fileEl.textContent = curPath
      ? `已选${draft.mode === 'video' ? '视频' : '图片'}：${fileName(curPath)}`
      : `尚未选择${draft.mode === 'video' ? '视频' : '图片'}（点上方按钮从素材库、本地或 AI 生成）`;
    dimInput.value = String(draft.dim);
    dimVal.textContent = `${Math.round(draft.dim * 100)}%`;
    renderOutput(previewEl, emergencyBgPayload(draft), { preview: true });
  };

  mask.addEventListener('click', async (e) => {
    if (e.target === mask) { close(); return; }
    const modeBtn = e.target.closest('[data-mode]');
    if (modeBtn) {
      draft.mode = modeBtn.dataset.mode;
      syncUi();
      return;
    }
    const sw = e.target.closest('.room-bg-swatch');
    if (sw) {
      draft.preset = sw.dataset.preset;
      draft.mode = 'gradient';
      syncUi();
      return;
    }
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (!act) return;
    if (act === 'close') { close(); return; }
    if (act === 'pick-media') {
      const kind = draft.mode === 'video' ? 'video' : 'image';
      const pick = await openMediaBgPicker({
        kind,
        title: kind === 'video' ? '选择应急背景视频' : '选择应急背景图片',
      });
      if (!pick?.path) return;
      try {
        const local = await ensureLocalMedia(pick.path, pick.kind);
        draft.mode = pick.kind;
        if (pick.kind === 'video') draft.video = local;
        else draft.image = local;
        syncUi();
      } catch (err) {
        toast('导入素材失败：' + (err?.message || err), 5000);
      }
      return;
    }
    if (act === 'clear-media') {
      if (draft.mode === 'video') draft.video = '';
      else draft.image = '';
      syncUi();
      return;
    }
    if (act === 'reset') {
      Object.assign(draft, defaultEmergencyBg());
      titleInput.value = '';
      subInput.value = '';
      syncUi();
      return;
    }
    if (act === 'save' || act === 'save-push') {
      draft.title = titleInput.value.trim();
      draft.subtitle = subInput.value.trim();
      if (!saveEmergencyBg(draft)) {
        toast('应急背景保存失败，请检查本机存储空间',5000);
        return;
      }
      close();
      if (act === 'save-push') {
        pushEmergencyBg(draft);
        toast('应急背景已保存并更新到大屏');
      } else {
        toast('应急背景已保存 · 点「应急背景」即可一键切出');
      }
    }
  });

  dimInput.addEventListener('input', () => {
    draft.dim = Math.min(0.85, Math.max(0, +dimInput.value || 0));
    syncUi();
  });
  titleInput.addEventListener('input', () => {
    draft.title = titleInput.value.trim();
    syncUi();
  });
  subInput.addEventListener('input', () => {
    draft.subtitle = subInput.value.trim();
    syncUi();
  });
  document.addEventListener('keydown', onKey, true);
  document.body.append(mask);
  syncUi();
}

function paintClearSubBtn() {
  const lan = getLanClearSubState();
  const hasLan = lan.masterRunning || lan.slaveChroma;
  const cleared = hasLan ? lan.cleared : isLyricsTextCleared();
  const label = cleared ? '恢复字幕' : (lan.masterRunning ? '清从机字幕' : '清除字幕');
  const tip = lan.masterRunning
    ? (cleared ? '从机直播字幕已清空 · 点此恢复（翻下一页也会自动恢复 · Alt+K）' : '一键清空从机直播字幕（现场大屏不变，翻下一页自动恢复 · Alt+K）')
    : (cleared ? '当前歌词字幕已清空 · 点此恢复（翻下一页也会自动恢复 · Alt+K）' : '一键清空当前歌词字幕（保留背景，翻下一页自动恢复 · Alt+K）');
  const ctrlBtn = $('room-clear-sub');
  if (ctrlBtn) {
    ctrlBtn.textContent = label;
    ctrlBtn.title = tip;
    ctrlBtn.classList.toggle('attention', cleared);
  }
  const topBtn = $('room-clear-sub-top');
  if (topBtn) {
    topBtn.hidden = !hasLan && !cleared;
    topBtn.textContent = label;
    topBtn.title = tip;
    topBtn.classList.toggle('attention', cleared);
  }
}

function triggerClearSub() {
  const res = toggleLanClearSub();
  if (!res.handled) {
    document.dispatchEvent(new CustomEvent('sp:lyrics-clear-text', { detail: { fromShortcut: true } }));
  }
  paintClearSubBtn();
}

function paintLink() {
  const btn=$('room-resend');
  const {running,clients,ready}=captionReadiness();
  btn.hidden=!running;
  btn.disabled=!clients;
  btn.title=checkCaptionLink().detail;
  btn.textContent=clients?'重新同步 '+ready+'/'+clients:'从机未连接';
  const problem=running && clients && ready<clients;
  btn.classList.toggle('attention',!!problem);
  paintClearSubBtn();
  clearTimeout(warningTimer);
  if (!problem) {lastWarning='';return;}
  warningTimer=setTimeout(()=>{
    const detail=checkCaptionLink().detail;
    if (detail!==lastWarning && live()) {
      toast('从机需要检查 · '+detail,4500);
      lastWarning=detail;
    }
  },2500);
}

function paint() {
  syncEvent();
  const frame=targetFrame();
  const back=$('room-return');
  back.disabled=!frame;
  back.textContent=temporary?'返回原画面':'上一画面';
  back.title=frame ? '恢复 '+(frame.item?.name || frame.out.title || frame.out.ref || '刚才的画面') : '尚无可恢复的画面';
  $('room-normal').hidden=!isOutputBlack()&&!isOutputFrozen();
  $('room-interrupt').hidden=!temporary;
  $('room-interrupt').textContent=temporary==='背景'?'应急背景':'临时'+temporary;
  if (mode==='prepare') {
    const ev=eventNow(), service=ev?.service;
    const progress=service && servicePreparation(ev.items,service.noticeFrom && !service.noticeReviewed, new Set(), partsForKind(service.kind, service.parts));
    $('room-prep-summary').textContent=progress ?
      '必备环节 '+progress.ready+' / '+progress.required+(progress.pending.has('notice')?' · 通知待核对':'') :
      '当前节目单 '+(ev?.items.length||0)+' 项';
    $('room-plan').textContent=service?'调整本场':'筹备聚会';
  }
  if (!live()) return;
  const ev=eventNow(), item=active(), board=$('room-board');
  const key=item?.servicePart, response=item?.responseGroup;
  const group=response ? ev.items.filter(i=>i.responseGroup===response)
    : key ? ev.items.filter(i=>i.servicePart===key) : ev?.items || [];
  const staged=sharedStandby().id;
  const i=group.findIndex(it=>it.id===item?.id);
  $('room-context').textContent=temporary ? '临时'+temporary+' · '+(current?.out.title||current?.out.ref||'返回后继续流程') :
    (response?'回应诗歌':partLabel(key, ev?.service?.kind, ev?.service?.parts)||ev?.name||'节目单')+'  '+(i<0?'待开始':(i+1)+' / '+group.length)+
    (isSermonPart(key) ? (i===group.length-1?' · 末页锁定':' · 翻页笔控制') : '');
  const sig=JSON.stringify([ev?.id,key,response,group.map(it=>it.id)]);
  if (viewKey!==sig) {
    viewKey=sig;
    observer?.disconnect();
    board.replaceChildren();
    board.dataset.part=key||'';
    observer=new IntersectionObserver(entries=>{
      for (const entry of entries) if (entry.isIntersecting) {
        const el=entry.target;
        observer.unobserve(el);
        mountStandbyThumb(el,group[+el.dataset.index]).catch(()=>{el.textContent='无法预览';});
      }
    },{root:board,rootMargin:'150px'});
    group.forEach((it,index)=>{
      const btn=document.createElement('button');
      btn.dataset.id=it.id;
      const text=it.type==='lyrics' ? String(it.text||'').replace(/^\[[^\]]+\]\s*/,'') : '';
      btn.innerHTML='<small>'+String(index+1).padStart(2,'0')+'　'+esc(it.name||it.title||it.type)+'</small>'+
        (text?'<div class="room-words">'+esc(text)+'</div>':'<div class="pg-thumb" data-index="'+index+'"></div>');
      btn.onclick=e=>{
        btn.blur();
        if (eventNow()?.id!==ev.id) return;
        const target=eventNow().items.find(t=>t.id===it.id);
        if (target) e.altKey||standbyOnClick() ? previewProgram(target.id) : activate(target);
      };
      board.append(btn);
      if (!text) observer.observe(btn.lastElementChild);
    });
    if (!group.length) board.textContent='暂无节目，请切到筹备模式添加';
  }
  for (const btn of board.children) {
    const show=btn.dataset.id===item?.id;
    if (show && !btn.classList.contains('on')) btn.scrollIntoView({block:'nearest'});
    btn.classList.toggle('on',show);
    btn.classList.toggle('queued',btn.dataset.id===staged);
  }
}

export function initStageRoom(setLock) {
  $('show-clock').insertAdjacentHTML('beforeend',
    '<div id="room-tools"><select aria-label="操作模式" id="room-mode"><option value="manage">管理模式</option><option value="prepare">筹备模式</option><option value="live">现场模式</option></select>'+
    '<button id="room-return" disabled>上一画面</button><button id="room-normal" hidden>恢复输出</button>'+
    '<button id="room-clear-sub-top" hidden>清从机字幕</button><button id="room-resend" hidden></button><button id="room-tools-more">应急</button></div>');
  $('show-clock').insertAdjacentHTML('afterend',
    '<div id="room-prep"><strong id="room-prep-summary"></strong><button id="room-plan"></button><button id="room-check">检查并预加载</button><button id="room-go">进入现场</button></div>'+
    '<div id="room-controls"><strong id="room-context"></strong><button id="room-prev">上一页</button><button id="room-next">下一页</button>'+
    '<button id="room-reading">临时经文</button><button id="room-song-open">临时诗歌</button><button id="room-clear-sub">清除字幕</button><button id="room-bg" title="一键切出应急背景（右键可自定义）">应急背景</button><button id="room-bg-cfg" title="自定义应急背景（图片 / 视频 / 渐变 / 文字）">⚙</button></div>'+
    '<div id="room-interrupt" hidden></div><div id="room-board"></div>');
  function change(next) {
    mode=next;
    $('room-mode').value=mode;
    document.body.classList.toggle('room-live',live());
    document.body.classList.toggle('room-prepare',mode==='prepare');
    paintMode();
    if (live()) {
      lockOwned=!document.body.classList.contains('live-locked');
      if (lockOwned) setLock(true,true);
      clearProgramFilter();
      toast('现场模式 · 已上锁，单击操作遵循底栏播放设置');
    } else {
      if (lockOwned && document.body.classList.contains('live-locked')) setLock(false,true);
      lockOwned=false;
      observer?.disconnect();
      viewKey='';
      $('room-board').replaceChildren();
      $('panel-program').classList.remove('room-expanded');
    }
    paint();
    paintLink();
  }
  $('room-mode').onchange=e=>{e.target.blur();change(e.target.value);};
  $('room-plan').onclick=()=>$(eventNow()?.service?'service-edit':'service-new')?.click();
  $('room-check').onclick=async()=>{
    try { await (await import('./preshow-check.js')).runPreShowCheck(true); }
    catch(err) {toast('检查失败 · '+err.message);}
  };
  $('room-go').onclick=()=>change('live');
  $('room-tools-more').onclick=e=>{
    e.target.blur();
    $('panel-program').classList.toggle('room-expanded');
  };
  $('room-return').onclick=e=>{e.target.blur();restore().catch(err=>toast(err.message));};
  $('room-normal').onclick=()=>document.dispatchEvent(new CustomEvent('sp:restore-output-view'));
  $('room-resend').onclick=resendStage;
  $('room-reading').onclick=()=>$('btn-bible-quick').click();
  $('room-song-open').onclick=pickSong;
  $('room-clear-sub').onclick=e=>{e.target.blur();triggerClearSub();};
  $('room-clear-sub-top').onclick=e=>{e.target.blur();triggerClearSub();};
  $('room-bg').onclick=e=>{
    e.target.blur();
    pushEmergencyBg();
  };
  $('room-bg').oncontextmenu=e=>{
    e.preventDefault();
    openEmergencyBgEditor();
  };
  $('room-bg-cfg').onclick=e=>{
    e.target.blur();
    openEmergencyBgEditor();
  };
  for (const [id,dir] of [['room-prev',-1],['room-next',1]]) {
    $(id).onclick=e=>{e.target.blur(); if (!stageInterruptionStep(dir)) programStep(dir);};
  }
  on('sp:leaving-video',out=>{if(current?.out.kind==='video') current.out=out;});
  on('sp:output-changed',record);
  on('sp:caption-readiness',paintLink);
  document.addEventListener('sp:temporary-reading',()=>{if ($('panel-program').classList.contains('active')) pin('经文');});
  document.addEventListener('sp:program-activated',e=>{
    syncEvent();
    if (current && e.detail.type!=='audio') {
      current.item=active();
      pinned=null;
      temporary='';
    }
    paint();
  });
  for (const name of ['sp:output-black-change','sp:output-freeze-change','sp:standby-changed','sp:onair-refresh'])
    document.addEventListener(name,()=>queueMicrotask(paint));
  for (const name of ['sp:lan-clear-sub-change','sp:lyrics-clear-state'])
    document.addEventListener(name,()=>queueMicrotask(paintClearSubBtn));
  on('sp:module-change',m=>{if (live() && m!=='program') change('manage');});
  document.addEventListener('sp:room-unlock',()=>{if (live()) change('manage');});
  paint();
  paintLink();
  paintClearSubBtn();
}
