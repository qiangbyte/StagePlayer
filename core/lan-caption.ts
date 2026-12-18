import type { Picture } from './stage.js';
type CaptionPage = Picture<'lyricshow'>;
type CaptionState = Exclude<keyof typeof labels, 'offline' | 'pending' | 'waiting' | 'late'>;
interface CaptionReport {
  seq: number; state: CaptionState; open: boolean; lines: string[]; section: string;
  layout: string; font: string; color: string; scale: number; spacing: number;
  bottom: number; boxed: boolean;
}
type Peer = CaptionReport & {at: number};
export interface CaptionEvent {client: number; report: CaptionReport | null}
// 只回传主控下发、从机已应用的这一页。暂停和本地接管时不读取本地节目的文字。
import { renderLyricShowInto } from './lyrics-show-render.js';
import { emitBus } from './sp-bus.js';

export function captionPacket(seq: number, state: CaptionState, open: boolean, page?: CaptionPage | null): string {
  const sec = page?.sections?.[page.secOf?.[page.active!]!];
  const style = page?.style || {};
  const lines = state === 'live' && sec ? (page!.lines! as string[]).slice(sec.start, sec.end) : [];
  if (state === 'live' && !lines.some(t => t.trim())) state = 'empty';
  const report: CaptionReport = {
    seq, state, open, lines, section: sec?.type || 'verse',
    layout: style.chromaLayout || 'pair', font: style.font || 'fzchs',
    color: style.textColor || '#ffffff', scale: +style.scale! || 1,
    spacing: +style.letterSpacing! || 0, bottom: style.chromaBottom ?? 4.5, boxed: !!style.chromaBox,
  };
  const packet = 'caption:' + JSON.stringify(report);
  if (lines.length > 64 || new TextEncoder().encode(packet).length > 16384) {
    return captionPacket(seq, 'large', open);
  }
  return packet;
}

const labels = {
  live:'跟随中', empty:'空绿幕', black:'主控黑屏', clear:'已清字', paused:'暂停跟随',
  mirror:'镜像模式', frozen:'从机冻结', local:'本地接管', large:'本页过长，无法回传',
  waiting:'等待回传', late:'回传超时', pending:'等待当前页', offline:'等待连接',
};
const peers = new Map<number, Peer>();
const $ = (id: string) => document.getElementById(id)!;
let running = false, clients = 0, expected = 0, selected = 0, timer: number | null | undefined;
let lastFrame = '';
let zoomOpen = false;

export function monitorHost(active: boolean, count: number, seq: number) {
  running = active;
  clients = active ? count : 0;
  expected = seq;
  if (!clients) {
    peers.clear();
    selected = 0;
    clearInterval(timer!);
    timer = null;
  } else if (!timer) {
    timer = setInterval(paint, 1000);
  }
  paint();
}

export function receiveCaption({client,report}: CaptionEvent) {
  if (!running || !clients || !Number.isSafeInteger(client)) return;
  if (!report) peers.delete(client);
  else if (Object.hasOwn(labels, report.state)) {
    if (report.seq < (peers.get(client)?.seq || 0)) return;
    peers.set(client, {...report, at:Date.now()});
  }
  paint();
}

function status(r?: Peer): keyof typeof labels {
  if (!clients) return 'offline';
  if (!r) return 'waiting';
  if (Date.now() - r.at > 12000) return 'late';
  if (['paused','mirror','local','frozen'].includes(r.state)) return r.state;
  return r.seq === expected ? r.state : 'pending';
}

let lastReadiness = '', pendingRefresh: number | null | undefined;
export function captionReadiness() {
  const ready = [...peers.values()].filter(r=>r.open && ['live','empty','clear'].includes(status(r))).length;
  return {running, clients, ready};
}

