import { toast } from './util.js';

export type ReplayScope = 'program' | 'audio' | 'video';

export interface ReplayGuardCheck {
  scope: ReplayScope;
  /** Scope partition (e.g. eventId for program, 'lib' for audio/video). */
  group?: string;
  key: string | number | null | undefined;
  /** Currently active key inside the same scope; clicking it again is never blocked. */
  currentKey?: string | number | null | undefined;
  label?: string;
  /** CSS selector(s) of card element(s) to shake when blocked. */
  selectors?: string[];
  /** Custom hint suffix appended after 「name」已播过 · */
  hint?: string;
}

const COOLDOWN_MS = 500;
const CONFIRM_WINDOW_MS = 3500;

let replayGuardOn = false;
const playedByScope = new Map<string, Set<string>>();
let pending: { scopeKey: string; key: string; readyAt: number; until: number } | null = null;

function bucketKey(scope: ReplayScope, group = 'lib') {
  return `${scope}:${group || 'lib'}`;
}

function getBucket(scope: ReplayScope, group = 'lib', create = false): Set<string> | null {
  const bk = bucketKey(scope, group);
  let set = playedByScope.get(bk);
  if (!set && create) {
    set = new Set();
    playedByScope.set(bk, set);
  }
  return set || null;
}

export function isReplayGuardOn() {
  return replayGuardOn;
}

export function isReplayPlayed(scope: ReplayScope, key: string | number | null | undefined, group = 'lib') {
  if (!replayGuardOn || key == null || key === '') return false;
  return !!getBucket(scope, group, false)?.has(String(key));
}

export function markReplayPlayed(scope: ReplayScope, key: string | number | null | undefined, group = 'lib') {
  if (!replayGuardOn || key == null || key === '') return;
  if (pending?.scopeKey === bucketKey(scope, group)) clearReplayPending();
  getBucket(scope, group, true)!.add(String(key));
}

export function resetReplayBucket(scope: ReplayScope, group = 'lib', seedKey?: string | number | null) {
  if (pending?.scopeKey === bucketKey(scope, group)) clearReplayPending();
  const set = new Set<string>();
  if (seedKey != null && seedKey !== '') set.add(String(seedKey));
  playedByScope.set(bucketKey(scope, group), set);
}

export function setReplayGuardState(
  next: boolean,
  opts: { silent?: boolean; seedProgram?: { eventId?: string; activeId?: string | number | null } } = {},
) {
  if (replayGuardOn === next) return replayGuardOn;
  replayGuardOn = next;
  clearReplayPending();
  if (replayGuardOn) {
    playedByScope.clear();
    if (opts.seedProgram?.eventId) {
      resetReplayBucket('program', opts.seedProgram.eventId, opts.seedProgram.activeId);
    }
    if (!opts.silent) {
      toast('防重放已开启，已播内容需再次确认', 2200);
    }
  } else if (!opts.silent) {
    toast('防重放已关闭，可自由重播', 1800);
  }
  document.dispatchEvent(new CustomEvent('sp:replay-guard-changed', { detail: { on: replayGuardOn } }));
  return replayGuardOn;
}

export function toggleReplayGuardState(
  seedProgram?: { eventId?: string; activeId?: string | number | null },
) {
  return setReplayGuardState(!replayGuardOn, { silent: false, seedProgram });
}

const warnTimers = new WeakMap<HTMLElement, number>();

function triggerWarnShake(selectors: string[]) {
  let shown = false;
  for (const sel of selectors) {
    try {
      document.querySelectorAll<HTMLElement>(sel).forEach((el) => {
        if (!el.getClientRects().length) return;
        shown = true;
        el.scrollIntoView({block: 'nearest', inline: 'nearest', behavior: 'instant'});
        clearTimeout(warnTimers.get(el));
        el.classList.remove('is-replay-warn');
        void el.offsetWidth;
        el.classList.add('is-replay-warn');
        warnTimers.set(el, window.setTimeout(() => {
          el.classList.remove('is-replay-warn');
          warnTimers.delete(el);
        }, 700));
      });
    } catch { /* ignore invalid selector */ }
  }
  return shown;
}

/**
 * Returns true if the click should be blocked (intercepted by replay guard).
 * First click on a played item starts a 500ms cooldown + 3.5s confirmation window.
 * Rapid double-clicks within 500ms are still blocked.
 */
export function guardReplayClick(check: ReplayGuardCheck): boolean {
  if (!replayGuardOn || check.key == null || check.key === '') return false;
  const key = String(check.key);
  const group = check.group || 'lib';
  if (check.currentKey != null && String(check.currentKey) === key) {
    clearReplayPending();
    return false;
  }
  const sk = bucketKey(check.scope, group);

  if (!isReplayPlayed(check.scope, key, group)) {
    clearReplayPending();
    return false;
  }

  const now = performance.now();
  if (pending && pending.scopeKey === sk && pending.key === key) {
    if (now >= pending.readyAt && now < pending.until) {
      clearReplayPending();
      return false;
    }
    if (now < pending.readyAt) {
      return true;
    }
  }

  clearReplayPending();
  pending = {
    scopeKey: sk,
    key,
    readyAt: now + COOLDOWN_MS,
    until: now + CONFIRM_WINDOW_MS,
  };
  document.addEventListener('sp:module-change', clearReplayPending);
  if (check.selectors && triggerWarnShake(check.selectors)) return true;
  // 快捷键切歌时，目标卡片可能不在当前面板。
  const name = check.label || '该条目';
  const hint = check.hint || '请间隔半秒再点一次重播';
  toast(`「${name}」已播过 · ${hint}`, 3000);
  return true;
}

export function clearReplayPending() {
  pending = null;
  document.removeEventListener('sp:module-change', clearReplayPending);
}

export function syncReplayGuardButton(btn: HTMLElement | null | undefined) {
  if (!btn) return;
  const on = replayGuardOn;
  btn.textContent = '防重放';
  btn.setAttribute('aria-label', '防重放');
  btn.title = on ? '防重放已开启，已播卡片抖动后再点一次即可重播。点击关闭并清除本轮标记'
    : '点击开启防重放，节目单、音频库和视频库同步生效，不影响自动循环';
  btn.setAttribute('aria-pressed', String(on));
  btn.classList.toggle('is-on', on);
}
