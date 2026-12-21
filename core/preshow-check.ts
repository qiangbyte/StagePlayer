import type { Probes } from './util.js';
import type { ProgramEvent as Show } from './program-store.js';
import type { LibrarySong } from './lyrics-show.js';
import type { Candidate, Match } from './program-relink.js';
import type { Issue } from './program-audit.js';
interface Row extends Issue {missingPath?: string; action?: string; actionLabel?: string}
// 演前一键自检：缺失文件、扩展屏、声卡、存储、ffmpeg、跟词模型、输出窗

import { pickFiles, fileName, fileExt, esc, invoke, lsApproxBytes, lsGet, toast } from './util.js';
import { inspectPdfPages } from './pdf.js';
import { findShowFiles, showFileRefs, checkPageCount } from './program-relink.js';
import { getCurrentProgramEvent, relinkShowFiles, revealProgramItem } from './program.js';
import { upsertMediaMeta } from './media-index.js';
import { auditProgram, missingFiles } from './program-audit.js';
import { getLibrarySongsSnapshot } from './lyrics-show.js';
import { resolveTargetMonitor } from './venue.js';
import { serviceChecks } from './service-plan.js';
import { reviewServicePart } from './service-flow.js';
import { warmShow } from './show-warmup.js';
import { checkCaptionLink } from './lan-caption.js';
import { isReplayGuardOn } from './replay-guard.js';
import { setReplayGuard } from './program-activate.js';

const labels = { err: '异常', warn: '提醒', ok: '通过' };

