import { emit, invoke, listen, lsGet, lsSet, toast } from './util.js';
import { on } from './sp-bus.js';
import { mixer } from './stage-bus.js';

// 只向提词窗定向发送文字，不发送播放指令、媒体地址或整个预监快照。
export function cue(state, source, note) {
  const preview = source === 'preview';
  const p = preview ? state.preview : state.program;
  const label = preview ? '预监' : '直播';
  if (source === 'note') return {label:'提示', current:note, next:''};
  if (['black','clear'].includes(p.kind)) return {label:'', current:'', next:''};
  const lines = Array.isArray(p.lines) ? p.lines : [];
  const line = i => String(lines[i]?.text ?? lines[i] ?? '');
  const i = Math.max(0, p.active | 0);
  const title = p.title || p.ref || p.name || '';
  const current = lines.length ? line(i) : p.body || title || (p.kind === 'video' ? '视频播放' : '');
  return {label:label + (title && title !== current ? ' · ' + title : ''),
    current, next:lines.length ? line(i+1) : p.subtitle || p.sub || ''};
}

export function initScreens() {
  const el = id => document.getElementById(id);
  const monitor = el('prompt-monitor');
  const source = el('prompt-source');
  const note = el('prompt-note');
  let open = false, seq = Date.now() * 1000;
  function push() {
    if (!open) return;
    const payload = {...cue(mixer,source.value,note.value), black:mixer.black,
      resolution:el('resolution-prompt').value, seq:++seq, sent:Date.now()};
    window.__TAURI__.event.emitTo('prompt','prompt:set',payload).catch(() => {
      el('stats-prompt').textContent = '提词发送失败，请检查窗口';
    });
  }
  for (const role of ['live','prompt']) {
    const select = el('resolution-' + role);
    for (const [value,label] of Object.entries({auto:'跟随显示器', hd:'1280×720', full:'1920×1080', uhd:'3840×2160'}))
      select.add(new Option(label,value));
    select.value = lsGet('sp.screen.' + role,'auto');
    select.onchange = () => {
      lsSet('sp.screen.' + role,select.value);
      if (role === 'live') emit('output:config',{resolution:select.value}).catch(() => {});
      else push();
    };
    listen((role === 'live' ? 'output' : 'prompt') + ':closed', () => {
      if (role === 'prompt') open = false;
      el('stats-' + role).textContent = '未连接';
    }).catch(() => {});
  }
  on('sp:screen-change',push);
  listen('prompt:ready', () => { open = true; push(); })
    .then(() => emit('prompt:probe',{})).catch(() => {});
  listen('screen:stats', ({payload:p}) => {
    if (!['live','prompt'].includes(p.role)) return;
    el('stats-' + p.role).textContent = [
      p.backend, p.width + '×' + p.height, p.fps + ' fps',
      p.video || p.missed ? '视频 ' + p.video + ' fps，跳过 ' + p.missed + ' 帧' : '',
      p.frameMs != null ? '帧延迟 ' + p.frameMs + ' ms' : '',
      p.latency != null ? '指令延迟 ' + p.latency + ' ms' : '', p.reduced ? '已降级' : '',
    ].filter(Boolean).join(' · ');
  }).catch(() => {});
  source.onchange = () => { note.hidden = source.value !== 'note'; push(); };
  note.oninput = push;
  el('prompt-open').onclick = async () => {
    if (!monitor.value) return toast('请先选择提词显示器');
    if (monitor.value === el('sel-monitor').value) return toast('请为提词屏选择不同的显示器');
    try {
      await invoke('set_prompt_window',{monitorIndex:Number(monitor.value)});
      open = true;
      push();
    } catch (err) { toast('提词屏打开失败：' + err); }
  };
  el('prompt-close').onclick = () => invoke('set_prompt_window',{monitorIndex:null})
    .catch(err => toast('提词屏关闭失败：' + err));
  return monitors => {
    const previous = monitor.value;
    monitor.replaceChildren(new Option('选择显示器',''));
    for (const m of monitors) monitor.add(new Option(
      `${m.index+1}. ${m.name} ${m.width}×${m.height}`, String(m.index)));
    if (monitors.some(m => String(m.index) === previous)) monitor.value = previous;
  };
}
