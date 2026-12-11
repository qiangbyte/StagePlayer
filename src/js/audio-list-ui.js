// 音频卡片列表渲染：只负责 DOM，数据和动作由宿主注入。
export function renderAudioList(host) {
  const { $, refreshAudioDirs, visibleAudioItems, currentPath, selectedSongPath, playing,
    setItemCache, esc, durationOf, fmtHms, cardLabel, getItemLoopMode, loopBtnMeta, getItemVocalCancel,
    vocalBtnMeta, getItemCue, cueBadgeText, resolveItemNote, cardVolLabel, paintMissing,
    scheduleDurProbe, checkMissing } = host;

  refreshAudioDirs();
  const list = $('audio-song-list') || $('audio-list');
  if (!list) return;
  const items = visibleAudioItems();
  const count = $('audio-card-count');
  if (count) count.textContent = `[${items.length}]`;
  if (!items.length) {
    list.innerHTML = `<div class="empty-tip">此目录暂无歌曲<br/>
      <button type="button" class="mini-btn primary" id="audio-empty-import" style="margin-top:10px">导入音频</button>
      <div style="font-size:12px;opacity:.7;margin-top:8px">或切换左侧目录 · 也可直接拖文件进来</div>
    </div>`;
    list.querySelector('#audio-empty-import')?.addEventListener('click', () => {
      document.dispatchEvent(new CustomEvent('sp:import-audio'));
    });
    return;
  }
  setItemCache(new Map());
  try {
  list.innerHTML = items.map((it) => {
    const on = it.path === currentPath;
    const sel = it.path === selectedSongPath || on;
    const keyboardSel = it.path === selectedSongPath && !on;
    const dur = durationOf(it.path);
    const label = cardLabel(it);
    const mode = getItemLoopMode(it.path);
    const lm = loopBtnMeta(mode);
    const vocalOn = getItemVocalCancel(it.path);
    const vm = vocalBtnMeta(vocalOn);
    const cue = getItemCue(it.path);
    const badge = cueBadgeText(cue);
    const note = resolveItemNote(it.path);
    const volInfo = cardVolLabel(it.path);
    const tipBits = [
      label, badge, note,
      vocalOn ? '仅伴奏' : '',
      mode === 'stop' ? '播完即停' : mode === 'one' ? '单曲循环' : '',
    ].filter(Boolean).join(' · ');
    const loopCls = mode === 'one' ? 'loop-one' : mode === 'stop' ? 'loop-stop' : '';
    const stateBadge = on
      ? (playing
        ? '<div class="audio-card-playing-badge" aria-live="polite">播放中</div>'
        : '<div class="audio-card-paused-badge" aria-live="polite">已暂停</div>')
      : '';
    const metaBadges = [
      vocalOn ? '<span class="audio-card-chip">仅伴奏</span>' : '',
      mode === 'stop' ? '<span class="audio-card-chip is-stop">播完即停</span>' : '',
    ].filter(Boolean).join('');
    return `
    <div class="audio-card ${sel ? 'active' : ''} ${keyboardSel ? 'keyboard-selected' : ''} ${on ? 'current' : ''} ${on && playing ? 'playing' : ''} ${loopCls} ${vocalOn ? 'vocal-on' : ''} ${volInfo.preset ? 'has-vol-preset' : ''}" data-path="${esc(it.path)}" title="${esc(tipBits)}">
      <div class="audio-card-body">
        <div class="audio-card-top">
          <span class="audio-card-vol ${volInfo.preset ? 'is-preset' : ''}" title="${esc(volInfo.title)}">${esc(volInfo.text)}</span>
          <div class="audio-card-actions">
            <button type="button" class="audio-card-rename" data-act="rename" title="重命名显示名">✎</button>
            <button type="button" class="audio-card-note-btn" data-act="note" title="编辑备注">📝</button>
            <button type="button" class="audio-card-vocal ${vm.cls}" data-act="vocal" title="${esc(vm.title)}">${vm.icon}</button>
            <button type="button" class="audio-card-go ${lm.cls}" data-act="loop" title="${esc(lm.title)}">${lm.icon}</button>
          </div>
        </div>
        ${stateBadge}
        <div class="audio-card-name">${esc(label)}</div>
        ${note ? `<div class="audio-card-note" title="${esc(note)}">${esc(note)}</div>` : ''}
        ${badge ? `<div class="audio-card-cue">${esc(badge)}</div>` : ''}
        ${metaBadges ? `<div class="audio-card-chips">${metaBadges}</div>` : ''}
      </div>
      <div class="audio-card-foot">
        <span class="audio-card-dur mono">${fmtHms(dur)}</span>
        <button type="button" class="card-del" data-act="del" title="从列表移除（不删除电脑上的文件）">✕</button>
      </div>
    </div>`;
  }).join('');
  } finally {
    setItemCache(null);
  }
  paintMissing();
  scheduleDurProbe(items.map((it) => it.path));
  checkMissing(items.map((it) => it.path));
}
