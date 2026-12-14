// 演前一键自检：缺失文件、扩展屏、声卡、存储、ffmpeg、跟词模型、输出窗

import { esc, invoke, lsApproxBytes, toast } from './util.js';
import { getCurrentProgramEvent, focusFirstMissingProgramItem } from './program.js';
import { refreshMediaExists } from './media-index.js';

function badgeHtml(level) {
  if (level === 'ok') return '<span style="color:#3dd55f;font-weight:700">✓ 正常</span>';
  if (level === 'warn') return '<span style="color:#fbbf24;font-weight:700">⚠ 注意</span>';
  return '<span style="color:#f87171;font-weight:700">✕ 异常</span>';
}

export async function runPreShowCheck() {
  const ev = getCurrentProgramEvent();
  const items = Array.isArray(ev?.items) ? ev.items : [];

  const pathEntries = [];
  items.forEach((it, idx) => {
    const p = String(it?.path || '').trim();
    if (p && !/^(https?:|data:|blob:)/i.test(p)) {
      pathEntries.push({ idx: idx + 1, name: it.name || p.replace(/^.*[\\/]/, ''), path: p });
    }
  });

  const [existRes, monitorsRes, audioRes, ffmpegRes, asrRes, outWinRes] = await Promise.allSettled([
    pathEntries.length
      ? invoke('existing_files', { paths: pathEntries.map((x) => x.path) })
      : Promise.resolve([]),
    invoke('list_monitors'),
    invoke('list_audio_output_devices'),
    invoke('ffmpeg_available'),
    invoke('lyric_asr_status'),
    invoke('output_window_is_open'),
  ]);

  const rows = [];

  if (!ev || !items.length) {
    rows.push({
      level: 'warn',
      title: '当前节目单',
      detail: '当前演出暂无节目条目',
    });
  } else if (existRes.status === 'fulfilled') {
    const okSet = new Set((existRes.value || []).map((p) => String(p).toLowerCase()));
    const missing = pathEntries.filter((x) => !okSet.has(x.path.toLowerCase()));
    // 写入媒体索引，供后续缺文件快速查询（不进巨型业务快照）
    try {
      await refreshMediaExists(pathEntries.map((x) => x.path));
    } catch { /* ignore */ }
    if (!missing.length) {
      rows.push({
        level: 'ok',
        title: `素材文件完整（${ev.name || '当前演出'}）`,
        detail: `共 ${items.length} 条节目，${pathEntries.length} 个本地音视频/PPT/图片文件全部就绪`,
      });
    } else {
      const names = missing.slice(0, 5).map((m) => `#${m.idx} ${m.name}`).join('、');
      rows.push({
        level: 'err',
        title: `发现 ${missing.length} 个缺失文件`,
        detail: `${names}${missing.length > 5 ? ` 等共 ${missing.length} 个` : ''}（请点「重选/替换」或用整场包还原）`,
        action: 'focus-missing',
        actionLabel: '定位第一条缺失',
        missingId: missing[0]?.path || '',
      });
    }
  } else {
    rows.push({ level: 'warn', title: '素材文件检查', detail: '文件检查未能完成' });
  }

  if (monitorsRes.status === 'fulfilled') {
    const mons = Array.isArray(monitorsRes.value) ? monitorsRes.value : [];
    const ext = mons.filter((m) => !m.is_primary);
    if (ext.length) {
      const desc = ext.map((m) => `${m.name || '扩展屏'} (${m.width}×${m.height})`).join(' / ');
      rows.push({ level: 'ok', title: `扩展大屏已接入（${ext.length} 块）`, detail: desc });
    } else {
      rows.push({
        level: 'warn',
        title: '未检测到扩展屏',
        detail: '当前仅检测到主显示器，请确认 HDMI / 矩阵线已接好并设为「扩展模式」',
        action: 'settings-display',
        actionLabel: '打开投屏设置',
      });
    }
  } else {
    rows.push({ level: 'warn', title: '显示器检测', detail: '无法读取显示器列表' });
  }

  if (audioRes.status === 'fulfilled') {
    const devs = Array.isArray(audioRes.value) ? audioRes.value : [];
    if (devs.length) {
      rows.push({
        level: 'ok',
        title: `音频输出设备在线（${devs.length} 个）`,
        detail: devs.slice(0, 3).map((d) => d?.name || d).join(' · '),
      });
    } else {
      rows.push({ level: 'err', title: '未检测到可用音频输出设备', detail: '请检查声卡或系统默认播放设备' });
    }
  } else {
    rows.push({ level: 'warn', title: '音频设备检测', detail: '无法读取声卡列表' });
  }

  // ffmpeg：mkv/avi 等转码依赖
  if (ffmpegRes.status === 'fulfilled') {
    if (ffmpegRes.value) {
      rows.push({
        level: 'ok',
        title: 'ffmpeg 可用',
        detail: '非标准视频格式可自动转码缓存后播放',
      });
    } else {
      rows.push({
        level: 'warn',
        title: '未检测到 ffmpeg',
        detail: 'mkv/avi/wmv 等可能无法播放。可把 ffmpeg.exe 放到程序目录 binaries/，或安装到系统 PATH',
      });
    }
  } else {
    rows.push({ level: 'warn', title: 'ffmpeg 检测', detail: '无法检测 ffmpeg' });
  }

  // 跟词模型
  if (asrRes.status === 'fulfilled') {
    const st = asrRes.value || {};
    rows.push({
      level: st.ready ? 'ok' : 'warn',
      title: st.ready ? '歌词跟词模型已就绪' : '歌词跟词模型未下载',
      detail: st.message || (st.ready ? st.path : '首次跟词需下载约 1GB 模型，建议上台前在歌词页预热'),
    });
  } else {
    rows.push({ level: 'warn', title: '跟词模型检测', detail: '无法读取模型状态' });
  }

  // 输出窗口
  if (outWinRes.status === 'fulfilled') {
    if (outWinRes.value) {
      rows.push({
        level: 'ok',
        title: '输出窗口已打开',
        detail: '大屏 / 投影窗口在线，可直接走台',
      });
    } else {
      rows.push({
        level: 'warn',
        title: '输出窗口未打开',
        detail: '请点「全屏输出」投到扩展屏，否则观众看不到画面',
        action: 'fullscreen',
        actionLabel: '全屏输出 (F)',
      });
    }
  } else {
    rows.push({ level: 'warn', title: '输出窗口检测', detail: '无法确认输出窗口状态' });
  }

  const lsBytes = lsApproxBytes();
  const lsMb = (lsBytes / (1024 * 1024)).toFixed(2);
  rows.push({
    level: lsBytes > 3.5 * 1024 * 1024 ? 'warn' : 'ok',
    title: '本地配置存储空间',
    detail: `已用约 ${lsMb} MB${lsBytes > 3.5 * 1024 * 1024 ? '（偏高，建议在设置→存储与更新清理旧记录）' : '（健康，每日自动备份快照已启用）'}`,
  });

  const hasErr = rows.some((r) => r.level === 'err');
  const hasWarn = rows.some((r) => r.level === 'warn');
  const summary = hasErr
    ? '发现必须处理的红灯项，请上台前修复！'
    : hasWarn
      ? '整体可用，建议确认上方黄色提醒项。'
      : '全部绿灯通过，可以放心开演！';

  const mask = document.createElement('div');
  mask.className = 'sp-modal-mask';
  mask.setAttribute('role', 'dialog');
  mask.setAttribute('aria-modal', 'true');
  mask.innerHTML = `
    <div class="sp-modal-card" style="width:min(520px,92vw)">
      <div class="sp-modal-title">🩺 演前一键自检</div>
      <div class="pop-tip" style="margin:0 0 10px;font-size:12.5px;color:${hasErr ? '#f87171' : hasWarn ? '#fbbf24' : '#3dd55f'}">${esc(summary)}</div>
      <div style="display:flex;flex-direction:column;gap:8px">
        ${rows.map((r, i) => `
          <div style="padding:8px 10px;border-radius:8px;background:var(--c-16161a);border:1px solid var(--c-2c2c34)">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;font-size:13px;font-weight:600;color:var(--c-f2f2f6)">
              <span>${esc(r.title)}</span>
              ${badgeHtml(r.level)}
            </div>
            <div style="margin-top:3px;font-size:11.5px;color:var(--c-9a9aa6);word-break:break-all">${esc(r.detail)}</div>
            ${r.action ? `<div style="margin-top:8px"><button type="button" class="mini-btn primary" data-preshow-act="${esc(r.action)}" data-idx="${i}">${esc(r.actionLabel || '去处理')}</button></div>` : ''}
          </div>`).join('')}
      </div>
      <div class="sp-modal-actions" style="margin-top:14px">
        <button type="button" class="btn" data-role="rerun">重新自检</button>
        <button type="button" class="btn primary" data-role="ok">知道了</button>
      </div>
    </div>`;

  const onKey = (ev) => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      close();
    }
  };
  const close = () => {
    document.removeEventListener('keydown', onKey, true);
    mask.remove();
  };
  document.addEventListener('keydown', onKey, true);
  mask.querySelector('[data-role="ok"]')?.addEventListener('click', close);
  mask.querySelector('[data-role="rerun"]')?.addEventListener('click', () => {
    close();
    runPreShowCheck();
  });
  mask.querySelectorAll('[data-preshow-act]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const act = btn.getAttribute('data-preshow-act');
      close();
      if (act === 'fullscreen') {
        document.dispatchEvent(new CustomEvent('sp:open-output', { detail: { fullscreen: true } }));
      } else if (act === 'settings-display') {
        document.getElementById('btn-settings')?.click();
        setTimeout(() => document.querySelector('[data-pop-tab="display"]')?.click(), 40);
      } else if (act === 'remote') {
        document.getElementById('btn-settings')?.click();
        setTimeout(() => {
          document.querySelector('[data-pop-tab="audio"]')?.click();
          document.querySelector('[data-lan-scene="phone"]')?.click();
        }, 40);
      } else if (act === 'focus-missing') {
        document.querySelector('.tab[data-module="program"]')?.click();
        setTimeout(() => {
          try { focusFirstMissingProgramItem(); } catch { /* ignore */ }
        }, 60);
      }
    });
  });
  mask.addEventListener('click', (e) => { if (e.target === mask) close(); });
  document.body.appendChild(mask);
}

export function initPreShowCheck() {
  const run = () => {
    runPreShowCheck().catch((err) => toast('自检失败：' + (err?.message || err)));
  };
  document.getElementById('pg-preshow-check')?.addEventListener('click', run);
  document.getElementById('pg-preshow-check-quick')?.addEventListener('click', run);
}
