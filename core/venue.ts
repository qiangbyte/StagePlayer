export interface Monitor {x?: number; y?: number; scale_factor?: number; index: number; name: string; width: number; height: number; is_primary: boolean}
interface Preset {
  name: string; monitor: number | null; monitorSig: ReturnType<typeof monitorSigOf>;
  fit: import('./render.js').Fit; aspect: number; topmost: boolean;
  deviceName: string | null; dockMonitor: boolean;
}
// 场地方案：把「输出显示器 / 画面适配 / 输出宽高比 / 置顶 / 声卡 / 音频浮窗停靠」
// 打包成命名方案，换场地一键切换。全部落回各设置自己的存储键，应用走既有机制。

import { invoke, lsGet, lsSet, toast } from './util.js';
import { pushFitMode, setOutputAspect } from './output-main.js';

const LS_PRESETS = 'sp.venue.presets';
const LS_ACTIVE = 'sp.venue.active';

const $ = <K extends string>(id: K) => document.getElementById(id) as
  K extends 'sel-fit' | 'sel-venue' ? HTMLSelectElement : K extends 'chk-topmost' | 'venue-name' ? HTMLInputElement : HTMLButtonElement;
const escAttr = (s: string) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

function loadPresets(): Preset[] {
  const v = lsGet(LS_PRESETS, []);
  return Array.isArray(v) ? v : [];
}

function savePresets(list: Preset[]) {
  lsSet(LS_PRESETS, list);
}

/** 提取显示器稳定特征，避免插拔副屏后序号漂移导致投错屏 */
export function monitorSigOf(m: Monitor | undefined) {
  if (!m) return null;
  return {
    name: String(m.name || ''),
    width: Number(m.width) || 0,
    height: Number(m.height) || 0,
    isPrimary: !!m.is_primary,
  };
}

/** 解析投屏目标：显式指定 → 只要有扩展屏就优先扩展屏（多扩展屏按上次特征匹配）→ 无扩展屏时回退主屏 */
export function resolveTargetMonitor(monitors: Monitor[], preferred: number | null | undefined = undefined) {
  if (!Array.isArray(monitors) || !monitors.length) return null;
  if (preferred !== undefined && preferred !== null) {
    if (monitors.some((m) => m.index === preferred)) return preferred;
  }
  const exts = monitors.filter((m) => !m.is_primary);
  const sig = lsGet('sp.output.monitorSig', null) as ReturnType<typeof monitorSigOf>;

  // 存在扩展屏时：一律优先投扩展屏，避免之前在「复制/单屏」下存过主屏导致切扩展后仍投到主屏
  if (exts.length) {
    if (sig && typeof sig === 'object' && !sig.isPrimary) {
      const exact = exts.find((m) =>
        (sig.name || '') === (m.name || '')
        && Number(sig.width) === Number(m.width)
        && Number(sig.height) === Number(m.height)
      );
      if (exact) return exact.index;
      if (sig.name) {
        const byName = exts.find((m) => m.name === sig.name);
        if (byName) return byName.index;
      }
      if (sig.width && sig.height) {
        const bySize = exts.find((m) =>
          Number(m.width) === Number(sig.width)
          && Number(m.height) === Number(sig.height)
        );
        if (bySize) return bySize.index;
      }
    }
    const leg = lsGet('sp.output.monitor', null) as number | null;
    if (leg !== null && exts.some((m) => m.index === leg)) return leg;
    return exts[0].index;
  }

  return monitors[0].index;
}

/** 从当前各设置键抓一份快照 */
function snapshotCurrent(name: string): Preset {
  return {
    name: String(name || '').trim() || `场地 ${loadPresets().length + 1}`,
    monitor: lsGet('sp.output.monitor', null) as number | null,
    monitorSig: lsGet('sp.output.monitorSig', null) as ReturnType<typeof monitorSigOf>,
    fit: lsGet('sp.output.fit', 'contain') as import('./render.js').Fit,
    aspect: Number(lsGet('sp.output.aspect', 0)) || 0,
    topmost: !!lsGet('sp.output.topmost', false),
    deviceName: lsGet('sp.audio.deviceName', null) as string | null,
    dockMonitor: !!lsGet('sp.audio.dock.monitor', false),
  };
}

