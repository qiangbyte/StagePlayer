export interface Update {currentVersion: string; latestVersion: string; releaseName: string; publishedAt: string; pageUrl: string; hasUpdate: boolean; downloadUrl: string; assetName: string; sha256Url: string | null; notes: string}
// 在线更新（CNB Releases → 下载新版 stage-player.exe → 原地覆盖替换并重启，完整保留 data 数据）

import { appLog, esc, invoke, listen, toast } from './util.js';

const $ = (id: string) => document.getElementById(id)!;

let latestInfo: Update | null = null;
let checking = false;
let updating = false;
let bannerEl: HTMLElement | null = null;

function fmtMB(bytes: number) {
  const n = Number(bytes) || 0;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function setUpdateDot(on: boolean) {
  $('btn-settings')?.classList.toggle('has-update', !!on);
}

function hideBanner() {
  if (bannerEl) bannerEl.classList.add('hidden');
}

function showBanner(info: Update) {
  if (!info?.hasUpdate) return;
  if (!bannerEl) {
    bannerEl = document.createElement('div');
    bannerEl.id = 'sp-update-banner';
    bannerEl.className = 'sp-update-banner hidden';
    bannerEl.setAttribute('role', 'status');
    bannerEl.innerHTML = `
      <span class="sp-upd-dot" aria-hidden="true"></span>
      <span class="sp-upd-text"></span>
      <button type="button" class="mini-btn primary" data-act="open">查看更新</button>
      <button type="button" class="mini-btn" data-act="dismiss" title="稍后提醒">×</button>`;
    bannerEl.addEventListener('click', (e) => {
      const act = (e.target as HTMLElement).closest<HTMLElement>('[data-act]')?.dataset.act;
      if (act === 'open' && latestInfo) {
        hideBanner();
        openUpdateModal(latestInfo);
      } else if (act === 'dismiss') {
        hideBanner();
      }
    });
    document.body.appendChild(bannerEl);
  }
  const txt = bannerEl.querySelector<HTMLElement>('.sp-upd-text');
  if (txt) txt.textContent = `发现新版本 v${info.latestVersion}（当前 v${info.currentVersion}）`;
  bannerEl.classList.remove('hidden');
}

function openUpdateModal(info: Update) {
  if (!info) return;
  const mask = document.createElement('div');
  mask.className = 'sp-modal-mask';
  mask.setAttribute('role', 'dialog');
  mask.setAttribute('aria-modal', 'true');
  const hasExe = !!info.downloadUrl;
  const notes = info.notes || '本次发布未填写更新说明。';
  const isSetup = /setup/i.test(String(info.assetName || info.downloadUrl || ''));

  mask.innerHTML = `
    <div class="sp-modal-card sp-upd-card">
      <div class="sp-modal-title">🚀 发现新版本 v${esc(info.latestVersion)}</div>
      <div class="sp-upd-ver-row">
        <span class="sp-upd-pill">当前 v${esc(info.currentVersion)}</span>
        <span class="sp-upd-arrow">→</span>
        <span class="sp-upd-pill is-new">最新 v${esc(info.latestVersion)}</span>
        ${info.sha256Url ? '<span class="sp-upd-verify">✓ SHA-256 校验</span>' : ''}
      </div>
      <div class="sp-upd-notes">${esc(notes).replace(/\n/g, '<br>')}</div>
      <div class="sp-upd-prog hidden" id="sp-upd-prog">
        <div class="sp-upd-prog-bar"><div class="sp-upd-prog-fill" id="sp-upd-prog-fill"></div></div>
        <div class="sp-upd-prog-txt mono" id="sp-upd-prog-txt">准备下载…</div>
      </div>
      <div class="sp-upd-tip">${isSetup
        ? '将下载安装包并退出当前程序，随后打开安装向导完成替换（用户数据仍保留）。'
        : '将原地覆盖替换当前程序并自动重启：无需卸载重装，原目录与 data 数据完整保留。'}</div>
      <div class="sp-modal-actions">
        <button type="button" class="btn" data-role="later">稍后再说</button>
        <button type="button" class="btn primary" data-role="apply" ${hasExe ? '' : 'disabled'}>${hasExe ? (isSetup ? '下载安装包并更新' : '立即原地更新并重启') : '该版本未附带更新程序'}</button>
      </div>
    </div>`;

  let done = false;
  const close = () => {
    if (done || updating) return;
    done = true;
    document.removeEventListener('keydown', onKey, true);
    mask.remove();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && !updating) {
      e.preventDefault();
      e.stopImmediatePropagation();
      close();
    }
  };

  const applyBtn = mask.querySelector<HTMLButtonElement>('[data-role="apply"]')!;
  const laterBtn = mask.querySelector<HTMLButtonElement>('[data-role="later"]')!;
  const progBox = mask.querySelector<HTMLElement>('#sp-upd-prog');
  const progFill = mask.querySelector<HTMLElement>('#sp-upd-prog-fill');
  const progTxt = mask.querySelector<HTMLElement>('#sp-upd-prog-txt');

  let unlisten: (() => void) | null = null;
  applyBtn?.addEventListener('click', async () => {
    if (updating || !info.downloadUrl) return;
    updating = true;
    applyBtn.disabled = true;
    laterBtn.disabled = true;
    applyBtn.textContent = '更新中…';
    progBox?.classList.remove('hidden');
    try {
      unlisten = await listen('sp-update-progress', (ev) => {
        const p = ev?.payload || {};
        if (progFill && Number.isFinite(p.percent)) {
          progFill.style.width = `${Math.max(0, Math.min(100, p.percent)).toFixed(1)}%`;
        }
        if (progTxt) {
          if (p.phase === 'downloading' && p.total > 0) {
            progTxt.textContent = `${p.message} ${fmtMB(p.downloaded)} / ${fmtMB(p.total)} (${Math.round(p.percent)}%)`;
          } else {
            progTxt.textContent = p.message || '处理中…';
          }
        }
      });
      appLog('INFO', 'updater-ui', `apply start ver=${info.latestVersion} asset=${info.assetName || ''} url=${info.downloadUrl}`);
      await invoke('updater_download_and_apply', {
        downloadUrl: info.downloadUrl,
        sha256Url: info.sha256Url || null,
        assetName: info.assetName || null,
      });
      appLog('INFO', 'updater-ui', 'updater_download_and_apply returned ok, waiting for exit');
      if (progTxt) progTxt.textContent = isSetup ? '校验通过，正在打开安装向导并退出…' : '校验通过，正在原地覆盖更新并自动重启…';
    } catch (err) {
      updating = false;
      applyBtn.disabled = false;
      laterBtn.disabled = false;
      applyBtn.textContent = '重试更新';
      const errMsg = (err as Error)?.message || String(err);
      appLog('ERROR', 'updater-ui', `apply failed: ${errMsg}`);
      if (progTxt) progTxt.textContent = `更新失败：${errMsg}`;
      toast(`在线更新失败：${errMsg}`, 6000);
    } finally {
      try { unlisten?.(); } catch { /* ignore */ }
    }
  });

  laterBtn?.addEventListener('click', close);
  mask.addEventListener('click', (e) => { if (e.target === mask) close(); });
  document.addEventListener('keydown', onKey, true);
  document.body.appendChild(mask);
}

