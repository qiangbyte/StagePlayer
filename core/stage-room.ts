import type {Frame} from './stage.js';
import type {ProgramItem, StoredItem} from './program-store.js';
type Output = Frame & {index?: number; secOf?: number[]; sections?: {type: string}[]; passageRef?: string};
interface Snapshot {out: Output; item?: ProgramItem | null; lyric: ReturnType<typeof captureLyricPosition>}
// 主控的操作模式和画面回退。只持有上一帧和临时插播前的帧，不写入节目单。
import {on} from './sp-bus.js';
import {initLiveNav} from './program-live-nav.js';
import {skipped} from './program-skip.js';
let liveNav:ReturnType<typeof initLiveNav>|undefined;
import {showCardFeedback} from './program-card-actions.js';
import {toast,esc,lsGet,lsSet,convertFileSrc,fileName} from './util.js';
import {openStageSong} from './stage-song.js';
import {getCurrentProgramEvent as eventNow, programActiveItem as active, clearProgramFilter, programStep} from './program.js';
import {programStepIndex,activate,programTransition,isItemPlayed,isReplayGuardOn,setReplayGuard,toggleReplayGuard} from './program-activate.js';
import {previewProgram,standbyOnClick,sharedStandby,paintMode} from './program-standby.js';
import {mountStandbyThumb} from './program-thumbs.js';
import {getCurrentOutput,claimOutputSeq,pushToOutput,outputConfirmation,isOutputBlack,isOutputFrozen} from './output-main.js';
import {renderOutput} from './output-core.js';
import {captureLyricPosition,getLibrarySongsSnapshot,playLyricsItem,lyricsStep,isLyricsTextCleared,saveServiceSongs} from './lyrics-show.js';
import {defaultLshowBg} from './lyrics-show-render.js';
import {bibleQuickNavigate} from './bible-quick.js';
import {captionReadiness,checkCaptionLink} from './lan-caption.js';
import {resendStage,getLanClearSubState,toggleLanClearSub} from './lan-sync.js';
import {partsForKind,partLabel,servicePreparation,isSermonPart} from './service-plan.js';
import {openMediaBgPicker} from './media-bg-picker.js';
import {ensureLocalMedia} from './media-vault.js';