/** 应用方案：写回各键并走既有生效路径（适配推送 / 声卡切换事件 / 置顶命令）。
 *  输出窗口不自动开——投屏仍用「投屏到所选显示器并全屏」按钮 */
async function applyPreset(p: Preset) {
  if (!p) return;
  if (p.monitorSig && typeof p.monitorSig === 'object') lsSet('sp.output.monitorSig', p.monitorSig);
  if (p.monitor != null) lsSet('sp.output.monitor', p.monitor);
  if (p.monitorSig && typeof p.monitorSig === 'object') {
    try {
      const monitors = await invoke('list_monitors');
      const matched = resolveTargetMonitor(monitors);
      if (matched !== null) lsSet('sp.output.monitor', matched);
    } catch { /* ignore */ }
  }
  lsSet('sp.output.fit', p.fit || 'contain');
  lsSet('sp.output.topmost', !!p.topmost);
  lsSet('sp.audio.deviceName', p.deviceName || null);
  lsSet('sp.audio.device', null);
  lsSet('sp.audio.dock.monitor', !!p.dockMonitor);
  pushFitMode(p.fit || 'contain');
  setOutputAspect(Number(p.aspect) || 0);
  try { await invoke('set_output_always_on_top', { onTop: !!p.topmost }); } catch { /* ignore */ }
  document.dispatchEvent(new CustomEvent('sp:audio-device-changed'));
  lsSet(LS_ACTIVE, p.name);
  // 同步设置面板上的控件（声卡/显示器下拉在下次打开设置时刷新）
  const fit = $('sel-fit');
  if (fit) fit.value = p.fit || 'contain';
  const chk = $('chk-topmost');
  if (chk) chk.checked = !!p.topmost;
  toast(`已应用场地方案「${p.name}」· 按 F 或点「全屏输出」投到该屏`, 3600);
  document.dispatchEvent(new CustomEvent('sp:venue-applied', { detail: { name: p.name } }));
}

function repaint() {
  const sel = $('sel-venue');
  if (!sel) return;
  const list = loadPresets();
  const active = lsGet(LS_ACTIVE, '');
  sel.innerHTML = list.length
    ? list.map((p) => `<option value="${escAttr(p.name)}">${escAttr(p.name)}${p.name === active ? '（当前）' : ''}</option>`).join('')
    : '<option value="">还没有保存的方案</option>';
}

export function initVenue() {
  const sel = $('sel-venue');
  if (!sel) return;
  repaint();

  $('btn-venue-save')?.addEventListener('click', () => {
    const list = loadPresets();
    const name = $('venue-name')?.value || sel.value;
    const snap = snapshotCurrent(name);
    const i = list.findIndex((p) => p.name === snap.name);
    if (i >= 0) list[i] = snap;
    else list.push(snap);
    savePresets(list);
    lsSet(LS_ACTIVE, snap.name);
    if ($('venue-name')) $('venue-name').value = '';
    repaint();
    toast(`场地方案「${snap.name}」已保存`);
  });

  $('btn-venue-apply')?.addEventListener('click', () => {
    const p = loadPresets().find((x) => x.name === sel.value);
    if (!p) return toast('请先选择一个方案');
    applyPreset(p);
  });

  $('btn-venue-del')?.addEventListener('click', () => {
    const name = sel.value;
    const list = loadPresets();
    const i = list.findIndex((p) => p.name === name);
    if (i < 0) return toast('请先选择要删除的方案');
    list.splice(i, 1);
    savePresets(list);
    if (lsGet(LS_ACTIVE, '') === name) lsSet(LS_ACTIVE, '');
    repaint();
    toast(`方案「${name}」已删除`);
  });
}