async function fillUpdaterSettingsUi() {
  try {
    const cfg = await invoke('updater_get_config');
    const verEl = $('upd-cur-ver');
    const repoEl = $('upd-gitee-repo') as HTMLInputElement;
    const tokEl = $('upd-gitee-token') as HTMLInputElement;
    const autoEl = $('upd-auto-check') as HTMLInputElement;
    if (verEl) verEl.textContent = `v${cfg.currentVersion}`;
    if (repoEl) repoEl.value = cfg.repoUrl || 'https://cnb.cool/meilizhou/stagePlayer';
    if (tokEl) {
      tokEl.value = '';
      tokEl.placeholder = cfg.hasToken ? '已保存访问令牌（留空保持不变）' : '私有仓库选填 CNB Token（公开仓库留空）';
    }
    if (autoEl) autoEl.checked = cfg.autoCheck !== false;
    return cfg;
  } catch {
    return null;
  }
}

export async function checkForUpdates({ silent = false } = {}) {
  if (checking) return null;
  checking = true;
  const statusEl = $('upd-status');
  const checkBtn = $('btn-upd-check') as HTMLButtonElement;
  if (checkBtn) checkBtn.disabled = true;
  if (!silent && statusEl) statusEl.textContent = '正在连接 CNB 检查最新版本…';
  try {
    const res = await invoke('updater_check');
    latestInfo = res;
    if (res.hasUpdate) {
      setUpdateDot(true);
      if (statusEl) statusEl.textContent = `发现新版本 v${res.latestVersion}（当前 v${res.currentVersion}）`;
      if (silent) {
        showBanner(res);
      } else {
        openUpdateModal(res);
      }
    } else {
      setUpdateDot(false);
      if (statusEl) statusEl.textContent = `已是最新版本（v${res.currentVersion}）`;
      if (!silent) toast(`当前已是最新版本 v${res.currentVersion}`);
    }
    return res;
  } catch (err) {
    const msg = String((err as Error)?.message || err || '检查更新失败');
    appLog('WARN', 'updater-ui', `check failed (silent=${silent}): ${msg}`);
    if (!silent) {
      if (statusEl) statusEl.textContent = msg;
      toast(msg, 5000);
    }
    return null;
  } finally {
    checking = false;
    if (checkBtn) checkBtn.disabled = false;
  }
}

export function initUpdater() {
  $('btn-upd-save')?.addEventListener('click', async () => {
    const repo = ($('upd-gitee-repo') as HTMLInputElement)?.value?.trim() || '';
    const tok = ($('upd-gitee-token') as HTMLInputElement)?.value?.trim() || '';
    const autoCheck = !!($('upd-auto-check') as HTMLInputElement)?.checked;
    try {
      await invoke('updater_save_config', {
        input: {
          repoUrl: repo,
          token: tok || null,
          autoCheck,
        },
      });
      await fillUpdaterSettingsUi();
      toast('在线更新配置已保存');
    } catch (err) {
      toast('保存失败：' + ((err as Error)?.message || err), 5000);
    }
  });

  $('btn-upd-check')?.addEventListener('click', () => checkForUpdates({ silent: false }));

  $('btn-open-logs')?.addEventListener('click', async () => {
    try {
      const dir = await invoke('app_open_log_dir');
      toast(`已打开日志目录：${dir}`, 3500);
    } catch (err) {
      toast('打开日志目录失败：' + ((err as Error)?.message || err), 5000);
    }
  });

  // 启动后读取配置，已默认指向 CNB 仓库；若开启自动检查则延迟 4 秒静默检查
  fillUpdaterSettingsUi().then((cfg) => {
    if (cfg?.repoUrl && cfg.autoCheck !== false) {
      setTimeout(() => { checkForUpdates({ silent: true }); }, 4000);
    }
  });
}
