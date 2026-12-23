// 主控偏好配置一键导出 / 导入（用于彩排机 ⇄ 现场机快速迁移设置，严格不含 AI 密钥与本地媒体路径）
import { invoke, pickFiles, toast } from './util.js';
import { commitCacheGroup, flushStore } from './store-sync.js';
import { uiConfirm } from './ui-dialog.js';

const FORMAT = 'stageplayer-prefs';
const VERSION = 1;

const ALLOWED_EXACT = new Set([
  'sp.venue.active',
  'sp.venue.presets',
  'sp.output.aspect',
  'sp.output.fit',
  'sp.output.topmost',
  'sp.output.transition',
  'sp.notice.pos',
  'sp.notice.size',
  'sp.countdown.cfg',
  'sp.lshow.style',
  'sp.lyrics.style',
  'sp.lyrics.subStyle',
  'sp.lyrics.subLines',
  'sp.lyrics.cardZoom',
  'sp.lyrics.standbyOnClick',
  'sp.bible.version',
  'sp.bible.version2',
  'sp.pptx.pageLines',
  'sp.pptx.theme',
  'sp.ppt.rasterTips',
  'sp.score.pageLines',
  'sp.score.template',
  'sp.songdb.lang',
  'sp.audio.autoPush',
  'sp.audio.bgOnly',
  'sp.audio.loopMode',
  'sp.audio.volume',
  'sp.pg.audioMode',
  'sp.pg.splitAv',
  'sp.program.standbyOnClick',
  'sp.program.view',
  'sp.program.zoom',
  'sp.shows.autoMeasure',
  'sp.shows.preload',
  'sp.service.templates',
  'sp.transcribe.lang',
  'sp.transcribe.preset',
  'sp.transcribe.prompt',
  'sp.transcribe.promptLibrary',
  'sp.transcribe.sumMode',
  'sp.transcribe.textMode',
  'sp.transcribe.viewerFont',
  'sp.spl.config',
  'sp.captions.on',
]);

const ALLOWED_PREFIXES = ['sp.ui.', 'sp.screen.'];

export function isTransferablePrefKey(key: string): boolean {
  if (!key || key.startsWith('sp.__')) return false;
  if (ALLOWED_EXACT.has(key)) return true;
  return ALLOWED_PREFIXES.some((p) => key.startsWith(p));
}

export function collectPrefsSnapshot(): Record<string, string> {
  const prefs: Record<string, string> = {};
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (!k || !isTransferablePrefKey(k)) continue;
    const v = localStorage.getItem(k);
    if (v !== null) prefs[k] = v;
  }
  return prefs;
}

export function extractValidPrefs(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object') throw new Error('配置文件格式无效');
  const obj = raw as { format?: unknown; prefs?: unknown };
  if (obj.format !== FORMAT || !obj.prefs || typeof obj.prefs !== 'object' || Array.isArray(obj.prefs)) {
    throw new Error('不是毅步到位导出的偏好配置文件');
  }
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj.prefs as Record<string, unknown>)) {
    if (isTransferablePrefKey(k) && typeof v === 'string') {
      clean[k] = v;
    }
  }
  return clean;
}

function dateStamp() {
  const d = new Date();
  return [
    d.getFullYear(),
    String(d.getMonth() + 1).padStart(2, '0'),
    String(d.getDate()).padStart(2, '0'),
  ].join('');
}

async function exportPrefs() {
  const status = document.getElementById('prefs-io-status');
  try {
    const prefs = collectPrefsSnapshot();
    const count = Object.keys(prefs).length;
    if (!count) {
      toast('当前还没有可导出的自定义偏好设置');
      return;
    }
    const dest = await invoke('pick_save_path', {
      defaultName: `毅步到位-偏好配置-${dateStamp()}.json`,
      extensions: ['json'],
    });
    if (!dest) return;
    const payload = {
      format: FORMAT,
      version: VERSION,
      exportedAt: Date.now(),
      prefs,
    };
    await invoke('write_text_file', {
      path: dest,
      text: JSON.stringify(payload, null, 2),
    });
    if (status) status.textContent = `已导出 ${count} 项偏好配置（不含 AI 密钥与演出文件）`;
    toast(`已导出 ${count} 项偏好配置`, 2600);
  } catch (err) {
    const msg = '导出失败：' + ((err as Error)?.message || err);
    if (status) status.textContent = msg;
    toast(msg, 4000);
  }
}

async function importPrefs() {
  const status = document.getElementById('prefs-io-status');
  if (document.body.classList.contains('live-locked')) {
    toast('现场锁定中，请先解锁再导入偏好配置');
    return;
  }
  try {
    const files = await pickFiles(['json'], '导入偏好配置');
    if (files.length > 1) throw new Error('请选择一个配置文件');
    const path = files[0];
    if (!path) return;
    const text = await invoke('read_show_file', { path });
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error('JSON 解析失败，文件可能已损坏');
    }
    const prefs = extractValidPrefs(parsed);
    const keys = Object.keys(prefs);
    if (!keys.length) {
      throw new Error('文件中没有可导入的有效偏好项');
    }
    const ok = await uiConfirm(
      `即将导入 ${keys.length} 项偏好配置（主题、歌词样式、场地方案、功能开关、提示词模板等）。\n\n不会影响节目单、歌库、媒体素材或本机 AI 密钥。导入后需要刷新界面生效，是否继续？`,
      { title: '导入偏好配置', okText: '导入并刷新' },
    );
    if (!ok) return;
    if (!commitCacheGroup('prefs-io', () => prefs, false)) throw new Error('本机缓存写入失败');
    const saved = await flushStore({ drain: true });
    if (status) status.textContent = `已导入 ${keys.length} 项偏好配置`;
    if (!saved) {
      toast('偏好已写入缓存，磁盘保存失败，请稍后重试', 3000);
      return;
    }
    location.reload();
  } catch (err) {
    const msg = '导入失败：' + ((err as Error)?.message || err);
    if (status) status.textContent = msg;
    toast(msg, 4500);
  }
}

export function initPrefsIo() {
  document.getElementById('btn-prefs-export')?.addEventListener('click', () => { void exportPrefs(); });
  document.getElementById('btn-prefs-import')?.addEventListener('click', () => { void importPrefs(); });
}
