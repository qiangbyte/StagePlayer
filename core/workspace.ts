interface ProgramSource {
  current: typeof import('./program.js').getCurrentProgramEvent;
  reveal: typeof import('./program.js').revealProgramItem;
  blocked(): boolean;
}
export interface Workspace {active: string; rail: boolean; sidebar: boolean; preview: boolean; outputOpen: boolean; liveLocked: boolean; menuOpen?: boolean; black?: boolean; frozen?: boolean}
export interface ConsoleActions {
  navigate(id: string): void; entries(): {id: string; label: string; note: string}[];
  locate(id: string): void; add(kind: 'mixed' | 'blank' | 'song' | 'songset'): void; canOpenFinder(): boolean;
}
import { emitBus } from './sp-bus.js';
import { lsGet, lsSet } from './util.js';

const $ = (id: string) => document.getElementById(id)!;
let hasConsole = false;

// 从源码直接启动或组件加载失败时，保留 index.html 中的原生导航。
export let workspace: Workspace = { active: 'program', rail: true, sidebar: true, preview: true, outputOpen: false, liveLocked: false };
let programSource: ProgramSource;
export function bindProgramSource(current: ProgramSource['current'], reveal: ProgramSource['reveal'], blocked: ProgramSource['blocked']) {
  programSource = {current, reveal, blocked};
  if (!hasConsole) {
    document.querySelectorAll<HTMLElement>('.tab').forEach(tab => {
      tab.addEventListener('click', () => switchModule(tab.dataset.module!));
    });
  }
}

// 组件只能通过这些操作访问节目单，保持播放、现场锁与素材管理的原有边界。
const actions: ConsoleActions = {
  navigate: switchModule,
  canOpenFinder: () => !!programSource && !programSource.blocked() && !document.querySelector<HTMLElement>('dialog[open]'),
  entries() {
    return (programSource?.current()?.items || []).map(item => ({
      id: item.id as string, label: item.name || item.title || '未命名节目', note: item.note as string || '',
    }));
  },
  locate(id) {
    if (!programSource?.current()?.items?.some(item => item.id === id)) return;
    if (workspace.active !== 'program') switchModule('program');
    programSource.reveal(id);
  },
  add(kind) {
    $('pg-add-' + kind)?.click();
  },
};

export async function initWorkspace() {
  try {
    const { mountConsole } = await import('../generated/console.js');
    workspace = mountConsole(!!lsGet('sp.ui.wideNav', false), value => lsSet('sp.ui.wideNav', value), actions);
    hasConsole = true;
  } catch (error) {
    console.warn('[workspace] 使用原生导航', error);
  }
}

export const MODULES: Record<string, {listTitle: string; importEv?: string; noClear?: boolean}> = {
  audio: { listTitle: '目录', importEv: 'sp:import-audio' },
  video: { listTitle: '目录', importEv: 'sp:import-video' },
  ppt: { listTitle: '文稿库', importEv: 'sp:import-ppt' },
  pdf: { listTitle: '目录 · 文档', importEv: 'sp:import-pdf' },
  program: { listTitle: '演出列表' },
  lyrics: { listTitle: '歌词库', importEv: 'sp:import-lyrics', noClear: true },
  spl: { listTitle: '声压测量' },
  talk: { listTitle: '讲话记录', noClear: true },
  transcribe: { listTitle: '转写记录', noClear: true },
};

const SIDEBAR_MAP: Record<string,string> = {
  audio: 'audio-list-wrap',
  video: 'video-list-wrap',
  ppt: 'ppt-docs-wrap',
  pdf: 'pdf-docs-wrap',
  program: 'program-events-wrap',
  lyrics: 'lyrics-list-wrap',
  talk: 'talk-list-wrap',
  transcribe: 'tr-list-wrap',
};

/** 其它模块（如圣经快插）读取当前页签 */
export function getActiveModule() {
  return workspace.active;
}

export const MODULE_NAMES: Record<string,string> = {
  program: '节目单',
  lyrics: '歌词投屏',
  audio: '音频库',
  video: '视频库',
  ppt: '演示文稿',
  pdf: '演示文稿',
  spl: '声压测量',
  talk: '讲话记录',
  transcribe: '录音转写',
};

const AUTO_WIDE_MODULES = new Set(['spl', 'transcribe']);
let previewUserCollapsed = !!lsGet('sp.ui.previewCollapsed', false);

