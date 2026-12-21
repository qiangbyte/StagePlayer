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
  getBucket(scope, group, true)!.add(String(key));
}

export function resetReplayBucket(scope: ReplayScope, group = 'lib', seedKey?: string | number | null) {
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
  pending = null;
  if (replayGuardOn) {
    playedByScope.clear();
    if (opts.seedProgram?.eventId) {
      resetReplayBucket('program', opts.seedProgram.eventId, opts.seedProgram.activeId);
    }
    if (!opts.silent) {
      toast('已开启防重放（未播条目单击即播，已播条目需间隔半秒再点一次重播）', 3600);
    }
  } else if (!opts.silent) {
    toast('已切回彩排模式 · 可自由重播所有节目与音视频', 2200);
  }
  document.dispatchEvent(new CustomEvent('sp:replay-guard-changed', { detail: { on: replayGuardOn } }));
  return replayGuardOn;
}

export function toggleReplayGuardState(
  seedProgram?: { eventId?: string; activeId?: string | number | null },
) {
  return setReplayGuardState(!replayGuardOn, { silent: false, seedProgram });
}

function triggerWarnShake(selectors: string[]) {
  for (const sel of selectors) {
    try {
      document.querySelectorAll<HTMLElement>(sel).forEach((el) => {
        el.classList.remove('is-replay-warn');
        void el.offsetWidth;
        el.classList.add('is-replay-warn');
        setTimeout(() => el.classList.remove('is-replay-warn'), 700);
      });
    } catch { /* ignore invalid selector */ }
  }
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
  if (check.currentKey != null && String(check.currentKey) === key) return false;
  const sk = bucketKey(check.scope, group);

  if (!isReplayPlayed(check.scope, key, group)) {
    if (pending && pending.scopeKey === sk) pending = null;
    return false;
  }

  const now = performance.now();
  if (pending && pending.scopeKey === sk && pending.key === key) {
    if (now >= pending.readyAt && now < pending.until) {
      pending = null;
      return false;
    }
    if (now < pending.readyAt) {
      return true;
    }
  }

  pending = {
    scopeKey: sk,
    key,
    readyAt: now + COOLDOWN_MS,
    until: now + CONFIRM_WINDOW_MS,
  };
  if (check.selectors?.length) triggerWarnShake(check.selectors);
  const name = check.label || '该条目';
  const hint = check.hint || '请间隔半秒再点一次重播';
  toast(`「${name}」已播过 · ${hint}`, 3000);
  return true;
}

export function clearReplayPending() {
  pending = null;
}

export function syncReplayGuardButton(btn: HTMLElement | null | undefined, labels = { on: '防重放中', off: '防重放关' }) {
  if (!btn) return;
  const on = replayGuardOn;
  btn.textContent = on ? labels.on : labels.off;
  btn.setAttribute('aria-pressed', String(on));
  btn.classList.toggle('is-on', on);
  btn.classList.toggle('accent', on);
}
