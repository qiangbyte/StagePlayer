import type { Mixer, Change, Rehearsal, Transition, VideoFrame } from './stage.js';
// 仅供没有 Tauri 的浏览器演练，桌面端不加载。
export function rehearse(state: Mixer, change: Change): Rehearsal {
  const reject = () => ({state, error:'画面指令无效或预监已变化'});
  const mixer = structuredClone(state);
  const auto = change.take === 'auto';
  const take = auto ? undefined : change.take as Transition | undefined;
  const video = change.video;
  const release = change.frozen === false || change.toggle === 'frozen';
  const actions = [change.manual, change.frozen, change.black, change.toggle, take,
    change.preview, change.sync || undefined, change.discard || undefined, video];
  if (actions.filter(v => v != null).length !== 1 ||
      (auto && !change.preview && !release) ||
      (change.preview && typeof change.preview.kind !== 'string') ||
      (take && (!['smooth','none'].includes(take) || state.frozen || !state.pending)) ||
      (change.discard && !state.pending) ||
      (change.clock && !change.sync && !change.discard && !change.take
        && change.frozen !== false && change.toggle !== 'frozen')) return reject();
  if ((take || change.discard || video || (auto && release && state.frozen && state.pending && !state.manual))
      && change.previewRevision !== state.preview_revision) return reject();
  if (change.toggle) {
    if (!['manual','frozen','black'].includes(change.toggle)) return reject();
    change[change.toggle] = !state[change.toggle];
  }
  if (change.manual === false && state.manual && state.pending) return reject();
  const restored = structuredClone(state.program);
  if (change.clock?.frame === state.frame && restored.kind === 'video' && restored.path === change.clock.path) {
    const {t, playing, volume, loop} = change.clock;
    Object.assign(restored, {startAt:Math.max(0,t), autoplay:playing, restart:false});
    if (volume != null) restored.volume = volume;
    if (loop != null) restored.loop = loop;
  }
  if (change.clock && (take || change.frozen === false || change.toggle === 'frozen')
      && mixer.preview.kind === 'video' && mixer.preview.path === change.clock.path) {
    Object.assign(mixer.preview, {startAt:Math.max(0, change.clock.t), autoplay:change.clock.playing, restart:false});
  }
  for (const key of ['manual','frozen','black'] as const) if (key in change) mixer[key] = change[key]!;
  if (change.discard || change.preview) {
    mixer.selection_revision = mixer.preview_revision = state.revision + 1;
    mixer.preview = change.discard ? restored : structuredClone(change.preview!);
    mixer.pending = !change.discard;
  }
  if (video) {
    const {action, value, path} = video;
    if (video.bus !== (state.manual || state.pending ? 'pvw' : 'pgm') ||
        mixer.preview.kind !== 'video' || mixer.preview.path !== path ||
        (state.frozen && !state.manual && !state.pending)) return reject();
    const patch: Partial<VideoFrame> = {restart:false};
    if (action === 'restart') Object.assign(patch, {startAt:0, autoplay:true});
    else if (action === 'stop') Object.assign(patch, {startAt:0, autoplay:false});
    else if (['play','pause'].includes(action)) patch.autoplay = action === 'play';
    else if (action === 'seek' && Number.isFinite(value) && value >= 0) patch.startAt = value;
    else if (action === 'volume' && Number.isFinite(value) && value >= 0 && value <= 1) patch.volume = value;
    else if (action === 'loop' && typeof value === 'boolean') patch.loop = value;
    else return reject();
    if (state.manual && !state.pending && patch.startAt == null && Number.isFinite(video.position)) {
      patch.startAt = Math.max(0,video.position!);
    }
    Object.assign(mixer.preview, patch);
    if (state.manual || state.pending) {
      mixer.pending = true;
      mixer.preview_revision = state.revision + 1;
    } else Object.assign(mixer.program, patch);
  }
  const publish = take || (auto && !mixer.manual && !mixer.frozen &&
    (change.preview || (state.frozen && mixer.pending)));
  if (publish) {
    mixer.program = structuredClone(mixer.preview);
    mixer.pending = false;
    mixer.frame++;
  }
  const {frame, black, frozen} = mixer;
  const revision = ++mixer.revision;
  const liveVideo = mixer.pending ? undefined : video;
  const send = liveVideo || publish || change.sync || 'black' in change || 'frozen' in change;
  return {state:mixer, output:!!send, message:send ? {
    ...(change.sync ? restored : publish ? mixer.program : {}),
    __stage:{revision, frame, black, frozen, video:liveVideo, transition:take},
  } : null};
}
