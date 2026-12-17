// 仅供没有 Tauri 的浏览器演练，桌面端不加载。
export function rehearse(state, change) {
  const mixer = structuredClone(state);
  if (change.toggle) change[change.toggle] = !state[change.toggle];
  if (change.discard || change.preview) mixer.preview_revision = state.revision + 1;
  const wasFrozen = mixer.frozen;
  if (change.clock && mixer.program.path === change.clock.path) {
    const {t, playing, volume, loop} = change.clock;
    Object.assign(mixer.program, {startAt:t, autoplay:playing, restart:false, volume, loop});
  }
  for (const key of ['manual','frozen','black']) if (key in change) mixer[key] = change[key];
  if (change.discard) {
    mixer.preview = structuredClone(mixer.program);
    mixer.pending = false;
  }
  if (change.preview) {
    mixer.preview = change.preview;
    mixer.pending = true;
  }
  const publish = !!change.take || (!mixer.manual && !mixer.frozen &&
    (!!change.preview || (wasFrozen && mixer.pending)));
  if (publish) {
    mixer.program = structuredClone(mixer.preview);
    mixer.pending = false;
    mixer.frame++;
  }
  const { frame, black, frozen } = mixer;
  const revision = ++mixer.revision;
  const video = !mixer.pending && !frozen ? change.video : undefined;
  const send = video || publish || change.sync || 'black' in change || 'frozen' in change;
  return {state:mixer, output:send, message:send ? {
    ...(publish || change.sync ? mixer.program : {}),
    __stage:{revision, frame, black, frozen, video, transition:change.take},
  } : null};
}