export function checkCaptionLink(): {level: 'warn' | 'ok'; title: string; detail: string} {
  const waiting = '需要直播字幕时，请在从机选择绿幕字幕并连接主控。';
  if (!running || !clients) return {level:'warn',title:running ? '未连接从机' : '主控同步未启用',detail:waiting};
  const entries = [...peers];
  const {ready} = captionReadiness();
  const details = entries.map(([id,r])=>'从机 '+id+' · '+labels[status(r)]+(r.open?'':' · 未投屏'));
  if (clients>entries.length) details.push((clients-entries.length)+' 台尚未回传，请检查版本及连接');
  return {level:ready && ready===clients ? 'ok':'warn',
    title:'从机字幕 · '+ready+' 台已跟随并打开输出窗', detail:details.join('，')};
}

function notifyReadiness() {
  clearTimeout(pendingRefresh!);
  pendingRefresh = null;
  const readiness = JSON.stringify(captionReadiness());
  if (readiness !== lastReadiness) {
    lastReadiness = readiness;
    emitBus('sp:caption-readiness');
  }
}

function paint() {
  // 正常翻页会短暂等待回传。只延后流程栏的警示，预览和自检始终读当前状态。
  if ([...peers.values()].some(r=>status(r)==='pending')) {
    pendingRefresh ??= setTimeout(notifyReadiness, 350);
  } else notifyReadiness();
  const panel = $('lan-return');
  if (!panel) return;
  panel.classList.toggle('hidden', !running);
  if (!peers.has(selected)) selected = peers.keys().next().value || 0;
  const picker = $('lan-return-peer') as HTMLSelectElement;
  const options = [...peers.keys()].join(',');
  if (picker.dataset.ids !== options) {
    picker.dataset.ids = options;
    picker.replaceChildren(...[...peers.keys()].map(id => new Option('从机 '+id, String(id))));
    picker.onchange = () => { selected = +picker.value; paint(); };
    picker.value = String(selected);
    picker.hidden = peers.size < 2;
  }
  const r = peers.get(selected);
  const state = status(r);
  const show = state === 'live';
  const info = $('lan-return-state');
  info.textContent = labels[state] + (r && !r.open ? ' · 未投屏' : '');
  info.classList.toggle('ready', !!r?.open && (show || state === 'empty' || state === 'clear'));
  const stage = $('lan-return-stage');
  const zoom = $('lan-return-zoom');
  const full = $('lan-return-full');
  if (!zoom.ontoggle) {
    zoom.ontoggle = event => {
      zoomOpen = event.newState === 'open';
      if (zoomOpen) {
        const current = peers.get(selected);
        if (status(current) === 'live') renderFrame(full, current!);
      } else {
        full.replaceChildren();
      }
    };
  }
  $('lan-zoom-status').textContent = '从机 '+selected+' · 字幕预览 · '+info.textContent;
  // 翻页回传途中清掉上一页，保留原高度，避免下方操作按钮跳动。
  if (state !== 'pending') stage.parentElement!.hidden = !show;
  stage.hidden = !show;
  if (!show) {
    if (lastFrame) stage.replaceChildren();
    if (zoomOpen) {
      full.replaceChildren();
      if (state !== 'pending') zoom.hidePopover();
    }
    lastFrame = '';
    return;
  }
  const {at, ...frame} = r!;
  const key = JSON.stringify(frame);
  if (key === lastFrame) return;
  lastFrame = key;
  renderFrame(stage, r!);
  if (zoomOpen) renderFrame(full, r!);
}

function renderFrame(stage: HTMLElement, r: Peer) {
  const lines = r.lines;
  stage.replaceChildren();
  renderLyricShowInto(stage, {
    kind:'lyricshow', view:'page', active:0, lines, secOf:lines.map(()=>0),
    sections:[{type:r.section, start:0, end:lines.length}],
    bg:{mode:'chroma',color:'#00b140'},
    style:{scale:r.scale, font:r.font, letterSpacing:r.spacing, textColor:r.color,
      chromaBox:r.boxed, chromaBottom:r.bottom, chromaLayout:r.layout, anim:'none', showLabel:false},
  });
}