function applyPreviewCollapsed(collapsed: boolean) {
  const app = $('app');
  const btn = $('preview-toggle') as HTMLButtonElement;
  if (!app || !btn) return;
  workspace.preview = !collapsed;
  app.classList.toggle('preview-collapsed', !!collapsed);
  btn.textContent = collapsed ? '◂' : '▸';
  btn.title = collapsed ? '展开右侧栏（输出预览 / 演出备忘）' : '收起右侧栏（腾出更多空间）';
}

export function switchModule(m: string) {
  if (m === 'pdf') m = 'ppt';
  if (!Object.hasOwn(MODULES, m)) return;
  workspace.active = m;
  if (!hasConsole) document.querySelectorAll<HTMLElement>('.tab').forEach((t) => t.classList.toggle('active', t.dataset.module === m));
  document.querySelectorAll<HTMLElement>('.panel').forEach((p) => p.classList.toggle('active', p.dataset.module === m));
  document.querySelectorAll<HTMLElement>('#sidebar .file-list-wrap').forEach((w) => (w.style.display = 'none'));
  const hasSidebar = !!SIDEBAR_MAP[m];
  $('app')?.classList.toggle('no-sidebar', !hasSidebar);
  const wrap = hasSidebar ? document.getElementById(SIDEBAR_MAP[m]) : null;
  if (wrap) wrap.style.display = 'flex';
  const showIO = !!MODULES[m].importEv;
  $('btn-import').style.display = showIO ? '' : 'none';
  $('btn-clear').style.display = showIO && !MODULES[m].noClear ? '' : 'none';
  $('list-title').textContent = MODULES[m].listTitle;
  const modBadge = $('topbar-mod-badge');
  if (!hasConsole && modBadge) modBadge.textContent = MODULE_NAMES[m] || m;
  // 声压 / 转写等宽屏工具页自动轻收起右侧预览栏；切回演播模块自动恢复用户偏好
  applyPreviewCollapsed(AUTO_WIDE_MODULES.has(m) ? true : previewUserCollapsed);
  emitBus('sp:module-change', m);
}

document.addEventListener('sp:switch-module', (e) => {
  if (e.detail && MODULES[e.detail]) switchModule(e.detail);
});

/** 右侧「输出预览 + 演出备忘」栏、左侧模块导航、左侧列表栏与顶部计时器均可折叠；状态会记住 */
export function initPreviewCollapse() {
  const app = $('app');
  const btn = $('preview-toggle') as HTMLButtonElement;
  if (app && btn) {
    applyPreviewCollapsed(previewUserCollapsed);
    btn.addEventListener('click', () => {
      const next = !app.classList.contains('preview-collapsed');
      applyPreviewCollapsed(next);
      // 仅在常规演播模块保存用户偏好，工具页临时展开/收起不覆盖演播偏好
      if (!AUTO_WIDE_MODULES.has(workspace.active)) {
        previewUserCollapsed = next;
        lsSet('sp.ui.previewCollapsed', next);
      }
    });
    $('preview')?.querySelector<HTMLElement>('.preview-head-title')?.addEventListener('click', () => {
      if (app.classList.contains('preview-collapsed')) btn.click();
    });
  }

  // 左侧模块导航轨折叠（Alt+N）
  const railBtn = $('btn-rail-toggle') as HTMLButtonElement;
  const applyRailCollapsed = (collapsed: boolean) => {
    if (!app) return;
    workspace.rail = !collapsed;
    app.classList.toggle('rail-collapsed', !!collapsed);
    if (railBtn) {
      railBtn.classList.toggle('is-active', !!collapsed);
      railBtn.title = collapsed ? '展开左侧模块导航（Alt+N）' : '收起左侧模块导航（Alt+N）';
    }
  };
  applyRailCollapsed(!!lsGet('sp.ui.railCollapsed', false));
  railBtn?.addEventListener('click', () => {
    const next = !app.classList.contains('rail-collapsed');
    applyRailCollapsed(next);
    lsSet('sp.ui.railCollapsed', next);
  });

  // 左侧目录/列表栏折叠（Alt+S）
  const sideBtn = $('sidebar-toggle') as HTMLButtonElement;
  const applySidebarCollapsed = (collapsed: boolean) => {
    if (!app) return;
    workspace.sidebar = !collapsed;
    app.classList.toggle('sidebar-collapsed', !!collapsed);
    if (sideBtn) {
      sideBtn.textContent = collapsed ? '▸' : '◂';
      sideBtn.title = collapsed ? '展开左侧列表栏（Alt+S）' : '收起左侧列表栏（Alt+S）';
    }
  };
  applySidebarCollapsed(!!lsGet('sp.ui.sidebarCollapsed', false));
  sideBtn?.addEventListener('click', () => {
    const next = !app.classList.contains('sidebar-collapsed');
    applySidebarCollapsed(next);
    lsSet('sp.ui.sidebarCollapsed', next);
  });
  $('list-title')?.addEventListener('click', () => {
    if (app?.classList.contains('sidebar-collapsed')) sideBtn?.click();
  });

  // 顶部计时器条显示状态（默认折叠，可在「聚会倒计时」弹窗中开关；Alt+T 打开聚会倒计时弹窗）
  const applyTimersCollapsed = (collapsed: boolean) => {
    if (!app) return;
    app.classList.toggle('timers-collapsed', !!collapsed);
    const chk = $('cd-show-topbar-bar') as HTMLInputElement;
    if (chk) chk.checked = !collapsed;
  };
  applyTimersCollapsed(lsGet('sp.ui.timersCollapsed', true) !== false);
  $('cd-show-topbar-bar')?.addEventListener('change', (e) => {
    const collapsed = !(e.target as HTMLInputElement).checked;
    applyTimersCollapsed(collapsed);
    lsSet('sp.ui.timersCollapsed', collapsed);
  });
}