const LS_EMERGENCY_BG = 'sp.stage.emergencyBg';
const EMERGENCY_PRESETS: Record<string, {label: string; accent: string; light: boolean; bg: string}> = {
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
  const saved = lsGet(LS_EMERGENCY_BG, null) as ReturnType<typeof defaultEmergencyBg> | null;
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

function saveEmergencyBg(cfg: ReturnType<typeof loadEmergencyBg>) {
  return lsSet(LS_EMERGENCY_BG, cfg);
}

function emergencyBgPayload(cfg = loadEmergencyBg()): Frame {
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

const $=(id: string)=>document.getElementById(id)!;
let current: Snapshot | null,previous: Snapshot | null,pinned: Snapshot | null,temporary='',eventId: string | undefined,mode='manage',lockOwned=false,guardOwned=false;
let viewKey='', observer: IntersectionObserver, warningTimer: number, lastWarning='';
let reviewId = '';
/** null = 跟随当前在播环节；'__all__' = 全部节目；其他 = 指定环节 key 或 response:group */
let browsePart: string | null = null;
let partsSig = '';
const live=()=>mode==='live';

function roomTypeLabel(type: string) {
  switch (type) {
    case 'ppt': return 'PPT';
    case 'pdf': return 'PDF';
    case 'video': return '视频';
    case 'audio': return '音频';
    case 'lyrics': return '歌词';
    case 'bible': return '经文';
    case 'image': return '图片';
    case 'blank': return '黑屏';
    default: return type.toUpperCase();
  }
}

function itemPartKey(it: ProgramItem): string {
  if (it.responseGroup) return 'resp:' + it.responseGroup;
  if (it.servicePart) return 'part:' + it.servicePart;
  return '';
}

function syncEvent() {
  const id=eventNow()?.id;
  if (eventId===id) return;
  eventId=id;
  current=previous=pinned=null;
  temporary=viewKey=reviewId=partsSig='';
  browsePart=null;
}
function pin(kind: string) {
  syncEvent();
  if (!temporary) pinned=current;
  temporary=kind;
}
function sameSelection(a: Output, b?: Output) {
  return !!a?.selectionId && a.selectionId === b?.selectionId;
}
function record(out: Output) {
  syncEvent();
  const keepTemp = temporary === '背景'
    ? !!out?.emergencyBg
    : out?.kind === ({'经文':'bible','诗歌':'lyricshow'})[temporary];
  if (temporary && !sameSelection(out,pinned?.out) && !keepTemp) {
    temporary='';
    pinned=null;
  }
  if (pinned && sameSelection(out,pinned.out)) {
    current={...pinned,out};
    pinned=null;
    temporary='';
  } else {
    const item=!temporary && current?.item?.type==='lyrics' && out?.kind==='lyricshow'
      && out.songId && current.out.songId===out.songId ? current.item : undefined;
    if (current && !sameSelection(current.out,out) && !temporary) previous=current;
    current=out?.kind && (out.kind as string)!=='none' ? {out,item,lyric:captureLyricPosition(out)} : null;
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
  const item=frame.item && eventNow()?.items.find(it=>it.id===frame.item!.id);
  if (frame.item && (!item || item.type!==frame.item.type || item.path!==frame.item.path || item.page!==frame.item.page))
    return toast('原节目已移除或替换，请重新选择');
  const send=(seq: number)=>{
    frame.lyric?.();
    return pushToOutput(frame.out,seq);
  };
  const restoreWithoutItem = async () => {
    const seq=claimOutputSeq();
    return send(seq) && (await (outputConfirmation(seq) ?? true));
  };
  const ok=item ? await activate(item,send) : await restoreWithoutItem();
  if (ok) {
    pinned=null;
    temporary='';
    if (current) current.item=item;
    paint();
  }
}

export function stageInterruptionStep(delta: number, repeat = false) {
  if (!temporary) return false;
  if (repeat) return true;
  if (!delta) {
    toast(pinned ? '插播中，请点「返回原画面」继续' : '插播中，请选择要播放的节目');
    return true;
  }
  if (temporary==='经文' && bibleQuickNavigate(delta)) return true;
  if (temporary==='诗歌' && getCurrentOutput()?.kind==='lyricshow') {
    lyricsStep(delta);
    return true;
  }
  if (temporary==='背景') toast(pinned ? '应急背景中 · 点「返回原画面」继续' : '应急背景中，请选择要播放的节目');
  return true;
}

function pickSong() {
  const event = eventNow()?.id;
  openStageSong(getLibrarySongsSnapshot(), ({draft, id, offline}, save) => {
    if (event !== eventNow()?.id) throw new Error('场次已切换，请重新选歌');
    const saved = {temporary,pinned};
    const send = (item: StoredItem) => {
      pin('诗歌');
      try {
        if (!playLyricsItem(item,claimOutputSeq())) throw new Error('没有可播放的歌词');
      } catch (err) {
        ({temporary,pinned} = saved);
        throw err;
      }
    };
    if (!offline) {
      if (!getLibrarySongsSnapshot().includes(draft)) throw new Error('歌词库已更新，请重新打开');
      send({songId:id});
    } else if (save) {
      // 复用同版歌词，保留之前在库中设置的背景与排版。
      let song!: import('./lyrics-show.js').LibrarySong;
      saveServiceSongs([draft], list => { song = list[0]; }, '歌词库空间不足，可取消勾选后直接插播');
      send({songId:song.id});
    } else {
      send({id:'tmp-'+id, name:draft.title, text:draft.text, bg:draft.bg!});
    }
  });
}

function pushEmergencyBg(cfg = loadEmergencyBg()) {
  if (cfg.mode === 'image' && !cfg.image) {
    toast('未选择应急背景图，已使用预设渐变');
  } else if (cfg.mode === 'video' && !cfg.video) {
    toast('未选择应急背景视频，已使用预设渐变');
  }
  pushToOutput(emergencyBgPayload(cfg), claimOutputSeq(), () => pin('背景'), { direct: true });
}

/** 快捷键 Shift+E / 按钮：一键切出应急画面；若已在应急画面中且有原画面则恢复原画面 */
export function toggleEmergencyBg() {
  if (temporary === '背景' || !!getCurrentOutput()?.emergencyBg) {
    if (pinned) {
      void restore();
      return;
    }
    toast('当前已在应急背景中，请选择要播放的节目');
    return;
  }
  pushEmergencyBg();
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
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return;
    // 若上方还盖着素材选择器弹窗，交给顶层弹窗处理 Esc
    const masks = document.querySelectorAll<HTMLElement>('.sp-modal-mask:not(.hidden)');
    if (masks[masks.length - 1] !== mask) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    close();
  };

  const previewEl = mask.querySelector<HTMLElement>('#room-bg-preview')!;
  const fileEl = mask.querySelector<HTMLElement>('#room-bg-file')!;
  const dimInput = mask.querySelector<HTMLInputElement>('#room-bg-dim')!;
  const dimVal = mask.querySelector<HTMLElement>('#room-bg-dim-val')!;
  const titleInput = mask.querySelector<HTMLInputElement>('#room-bg-title')!;
  const subInput = mask.querySelector<HTMLInputElement>('#room-bg-sub')!;

  const syncUi = () => {
    for (const b of mask.querySelectorAll<HTMLElement>('[data-mode]')) {
      b.classList.toggle('accent', b.dataset.mode === draft.mode);
    }
    const isMedia = draft.mode === 'image' || draft.mode === 'video';
    mask.querySelector<HTMLElement>('[data-pane="gradient"]')!.hidden = isMedia;
    mask.querySelector<HTMLElement>('[data-pane="media"]')!.hidden = !isMedia;
    for (const sw of mask.querySelectorAll<HTMLElement>('.room-bg-swatch')) {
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
    const modeBtn = (e.target as HTMLElement).closest<HTMLElement>('[data-mode]');
    if (modeBtn) {
      draft.mode = modeBtn.dataset.mode!;
      syncUi();
      return;
    }
    const sw = (e.target as HTMLElement).closest<HTMLElement>('.room-bg-swatch');
    if (sw) {
      draft.preset = sw.dataset.preset!;
      draft.mode = 'gradient';
      syncUi();
      return;
    }
    const act = (e.target as HTMLElement).closest<HTMLElement>('[data-act]')?.dataset.act;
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
        toast('导入素材失败：' + ((err as Error)?.message || err), 5000);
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
  const btn=$('room-resend') as HTMLButtonElement;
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

function frameLabel(frame: Snapshot | null) {
  if (!frame) return '';
  const {out,item} = frame;
  const title = item?.name || out.ref || out.title || out.name || '刚才的画面';
  if (['ppt','pdf'].includes(out.kind) && Number.isInteger(out.index)) return title + ' · 第 ' + (out.index!+1) + ' 页';
  if (out.kind === 'lyricshow' && out.active! >= 0) {
    const line = String(out.lines?.[out.active!] || '').trim();
    if (line && line !== title) return title + ' · ' + line;
  }
  return title;
}

export function interruptionInfo() {
  if (!temporary || eventNow()?.id !== eventId) return null;
  const out = current?.out || {} as Output;
  let step = '';
  if (temporary === '经文') step = `${out.pageIndex || 1}/${out.pageTotal || 1} 页`;
  if (temporary === '诗歌' && out.lines?.length) {
    step = out.view === 'page' && out.sections?.length
      ? `${(out.secOf?.[out.active!] ?? 0)+1}/${out.sections.length} 段`
      : `${out.active!+1}/${out.lines.length} 行`;
  }
  const kind = temporary === '背景' ? '应急背景' : '临时'+temporary;
  const name = out.passageRef || out.ref || out.title;
  return {title:name && name!==kind ? kind+' · '+name : kind, step};
}

function paintInterruption(frame: Snapshot | null) {
  const info = interruptionInfo();
  const strip = $('room-interrupt');
  if (!info && strip.hidden) return;
  strip.hidden = !info;
  document.body.classList.toggle('room-interrupted', !!info);
  const paused = temporary === '背景';
  for (const [id,dir] of [['pg-prev','上'],['pg-next','下']]) {
    const btn = $(id) as HTMLButtonElement;
    btn.disabled = paused;
    btn.title = info ? (paused ? '应急背景中，翻页已锁定' : temporary+' · '+dir+'一页') :
      dir==='上' ? '上一条并播放（Shift+Enter）' : '下一条并播放（Enter）';
    btn.setAttribute('aria-label', btn.title);
  }
  ($('pg-go') as HTMLButtonElement).disabled = !!info;
  ($('room-prev') as HTMLInputElement).disabled = ($('room-next') as HTMLInputElement).disabled = paused;
  if (!info) return;
  strip.querySelector('strong')!.textContent = info.title;
  strip.querySelector('b')!.textContent = info.step || (paused ? '翻页已锁定' : '');
  const label = frameLabel(frame);
  const target = strip.querySelector('span')!;
  target.textContent = target.title = label ? '返回后继续 · '+label : '尚无原画面';
}

function paintEmergencyBtn() {
  const btn = $('room-bg');
  if (!btn) return;
  const on = !!getCurrentOutput()?.emergencyBg;
  btn.classList.toggle('is-on', on);
  btn.setAttribute('aria-pressed', String(on));
  btn.textContent = on ? '退出应急' : '应急背景';
  btn.title = on
    ? '当前正在显示应急背景 · 点击或按 Shift+E 恢复原画面'
    : '一键切出/恢复应急背景（快捷键 Shift+E，右键可自定义）';
}

function paint() {
  syncEvent();
  paintEmergencyBtn();
  const frame=targetFrame();
  const back=$('room-return') as HTMLButtonElement;
  back.disabled=!frame;
  back.textContent=temporary?'返回原画面':'上一画面';
  back.title=frame ? '恢复 '+frameLabel(frame) : '尚无可恢复的画面';
  $('room-normal').hidden=!isOutputBlack()&&!isOutputFrozen();
  paintInterruption(frame);
  if (mode==='prepare') {
    const ev=eventNow(), service=ev?.service;
    const progress=service && servicePreparation(ev.items,(service.noticeFrom && !service.noticeReviewed) as boolean, new Set(), partsForKind(service.kind, service.parts));
    $('room-prep-summary').textContent=progress ?
      '必备环节 '+progress.ready+' / '+progress.required+(progress.pending.has('notice')?' · 通知待核对':'') :
      '当前节目单 '+(ev?.items.length||0)+' 项';
    $('room-plan').textContent=service?'调整本场':'筹备聚会';
  }
  if (!live()) return;
  const guardBtn = $('room-guard') as HTMLButtonElement | null;
  if (guardBtn) {
    const gOn = isReplayGuardOn();
    guardBtn.textContent = gOn ? '防重放中' : '防重放关';
    guardBtn.setAttribute('aria-pressed', String(gOn));
    guardBtn.classList.toggle('is-on', gOn);
  }
  const ev=eventNow(), item=active(), board=$('room-board');
  const allItems = ev?.items || [];
  liveNav?.paint(allItems,item);
  const staged=sharedStandby().id;
  const review = reviewId && staged && allItems.find(it=>it.id===staged);
  if (!review) reviewId='';
  const focus = review || item;

  // 汇总本场环节列表（保持节目单出现顺序），用于现场模式快速切换浏览
  const partsMap = new Map<string, {key: string; label: string; count: number; hasActive: boolean}>();
  for (const it of allItems) {
    const pk = itemPartKey(it);
    if (!pk) continue;
    let entry = partsMap.get(pk);
    if (!entry) {
      const label = pk.startsWith('resp:')
        ? '回应诗歌'
        : partLabel(pk.slice(5), ev?.service?.kind, ev?.service?.parts) || pk.slice(5);
      entry = {key: pk, label, count: 0, hasActive: false};
      partsMap.set(pk, entry);
    }
    entry.count++;
    if (it.id === item?.id) entry.hasActive = true;
  }
  const hasParts = partsMap.size > 1 || (partsMap.size === 1 && allItems.some(it => !itemPartKey(it)));
  const partsBar = $('room-parts');
  const chapters=allItems.flatMap((it,i)=>it.chapterTitle && it.id!=null ? [{
    id:String(it.id),title:it.chapterTitle,position:it.type==='pdf'||it.type==='ppt'?'P'+((it.page??0)+1):'#'+(i+1),
    label:it.chapterTitle+'　·　'+(it.type==='pdf'||it.type==='ppt'?'第 '+((it.page??0)+1)+' 页　':'')+'#'+(i+1)
  }] : []);
  if (browsePart && browsePart !== '__all__' && !partsMap.has(browsePart)) {
    browsePart = null;
  }
  const activePartKey = focus ? itemPartKey(focus) : '';
  const selectedPart = browsePart ?? (activePartKey || '__all__');

  const pSig = JSON.stringify([ev?.id, allItems.length, chapters, [...partsMap.values()].map(p => [p.key, p.label, p.count, p.hasActive]), selectedPart, browsePart]);
  if (partsSig !== pSig) {
    partsSig = pSig;
    partsBar.hidden = !hasParts && !chapters.length;
    if (hasParts) {
      const pills: string[] = [];
      const mkPill = (key: string, label: string, count: number, isActivePart: boolean) => {
        const sel = selectedPart === key;
        const cls = ['room-part-pill', sel ? 'is-selected' : '', isActivePart ? 'is-active-part' : ''].filter(Boolean).join(' ');
        return `<button type="button" class="${cls}" data-part-key="${esc(key)}">${isActivePart ? '<i class="room-live-dot" aria-hidden="true"></i>' : ''}${esc(label)} <span>${count}</span></button>`;
      };
      pills.push(mkPill('__all__', '全部', allItems.length, false));
      for (const p of partsMap.values()) pills.push(mkPill(p.key, p.label, p.count, p.hasActive));
      if (browsePart !== null && activePartKey && browsePart !== activePartKey) {
        pills.push('<button type="button" class="room-part-follow" data-part-follow="1">回到当前</button>');
      }
      partsBar.innerHTML = pills.join('');
    } else {
      partsBar.replaceChildren();
    }
    if(chapters.length) {
      const menu=document.createElement('select');
      menu.id='room-chapters';
      menu.setAttribute('aria-label','节目目录');
      menu.title='只定位，不切换大屏';
      menu.add(new Option('节目目录 · '+chapters.length+' 项',''));
      for(const entry of chapters) menu.add(new Option(entry.label,entry.id));
      menu.onchange=()=>{
        const id=menu.value;
        menu.selectedIndex=0;
        menu.blur();
        if(!id || !live() || ev!==eventNow()) return;
        locateOnBoard(id,true);
      };
      partsBar.prepend(menu);
      if(browsePart==='__all__' && !partsBar.querySelector('[data-part-follow]')) {
        partsBar.insertAdjacentHTML('beforeend','<button type="button" class="room-part-follow" data-part-follow="1">回到当前</button>');
      }
      if(!hasParts) for(const chapter of chapters) {
        const jump=document.createElement('button');
        jump.type='button';
        jump.className='room-part-pill';
        jump.dataset.chapter=chapter.id;
        jump.title=chapter.label+' · 只定位，不切屏';
        jump.innerHTML=esc(chapter.title)+' <span>'+esc(chapter.position)+'</span>';
        partsBar.append(jump);
      }
    }
  }

  const group = selectedPart === '__all__'
    ? allItems
    : allItems.filter(i => itemPartKey(i) === selectedPart);
  const key = selectedPart.startsWith('part:') ? selectedPart.slice(5) : focus?.servicePart;
  const i = group.findIndex(it => it.id === focus?.id);
  const activeIdxAll = item ? allItems.findIndex(it => it.id === item.id) : -1;
  const part = selectedPart === '__all__'
    ? (ev?.name || '全部节目')
    : (partsMap.get(selectedPart)?.label || ev?.name || '节目单');

  // 首尾自动禁用上下页按钮
  const prevBtn = $('room-prev') as HTMLButtonElement;
  const nextBtn = $('room-next') as HTMLButtonElement;
  if (prevBtn) prevBtn.disabled = programStepIndex(allItems,activeIdxAll,-1)<0;
  if (nextBtn) nextBtn.disabled = programStepIndex(allItems,activeIdxAll,1)<0;

  board.classList.toggle('reviewing', !!review);
  $('room-review').hidden = !review;
  const browsingOther = browsePart !== null && activePartKey && browsePart !== activePartKey;
  $('room-context').textContent = (review ? '预选 · ' : browsingOther ? '浏览 · ' : temporary ? '原节目 · ' : '')
    + part + '  ' + (i < 0 ? (group.length + ' 项') : (i + 1) + ' / ' + group.length)
    + (!review && !browsingOther && !temporary && isSermonPart(key) ? (i === group.length - 1 ? ' · 末页锁定' : ' · 翻页笔控制') : '');

  const sig = JSON.stringify([ev?.id, selectedPart, group.map(it => [it.id, it.note || '',it.chapterTitle,skipped(it)])]);
  if (viewKey !== sig) {
    viewKey = sig;
    observer?.disconnect();
    board.replaceChildren();
    board.dataset.part = key || '';
    observer = new IntersectionObserver(entries => {
      for (const entry of entries) if (entry.isIntersecting) {
        const el = entry.target as HTMLElement;
        observer.unobserve(el);
        mountStandbyThumb(el, group[+el.dataset.index!]).catch(() => { el.textContent = '无法预览'; });
      }
    }, { root: board, rootMargin: '150px' });
    group.forEach((it, index) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.dataset.id = it.id as string;
      const text = it.type === 'lyrics' ? String(it.text || '').replace(/^\[[^\]]+\]\s*/, '') : '';
      const typeLbl = roomTypeLabel(it.type || '');
      const note = String(it.note || '').trim();
      const globalIdx = allItems.indexOf(it) + 1;
      if (globalIdx > 0) btn.title = `#${globalIdx} ${it.name || it.title || typeLbl}${note ? ' · 备注：' + note : ''}`;
      btn.innerHTML =
        '<div class="room-card-head">'
          + '<span class="room-card-num">' + String(index + 1).padStart(2, '0') + '</span>'
          + '<span class="room-card-type" data-type="' + esc(it.type) + '">' + esc(typeLbl) + '</span>'
          + '<span class="room-card-title">' + esc(it.chapterTitle?'◆ '+it.chapterTitle:it.name || it.title || typeLbl) + '</span>'
          + '<span class="room-card-badge" aria-hidden="true"></span>'
        + '</div>'
        + (text ? '<div class="room-words">' + esc(text) + '</div>' : '<div class="pg-thumb" data-index="' + index + '"></div>')
        + (note ? '<div class="room-card-note">' + esc(note) + '</div>' : '');
      btn.onclick = e => {
        btn.blur();
        if (eventNow()?.id !== ev!.id) return;
        const target = eventNow()!.items.find(t => t.id === it.id);
        if (!target) return;
        if (reviewId || e.altKey || standbyOnClick()) previewProgram(target.id);
        else activate(target);
      };
      btn.classList.toggle('plan-skipped',skipped(it));
      btn.disabled=skipped(it);
      board.append(btn);
      if (!text) {
        const thumb = btn.querySelector<HTMLElement>('.pg-thumb');
        if (thumb) observer.observe(thumb);
      }
    });
    if (!group.length) board.textContent = '暂无节目，请切到筹备模式添加';
  }
  for (const btn of board.children as HTMLCollectionOf<HTMLButtonElement>) {
    const id = btn.dataset.id || '';
    const isOn = id === item?.id;
    const isQueued = id === staged;
    const isPlayed = !isOn && isItemPlayed(id);
    if (review ? isQueued && !btn.classList.contains('queued') : isOn && !btn.classList.contains('on')) {
      btn.scrollIntoView({ block: 'nearest' });
    }
    btn.classList.toggle('on', isOn);
    btn.classList.toggle('queued', isQueued);
    btn.classList.toggle('is-played', isPlayed);
    const badge = btn.querySelector('.room-card-badge');
    if (badge) {
      badge.textContent = isOn && isQueued ? '在播/预选' : isOn ? '在播' : isQueued ? '预选' : isPlayed ? '已播' : '';
    }
  }
}

function locateOnBoard(id: string, chapter=false) {
  if (!live() || !id) return;
  // 目录只滚动定位，不能把「浏览预选」变回单击直接播放。
  if(chapter) browsePart='__all__';
  else {
    browsePart=null;
    reviewId = id===sharedStandby().id && id!==active()?.id ? id : '';
  }
  paint();
  const board=$('room-board');
  board.querySelectorAll('.pg-taken').forEach(node=>node.classList.remove('pg-taken'));
  const row = board.querySelector<HTMLElement>(`[data-id="${CSS.escape(id)}"]`);
  row?.scrollIntoView({block:'nearest'});
  showCardFeedback(row,'pg-taken');
}

export function initStageRoom(setLock: (locked: boolean, silent: boolean) => void) {
  $('show-clock').insertAdjacentHTML('beforeend',
    '<div id="room-tools"><select aria-label="操作模式" id="room-mode"><option value="manage">管理模式</option><option value="prepare">筹备模式</option><option value="live">现场模式</option></select>'+
    '<button id="room-exit" type="button" hidden title="退出现场模式回到管理模式">退出</button>'+
    '<button id="room-return" disabled>上一画面</button><button id="room-normal" hidden>恢复输出</button>'+
    '<button id="room-clear-sub-top" hidden>清从机字幕</button><button id="room-resend" hidden></button><button id="room-tools-more">应急</button></div>');
  $('show-clock').insertAdjacentHTML('afterend',
    '<div id="room-prep"><strong id="room-prep-summary"></strong><button id="room-plan"></button><button id="room-check">检查并预加载</button><button id="room-go">进入现场</button></div>'+
    '<div id="room-controls"><strong id="room-context"></strong>'+
    '<div class="room-ctrl-group room-ctrl-nav"><button id="room-prev" type="button">‹ 上一页</button><button id="room-next" type="button">下一页 ›</button></div>'+
    '<span class="room-ctrl-sep" aria-hidden="true"></span>'+
    '<div class="room-ctrl-group"><button id="room-reading" type="button">临时经文</button><button id="room-song-open" type="button">临时诗歌</button></div>'+
    '<span class="room-ctrl-sep" aria-hidden="true"></span>'+
    '<div class="room-ctrl-group"><button id="room-guard" type="button" aria-pressed="false" title="开启后已播条目需间隔半秒再点一次才能重播，防止现场误放">防重放关</button><button id="room-clear-sub" type="button">清除字幕</button><button id="room-bg" type="button" title="一键切出/恢复应急背景（快捷键 Shift+E，右键可自定义）">应急背景</button><button id="room-bg-cfg" type="button" title="自定义应急背景（图片 / 视频 / 渐变 / 文字）">⚙</button></div></div>'+
    '<div id="room-parts" role="tablist" aria-label="环节切换" hidden></div>'+
    '<div id="room-interrupt" role="status" hidden><strong></strong><b></b><span></span></div>'+
    '<div id="room-review" hidden><strong>浏览预选 · 点卡片仅预选</strong><span>Ctrl+Enter 播放预选 · 翻页键仍控制当前画面</span><button class="mini-btn">回到当前</button></div>'+
    '<div id="room-progress"><button id="room-directory">节目目录</button><span></span><strong></strong><button id="room-skip" title="仅本次现场模式生效">跳过下一项</button><button hidden id="room-resume"></button></div>'+
    '<div id="room-work"><aside><form><select aria-label="跳页文稿"></select><input aria-label="跳转页码" autocomplete="off"><button>预选</button></form>'+
    '<button id="room-take-page" disabled>确认投放预选页</button><nav aria-label="现场节目目录"></nav></aside><div id="room-board"></div></div>');
  liveNav=initLiveNav(locateOnBoard,paint);
  on('sp:program-transport', request => {
    if (!temporary) return;
    request.handled = true;
    stageInterruptionStep(request.delta);
  });
  on('sp:program-locate', ({id}) => locateOnBoard(id));
  $('room-parts').addEventListener('click', e => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('button');
    if (!btn) return;
    btn.blur();
    if(btn.dataset.chapter) {
      locateOnBoard(btn.dataset.chapter,true);
      return;
    }
    if (btn.dataset.partFollow) {
      browsePart = null;
      reviewId = '';
    } else if (btn.dataset.partKey) {
      browsePart = btn.dataset.partKey;
    }
    paint();
    const row = $('room-board').querySelector<HTMLElement>('.on');
    if (row && !browsePart) row.scrollIntoView({ block: 'nearest' });
  });
  $('room-review').querySelector('button')!.onclick = e => {
    (e.currentTarget as HTMLElement).blur();
    reviewId='';
    browsePart=null;
    paint();
    const row=$('room-board').querySelector<HTMLElement>('.on');
    row?.scrollIntoView({block:'nearest'});
    showCardFeedback(row,'pg-taken');
  };
  function change(next: string) {
    mode=next;
    ($('room-mode') as HTMLInputElement).value=mode;
    $('room-exit').hidden=!live();
    document.body.classList.toggle('room-live',live());
    document.body.classList.toggle('room-prepare',mode==='prepare');
    paintMode();
    if (live()) {
      lockOwned=!document.body.classList.contains('live-locked');
      if (lockOwned) setLock(true,true);
      guardOwned=!isReplayGuardOn();
      if (guardOwned) setReplayGuard(true,true);
      browsePart=null;
      partsSig='';
      clearProgramFilter();
      toast('现场模式 · 已上锁并开启防重放（已播条目需间隔半秒再点一次重播）', 3600);
    } else {
      if (lockOwned && document.body.classList.contains('live-locked')) setLock(false,true);
      lockOwned=false;
      if (guardOwned && isReplayGuardOn()) setReplayGuard(false,true);
      guardOwned=false;
      observer?.disconnect();
      viewKey=reviewId=partsSig='';
      liveNav?.reset();
      browsePart=null;
      $('room-parts').hidden=true;
      $('room-parts').replaceChildren();
      $('room-review').hidden=true;
      $('room-board').classList.remove('reviewing');
      $('room-board').replaceChildren();
      $('panel-program').classList.remove('room-expanded');
    }
    paint();
    paintLink();
  }
  $('room-mode').onchange=e=>{(e.target as HTMLElement).blur();change((e.target as HTMLInputElement).value);};
  $('room-exit').onclick=e=>{(e.currentTarget as HTMLElement).blur();change('manage');};
  $('room-plan').onclick=()=>$(eventNow()?.service?'service-edit':'service-new')?.click();
  $('room-check').onclick=async()=>{
    try { await (await import('./preshow-check.js')).runPreShowCheck(true); }
    catch(err) {toast('检查失败 · '+(err as Error).message);}
  };
  $('room-go').onclick=()=>change('live');
  $('room-tools-more').onclick=e=>{
    (e.target as HTMLElement).blur();
    $('panel-program').classList.toggle('room-expanded');
  };
  $('room-return').onclick=e=>{
    (e.target as HTMLElement).blur();
    if (e.detail > 1) return;
    restore().catch(err=>toast((err as Error).message));
  };
  $('room-normal').onclick=()=>document.dispatchEvent(new CustomEvent('sp:restore-output-view'));
  $('room-resend').onclick=resendStage;
  $('room-reading').onclick=()=>$('btn-bible-quick').click();
  $('room-song-open').onclick=pickSong;
  $('room-guard').onclick=e=>{
    (e.currentTarget as HTMLElement).blur();
    guardOwned=false;
    toggleReplayGuard();
    paint();
  };
  document.addEventListener('sp:replay-guard-changed',()=>{if (live()) paint();});
  $('room-clear-sub').onclick=e=>{(e.target as HTMLElement).blur();triggerClearSub();};
  $('room-clear-sub-top').onclick=e=>{(e.target as HTMLElement).blur();triggerClearSub();};
  $('room-bg').onclick=e=>{
    (e.target as HTMLElement).blur();
    toggleEmergencyBg();
  };
  $('room-bg').oncontextmenu=e=>{
    e.preventDefault();
    openEmergencyBgEditor();
  };
  $('room-bg-cfg').onclick=e=>{
    (e.target as HTMLElement).blur();
    openEmergencyBgEditor();
  };
  for (const [id,dir] of [['room-prev',-1],['room-next',1]] as const) {
    $(id).onclick=e=>{(e.target as HTMLElement).blur(); programStep(dir);};
  }
  on('sp:leaving-video',out=>{if(current?.out.kind==='video') current.out=out!;});
  on('sp:output-changed',record);
  on('sp:output-changed',paintEmergencyBtn);
  on('sp:caption-readiness',paintLink);
  document.addEventListener('sp:temporary-reading',()=>{if ($('panel-program').classList.contains('active')) pin('经文');});
  document.addEventListener('sp:program-activated',e=>{
    syncEvent();
    if (current && e.detail.type!=='audio') {
      current.item=active();
      pinned=null;
      temporary='';
    }
    if (e.detail.type!=='audio' && browsePart && browsePart!=='__all__') {
      const act = active();
      if (act && itemPartKey(act) !== browsePart) browsePart = null;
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