function probe<K extends keyof Probes>(command: K,
  ...args: Probes[K]['args'] extends undefined ? [] : [Probes[K]['args']]
): Promise<Probes[K]['result']>;
async function probe<K extends keyof Probes>(command: K, args?: Probes[K]['args']) {
  let timer: number | undefined;
  try {
    return await Promise.race([
      invoke(command, args!),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('检测超时')), 8000); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function checkShow(ev: Show | null, songs: LibrarySong[]) {
  const items = ev?.items || [];
  const { files, issues, lyricCount } = auditProgram(ev, songs);
  const paths = [...files.keys()];
  const hasVideo = items.some(it => it.type === 'video');
  const checkAsr = lyricCount || lsGet('sp.lyrics.autoPlay', false);
  const checkSongs = !!(ev?.service || lyricCount);
  const [existRes, monitorsRes, audioRes, ffmpegRes, asrRes, outWinRes, songsRes] = await Promise.allSettled([
    paths.length ? probe('existing_files', { paths }) : [],
    probe('list_monitors'),
    probe('list_audio_output_devices'),
    hasVideo && probe('ffmpeg_available'),
    checkAsr && probe('lyric_asr_status'),
    probe('output_window_is_open'),
    checkSongs && probe('songdb_status'),
  ]);
  const rows: Row[] = [...issues];
  if (ev?.service) rows.push(...serviceChecks(ev), checkCaptionLink());
  if (!items.length) rows.push({ level: 'warn', title: '节目单为空', detail: '请先加入本场节目。' });
  if (existRes.status === 'fulfilled' && Array.isArray(existRes.value)) {
    const available = new Set(existRes.value);
    for (const path of paths) upsertMediaMeta(path, { exists: available.has(path) });
    const missing = missingFiles(files, available);
    rows.push(...missing);
    if (paths.length && !missing.length) {
      rows.push({ level: 'ok', title: '本地文件齐全', detail: `已核对 ${paths.length} 个独立文件，包含节目和背景素材。` });
    }
  } else {
    rows.push({ level: 'warn', title: '文件检测未完成', detail: '请确认磁盘和网络共享可访问后重试。' });
  }
  if (lyricCount && !issues.some(r => r.type === 'lyrics')) {
    rows.push({ level: 'ok', title: '歌词内容与分页', detail: `已检查 ${lyricCount} 条歌词节目。` });
  }
  if (checkSongs) {
    // 探测失败时原表达式返回 false，可选链读取的属性均为空。
    const db = (songsRes.status === 'fulfilled' && songsRes.value) as Partial<Probes['songdb_status']['result']>;
    const ready = db?.available && db.songCount! > 0;
    rows.push({
      level: ready ? 'ok' : 'warn',
      title: ready ? '离线诗歌库可用' : '离线诗歌库未就绪',
      detail: ready ? '可搜索简体诗歌 ' + db.songCount!.toLocaleString() + ' 首'
        : '已保存的歌词仍可投屏。临时搜歌前，请在离线诗歌库检查或选择 songs.db。',
      ...(ready ? {} : { action:'songdb', actionLabel:'检查诗歌库' }),
    });
  }
  if (['skip','failed'].includes(window.__spStoreAction!)) {
    rows.push({ level:'warn', title:'本次未能恢复磁盘存档', detail:'当前使用本机缓存，请核对节目单和歌词，检查存储空间及数据目录权限。' });
  }

  if (monitorsRes.status === 'fulfilled') {
    const mons = Array.isArray(monitorsRes.value) ? monitorsRes.value : [];
    const ext = mons.filter((m) => !m.is_primary);
    if (ext.length) {
      const targetIndex = resolveTargetMonitor(mons);
      const target = mons.find(m => m.index === targetIndex) || ext[0];
      const sig = lsGet('sp.output.monitorSig', null) as ReturnType<typeof import('./venue.js').monitorSigOf>;
      const changed = sig && !sig.isPrimary &&
        (sig.name !== target.name || sig.width !== target.width || sig.height !== target.height);
      rows.push({
        level: changed ? 'warn' : 'ok',
        title: changed ? '扩展屏或分辨率有变化' : '扩展屏已接入',
        detail: `默认投屏目标 · ${target.name || '扩展屏'}  ${target.width} × ${target.height}` +
          (changed ? '，请确认实际输出位置。' : ''),
        action: 'display', actionLabel: '投屏设置',
      });
    } else {
      rows.push({
        level: 'warn',
        title: '未检测到扩展屏',
        detail: '当前仅检测到主显示器，请确认 HDMI / 矩阵线已接好并设为「扩展模式」',
        action: 'display',
        actionLabel: '打开投屏设置',
      });
    }
  } else {
    rows.push({ level: 'warn', title: '显示器检测', detail: '无法读取显示器列表' });
  }

  if (audioRes.status === 'fulfilled') {
    const devs = Array.isArray(audioRes.value) ? audioRes.value : [];
    const saved = lsGet('sp.audio.deviceName', null);
    const found = devs.some(d => (d.name || d) === saved);
    const fallback = devs.find(d => d.is_default)?.name || '系统默认设备';
    const unavailable = saved && !found;
    rows.push({
      level: !devs.length ? 'err' : unavailable ? 'warn' : 'ok',
      title: !devs.length ? '没有音频输出设备' : unavailable ? '指定声卡未连接' : '音频输出设备在线',
      detail: !devs.length ? '请检查声卡连接。' : unavailable
        ? `未找到「${saved}」，请确认备用输出「${fallback}」能否接入现场调音台。`
        : `已选择 · ${saved || fallback}`,
      action: 'audio', actionLabel: '声卡设置',
    });
  } else {
    rows.push({ level: 'warn', title: '音频设备检测', detail: '无法读取声卡列表' });
  }

  if (hasVideo) {
    const ready = ffmpegRes.status === 'fulfilled' && ffmpegRes.value;
    rows.push({
      level: ready ? 'ok' : 'warn',
      title: ready ? '视频转码可用' : '视频转码不可用或检测失败',
      detail: ready ? '已检测到 FFmpeg。' : '请试播本场视频，部分格式可能需要 FFmpeg。',
    });
  }
  if (checkAsr) {
    const st = (asrRes.status === 'fulfilled' && asrRes.value) as Partial<Probes['lyric_asr_status']['result']>;
    rows.push({
      level: st?.ready ? 'ok' : 'warn',
      title: st?.ready ? '语音跟词模型已就绪' : '语音跟词模型未就绪',
      detail: st?.message || '可手动翻页。使用自动跟词前，请在歌词页检查模型。',
    });
  }

  // 输出窗口
  if (outWinRes.status === 'fulfilled') {
    if (outWinRes.value) {
      rows.push({
        level: 'ok',
        title: '输出窗口已打开',
        detail: '请在现场确认画面位置和显示比例。',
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

  const loopMode = String(lsGet('sp.audio.loopMode', 'none') || 'none');
  if (loopMode === 'all') {
    rows.push({
      level: 'warn',
      title: '音乐页处于「列表循环」模式',
      detail: '播放到最后一首后会自动回到第 1 首，演出结尾建议改为「顺序播放」（播完即停）。',
      action: 'audio-tab',
      actionLabel: '前往音乐页',
    });
  } else {
    rows.push({
      level: 'ok',
      title: loopMode === 'one' ? '音乐页处于「单曲循环」模式' : '音乐页为「顺序播放」（播完即停）',
      detail: loopMode === 'one' ? '如非暖场背景音乐，演出前请确认是否需要切回顺序播放。' : '放到最后一首后自动停止，不会重放第 1 首。',
    });
  }

  const guardOn = isReplayGuardOn();
  rows.push({
    level: guardOn ? 'ok' : 'warn',
    title: guardOn ? '防重放保护已开启' : '防重放保护未开启',
    detail: guardOn
      ? '节目单、现场模式、音频与视频均已防误触重播（间隔半秒再点一次重播）。'
      : '彩排时可关闭；正式开始前建议开启，或直接进入「现场模式」（会自动开启）。',
    action: guardOn ? undefined : 'enable-guard',
    actionLabel: guardOn ? undefined : '立即开启',
  });

  const lsBytes = lsApproxBytes();
  const lsMb = (lsBytes / (1024 * 1024)).toFixed(2);
  rows.push({
    level: lsBytes > 3.5 * 1024 * 1024 ? 'warn' : 'ok',
    title: '本地配置存储空间',
    detail: `已用约 ${lsMb} MB${lsBytes > 3.5 * 1024 * 1024 ? '（偏高，建议在设置中清理旧记录）' : ''}`,
  });

  return rows;
}

const levels = Object.keys(labels);
export async function runPreShowCheck(preload = false) {
  if (document.getElementById('preshow')) return;
  const lastFocus = document.activeElement as HTMLElement | null;
  const dialog = document.createElement('dialog');
  dialog.id = 'preshow';
  dialog.className = 'sp-modal-card';
  dialog.setAttribute('aria-labelledby', 'preshow-title');
  dialog.innerHTML = `
    <header><div><h2 id="preshow-title">演前自检</h2><div class="check-context"></div></div>
      <button type="button" class="mini-btn" data-close aria-label="关闭自检">关闭</button></header>
    <div class="check-tabs" role="group" aria-label="筛选检查结果"></div>
    <div class="check-list" tabindex="0" aria-live="polite"></div>
    <footer><span role="status"></span>
      <button type="button" class="btn hidden" data-find>找回素材</button>
      <button type="button" class="btn hidden" data-back>返回自检</button>
      <button type="button" class="btn primary hidden" data-apply>确认更新</button>
      <button type="button" class="btn" data-copy>复制报告</button>
      <button type="button" class="btn" data-warm>全场预加载</button>
      <button type="button" class="btn primary" data-rerun>重新自检</button></footer>`;
  const find = (selector: string) => dialog.querySelector<HTMLButtonElement>(selector)!;
  const list = find('.check-list');
  const tabs = find('.check-tabs');
  const status = find('[role=status]');
  const copy = find('[data-copy]');
  const retry = find('[data-rerun]');
  const warm = find('[data-warm]');
  let controller: AbortController | null | undefined;
  const locate = find('[data-find]');
  const back = find('[data-back]');
  const apply = find('[data-apply]');
  let missing: ReturnType<typeof showFileRefs> = new Map();
  let matches: Candidate[] = [];
  let rows: Row[] = [];
  let eventId: string | undefined;
  let context: string;
  function show(filter: string) {
    for (const btn of tabs.children as HTMLCollectionOf<HTMLElement>) btn.setAttribute('aria-pressed', String(btn.dataset.filter === filter));
    list.innerHTML = rows.map((r, i) => {
      if (filter !== 'all' && filter !== r.level) return '';
      return `<article data-level="${r.level}">
        <span class="check-mark">${labels[r.level]}</span>
        <div><strong>${esc(r.title)}</strong>
          ${r.label ? `<div class="check-item">${esc(r.label)}</div>` : ''}
          <div class="check-detail">${esc(r.detail || '')}</div></div>
        ${r.itemId || r.action ? `<button type="button" class="mini-btn" data-row="${i}">${esc(r.actionLabel || '定位节目')}</button>` : ''}
      </article>`;
    }).join('');
    list.scrollTop = 0;
  }
  async function run(success = '', preload = false) {
    if (controller) return;
    controller = new AbortController();
    const signal = controller.signal;
    warm.disabled = !preload;
    warm.textContent = preload ? '取消预加载' : '全场预加载';
    const ev = getCurrentProgramEvent()!;
    reviewMode(false);
    locate.classList.add('hidden');
    eventId = ev?.id;
    context = `${ev?.name || '当前演出'} · ${ev?.items?.length || 0} 条节目 · ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`;
    find('.check-context').textContent = context;
    tabs.replaceChildren();
    list.textContent = '正在检查节目、素材和输出设备…';
    status.textContent = '';
    copy.disabled = retry.disabled = true;
    try {
      const songs = getLibrarySongsSnapshot();
      const refs = showFileRefs(ev, songs);
      rows = await checkShow(ev, songs);
      if (!dialog.open) return;
      if (preload) {
        const snapshot = [...(ev?.items||[])];
        const results = await warmShow(snapshot,signal,(i,n)=>list.textContent='离屏检查与预加载 · '+i+' / '+n);
        if (!dialog.open) return;
        if (getCurrentProgramEvent() !== ev || snapshot.length !== ev.items.length || snapshot.some((it,i)=>ev.items[i]!==it))
          throw new Error('场次内容已改变，请重新自检');
        rows.push(...results);
      }
      rows.sort((a, b) => levels.indexOf(a.level) - levels.indexOf(b.level));
      const counts = Object.fromEntries(levels.map(level => [level, rows.filter(r => r.level === level).length]));
      tabs.innerHTML = ['all', ...levels].map(level => {
        const count = level === 'all' ? rows.length : counts[level];
        return `<button type="button" data-filter="${level}" ${count ? '' : 'disabled'}>${labels[level as keyof typeof labels] || '全部'} <b>${count}</b></button>`;
      }).join('');
      status.textContent = counts.err ? '请优先处理异常项' : counts.warn ? '请核对提醒项' : '检查通过，建议现场试播';
      const absent = new Set(rows.map(r => r.missingPath).filter(Boolean));
      missing = new Map([...refs].filter(([path]) => absent.has(path)));
      locate.classList.toggle('hidden', !missing.size);
      locate.textContent = '找回素材 · ' + missing.size;
      copy.disabled = false;
      show('all');
      if (success) status.textContent = success;
    } catch (err) {
      list.textContent = signal.aborted ? '已取消预加载，可重新自检' : '检查未完成 · ' + ((err as Error)?.message || err);
    } finally {
      controller = null;
      warm.textContent = '全场预加载';
      warm.disabled = !ev?.items?.length;
      retry.disabled = false;
    }
  }
  function reviewMode(on: boolean) {
    for (const el of [copy, retry, tabs, warm]) el.classList.toggle('hidden', on);
    for (const el of [back, apply]) el.classList.toggle('hidden', !on);
    find('h2').textContent = on ? '核对素材路径' : '演前自检';
    locate.textContent = on ? '重新选择' : '找回素材 · ' + missing.size;
  }
  function selectedMatches() {
    return [...list.querySelectorAll<HTMLElement>('[data-match]:checked')].map(el => matches[+el.dataset.match!]);
  }
  function updateCount() {
    const selected = selectedMatches();
    const count = selected.reduce((n, m) => n + m.links.length, 0);
    apply.disabled = !count;
    status.textContent = count ? '已选 ' + selected.length + ' 个文件 · ' + count + ' 处引用'
      : matches.some(m => !m.reason) ? '请勾选要找回的文件' : '没有可更新的文件，请重新选择';
    const pending = matches.filter(m => !m.reason && m.suggested && !selected.includes(m)).length;
    if (pending) status.textContent += ' · 另有 ' + pending + ' 个候选待核对';
  }
  function busy(on: boolean) {
    for (const el of [locate, retry, back, apply]) el.disabled = on;
    warm.disabled = on || !getCurrentProgramEvent()?.items?.length;
    tabs.inert = on;
    list.inert = on;
  }
  back.onclick = () => run();
  locate.onclick = async () => {
    if (document.body.classList.contains('live-locked')) {
      status.textContent = '现场已锁定，无法修改素材';
      return;
    }
    const extensions = [...new Set([...missing.keys()].map(fileExt).filter(Boolean))];
    busy(true);
    copy.disabled = true;
    let failure = '';
    try {
      const paths = await pickFiles(extensions, '选择移动后的素材（可多选，将一并核对同目录文件）');
      if (!paths.length || !dialog.open) return;
      status.textContent = '正在查找同目录素材…';
      const next = await findShowFiles(missing, paths, async paths => {
        try { return await probe('existing_files', { paths }); }
        catch { failure = '同目录查找未完成，仍可核对手选文件'; return []; }
      });
      const docs = next.filter(m => !m.reason && m.links.some(link => ['ppt','pdf'].includes(link.type!)));
      for (const [i, m] of docs.entries()) {
        if (!dialog.open) return;
        status.textContent = '核对文稿 ' + (i + 1) + ' / ' + docs.length + ' · ' + fileName(m.to!);
        const doc = m.links.find(link => ['ppt','pdf'].includes(link.type!));
        try {
          const count = doc!.type === 'pdf' ? await inspectPdfPages(m.to!)
            : (await probe('parse_pptx', { path: m.to! }))?.slides?.length;
          m.reason = checkPageCount(m.links, count);
          m.pages = count;
        } catch { m.reason = '无法核对文稿页数，请检查文件'; }
      }
      if (!dialog.open) return;
      matches = next;
      reviewMode(true);
      list.innerHTML = '<p class="check-detail">只更新本场路径，保留页序、备注和定时。歌词库和其他场次不受影响，更新后可撤销。</p>' +
        matches.map((m,i) => `<article class="check-match" data-level="${m.reason ? 'warn' : 'ok'}">
          <input type="checkbox" id="match-${i}" data-match="${i}" ${m.reason ? 'disabled' : m.suggested ? '' : 'checked'}>
          <div><label for="match-${i}"><strong>${esc(fileName(m.from))}</strong></label>
          <div class="check-detail">原 · ${esc(m.from)}</div>
          ${m.to && !m.reason ? `<div class="check-new">新 · ${esc(m.to)}</div>` : ''}
          <div class="check-detail">${m.links.some(l=>l.type==='lyrics') ? '含本场歌词背景 · ' : ''}${m.links.slice(0,6).map(l=>l.label).join('、')}${m.links.length>6 ? '…' : ''} · 共 ${m.links.length} 处引用</div></div>
          <span class="check-mark">${esc(m.reason || [m.suggested, m.pages && m.pages + ' 页'].filter(Boolean).join(' · ') || '同名匹配')}</span>
        </article>`).join('');
      list.scrollTop = 0;
    } catch (err) {
      failure = '素材查找未完成，请重新选择 · ' + ((err as Error)?.message || err);
    } finally {
      busy(false);
      copy.disabled = false;
      if (!apply.classList.contains('hidden')) updateCount();
      if (failure) status.textContent = failure;
    }
  };
  list.onchange = e => { if ((e.target as Element).matches('[data-match]')) updateCount(); };
  apply.onclick = async () => {
    const chosen = selectedMatches() as Match[];
    if (!chosen.length) return;
    busy(true);
    try {
      const paths = [...new Set(chosen.flatMap(m => [m.from, m.to]))];
      const available = new Set(await probe('existing_files', { paths }));
      if (!dialog.open) return;
      if (chosen.some(m => !available.has(m.to) || available.has(m.from))) {
        throw new Error('文件状态已变动，请返回自检');
      }
      const count = relinkShowFiles(eventId!, chosen);
      await run('已更新 ' + count + ' 处 · 关闭后可按 Ctrl+Z 撤销');
    } catch (err) {
      status.textContent = (err as Error)?.message || '更新失败，请重新自检';
    } finally {
      busy(false);
    }
  };
  tabs.onclick = e => {
    const btn = (e.target as Element).closest<HTMLElement>('[data-filter]');
    if (btn) show(btn.dataset.filter!);
  };
  list.onclick = e => {
    const btn = (e.target as Element).closest<HTMLElement>('[data-row]');
    if (!btn) return;
    const row = rows[+btn.dataset.row!];
    if (row.itemId) {
      const current = getCurrentProgramEvent();
      if (current?.id !== eventId || !current?.items.some(it => it.id === row.itemId)) {
        status.textContent = '节目已变动，请重新自检';
        return;
      }
      dialog.close();
      document.querySelector<HTMLElement>('.tab[data-module="program"]')?.click();
      requestAnimationFrame(() => revealProgramItem(row.itemId));
    } else if (row.action === 'review-notice' || row.action === 'prepare-missing') {
      dialog.close();
      reviewServicePart(eventId!, row.action === 'review-notice' ? 'notice' : 'pending');
    } else if (row.action === 'songdb') {
      dialog.close();
      document.dispatchEvent(new CustomEvent('sp:switch-module', { detail:'lyrics' }));
      document.getElementById('lyrics-songdb')?.click();
    } else if (row.action === 'fullscreen') {
      dialog.close();
      document.dispatchEvent(new CustomEvent('sp:open-output', { detail: { fullscreen: true } }));
    } else if (row.action === 'audio-tab') {
      dialog.close();
      document.dispatchEvent(new CustomEvent('sp:switch-module', { detail: 'audio' }));
    } else if (row.action === 'enable-guard') {
      setReplayGuard(true, false);
      run('已开启防重放保护');
    } else {
      dialog.close();
      document.getElementById('btn-settings')?.click();
      document.querySelector<HTMLElement>(`[data-pop-tab="${row.action}"]`)?.click();
    }
  };
  copy.onclick = async () => {
    const report = ['演前自检 · ' + context, ...rows.map(r =>
      [labels[r.level], r.label, r.title, r.detail].filter(Boolean).join(' · '))].join('\n');
    try {
      await navigator.clipboard.writeText(report);
      status.textContent = '报告已复制';
    } catch {
      const text = document.createElement('textarea');
      text.readOnly = true;
      text.value = report;
      text.setAttribute('aria-label', '自检报告');
      list.replaceChildren(text);
      text.select();
      status.textContent = '请按 Ctrl+C 复制报告';
    }
  };
  retry.onclick = () => run();
  warm.onclick = () => controller ? controller.abort() : run('',true);
  find('[data-close]').onclick = () => dialog.close();
  dialog.onclose = () => {
    controller?.abort();
    dialog.remove();
    lastFocus?.focus({ preventScroll: true });
  };
  document.body.appendChild(dialog);
  dialog.showModal();
  await run('',preload === true);
}

export function initPreShowCheck() {
  const run = () => runPreShowCheck().catch(err => toast('自检失败：' + ((err as Error)?.message || err)));
  document.getElementById('pg-preshow-check')?.addEventListener('click', run);
  document.getElementById('pg-preshow-check-quick')?.addEventListener('click', run);
}