/** 左侧目录栏 & 右侧预览栏可拖拽调宽（记住上次宽度，双击分隔线恢复默认） */
export function initSplitters() {
  const bindDrag = (handleId: string, targetId: string, lsKey: string, minW: number, maxW: number, fromRight = false) => {
    const handle = $(handleId);
    const target = $(targetId);
    if (!handle || !target) return;
    const applyW = (w: number | null) => {
      if (w == null) {
        target.style.width = '';
        target.style.flexBasis = '';
        return;
      }
      const clamped = Math.round(Math.max(minW, Math.min(maxW, w)));
      target.style.width = `${clamped}px`;
      target.style.flexBasis = `${clamped}px`;
    };
    const saved = Number(lsGet(lsKey, 0));
    if (saved >= minW && saved <= maxW) applyW(saved);

    handle.addEventListener('dblclick', () => {
      applyW(null);
      lsSet(lsKey, 0);
    });
    handle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      if (fromRight && $('app')?.classList.contains('preview-collapsed')) return;
      if (!fromRight && $('app')?.classList.contains('sidebar-collapsed')) return;
      e.preventDefault();
      handle.setPointerCapture?.(e.pointerId);
      handle.classList.add('is-dragging');
      document.body.classList.add('is-resizing');
      const startX = e.clientX;
      const startW = target.getBoundingClientRect().width;
      const onMove = (ev: PointerEvent) => {
        const dx = ev.clientX - startX;
        applyW(fromRight ? startW - dx : startW + dx);
      };
      const onUp = () => {
        handle.classList.remove('is-dragging');
        document.body.classList.remove('is-resizing');
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        const finalW = Math.round(target.getBoundingClientRect().width);
        if (finalW >= minW && finalW <= maxW) lsSet(lsKey, finalW);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });
  };
  bindDrag('split-sidebar', 'sidebar', 'sp.ui.sidebarW', 165, 360, false);
  bindDrag('split-preview', 'preview', 'sp.ui.previewW', 260, 560, true);
}


// 遥控和主控共用输出事件。这里只更新界面，实际输出状态由 output-main 管理。
export function syncOutputControls(black: boolean, frozen: boolean) {
  workspace.black = black;
  workspace.frozen = frozen;
  if (hasConsole) return;
  const blackBtn = $('btn-black') as HTMLButtonElement | null;
  if (blackBtn) {
    blackBtn.classList.toggle('active', black);
    blackBtn.textContent = black ? '取消黑屏' : '黑屏';
    blackBtn.setAttribute('aria-pressed', String(black));
  }
  const button = $('btn-freeze') as HTMLButtonElement | null;
  if (!button) return;
  button.classList.toggle('active', frozen);
  button.classList.toggle('primary', frozen);
  button.textContent = frozen ? '解冻' : '冻结';
  button.setAttribute('aria-pressed', String(frozen));
}
