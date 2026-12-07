// 演前一键自检：演出开始前 1 秒排查缺失文件、扩展屏、声卡与本地配置容量

import { esc, invoke, lsApproxBytes, toast } from './util.js';
import { getCurrentProgramEvent } from './program.js';

function badgeHtml(level) {
  if (level === 'ok') return '<span style="color:#3dd55f;font-weight:700">✓ 正常</span>';
  if (level === 'warn') return '<span style="color:#fbbf24;font-weight:700">⚠ 注意</span>';
  return '<span style="color:#f87171;font-weight:700">✕ 异常</span>';
}

export async function runPreShowCheck() {
  const ev = getCurrentProgramEvent();
  const items = Array.isArray(ev?.items) ? ev.items : [];

  // 1. 收集当前节目单所有需要本地文件的条目
  const pathEntries = [];
  items.forEach((it, idx) => {
    const p = String(it?.path || '').trim();
    if (p && !/^(https?:|data:|blob:)/i.test(p)) {
      pathEntries.push({ idx: idx + 1, name: it.name || p.replace(/^.*[\\/]/, ''), path: p });
    }
  });

  const [existRes, monitorsRes, audioRes] = await Promise.allSettled([
    pathEntries.length
      ? invoke('existing_files', { paths: pathEntries.map((x) => x.path) })
      : Promise.resolve([]),
    invoke('list_monitors'),
    invoke('list_audio_output_devices'),
  ]);

  const rows = [];

  // 检查项 1：节目单素材文件完整性
  if (!ev || !items.length) {
    rows.push({
      level: 'warn',
      title: '当前节目单',
      detail: '当前演出暂无节目条目',
    });
  } else if (existRes.status === 'fulfilled') {
    const okSet = new Set((existRes.value || []).map((p) => String(p).toLowerCase()));
    const missing = pathEntries.filter((x) => !okSet.has(x.path.toLowerCase()));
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
        detail: `${names}${missing.length > 5 ? ` 等共 ${missing.length} 个` : ''}（请重新导入或用整场包还原）`,
      });
    }
  } else {
    rows.push({ level: 'warn', title: '素材文件检查', detail: '文件检查未能完成' });
  }

  // 检查项 2：扩展屏 / 投影输出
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
      });
    }
  } else {
    rows.push({ level: 'warn', title: '显示器检测', detail: '无法读取显示器列表' });
  }

  // 检查项 3：声卡 / 音频输出设备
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

  // 检查项 4：本地配置存储健康度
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
        ${rows.map((r) => `
          <div style="padding:8px 10px;border-radius:8px;background:var(--c-16161a);border:1px solid var(--c-2c2c34)">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;font-size:13px;font-weight:600;color:var(--c-f2f2f6)">
              <span>${esc(r.title)}</span>
              ${badgeHtml(r.level)}
            </div>
            <div style="margin-top:3px;font-size:11.5px;color:var(--c-9a9aa6);word-break:break-all">${esc(r.detail)}</div>
          </div>`).join('')}
      </div>
      <div class="sp-modal-actions" style="margin-top:14px">
        <button type="button" class="btn" data-role="rerun">重新自检</button>
        <button type="button" class="btn primary" data-role="ok">知道了</button>
      </div>
    </div>`;

  const close = () => mask.remove();
  mask.querySelector('[data-role="ok"]')?.addEventListener('click', close);
  mask.querySelector('[data-role="rerun"]')?.addEventListener('click', () => {
    close();
    runPreShowCheck();
  });
  mask.addEventListener('click', (e) => { if (e.target === mask) close(); });
  document.body.appendChild(mask);
}

export function initPreShowCheck() {
  document.getElementById('pg-preshow-check')?.addEventListener('click', () => {
    runPreShowCheck().catch((err) => toast('自检失败：' + (err?.message || err)));
  });
}
