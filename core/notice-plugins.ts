import { invoke, toast } from './util.js';

export function initNoticePlugins(modal: HTMLElement, input: HTMLInputElement) {
  const el = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const panel = el<HTMLDetailsElement>('notice-plugins');
  if (!panel || !window.__TAURI__?.core?.invoke) return;
  const file = el<HTMLInputElement>('plugin-file');
  const read = el<HTMLInputElement>('plugin-read');
  const list = el<HTMLSelectElement>('plugin-list');
  const load = el<HTMLButtonElement>('plugin-load');
  const apply = el<HTMLButtonElement>('plugin-apply');
  const unload = el<HTMLButtonElement>('plugin-unload');
  let busy = false;
  let revision = 0;
  panel.hidden = false;
  // 即使重新打开后文字相同，也丢弃上一次弹窗的结果。
  new MutationObserver(() => revision++).observe(modal, { attributes: true, attributeFilter: ['class'] });
  input.addEventListener('input', () => revision++);
  file.onchange = () => { read.checked = false; };

  async function run(action: () => Promise<void>) {
    if (busy) return;
    busy = true;
    load.disabled = file.disabled = read.disabled = list.disabled = apply.disabled = unload.disabled = true;
    try {
      await action();
    } catch (err) {
      toast('通知插件：' + err);
    } finally {
      busy = false;
      load.disabled = file.disabled = read.disabled = list.disabled = false;
      apply.disabled = unload.disabled = !list.value;
    }
  }

  async function refresh(selected = list.value) {
    const plugins = await invoke('plugin_list');
    list.replaceChildren();
    for (const p of plugins) {
      const option = new Option(p.name + ' ' + p.version + (p.reads ? ' · 读取草稿' : ' · 无权限'), p.id);
      option.dataset.reads = String(p.reads);
      option.title = p.id;
      list.add(option);
      if (selected === p.id) list.value = p.id;
    }
    if (!list.length) list.add(new Option('本次运行尚未加载插件', ''));
  }

  panel.ontoggle = () => { if (panel.open) run(() => refresh()); };
  load.onclick = () => run(async () => {
    const manifest = file.files![0];
    if (!manifest || manifest.size > 16384) return toast('请选择不超过 16 KiB 的 JSON 插件清单');
    const info = await invoke('plugin_load', { source: await manifest.text(), allowRead: read.checked });
    read.checked = false;
    file.value = '';
    await refresh(info.id);
  });
  unload.onclick = () => run(async () => {
    await invoke('plugin_unload', { id: list.value });
    await refresh();
  });
  apply.onclick = () => run(async () => {
    const before = input.value;
    const token = revision;
    const draft = list.selectedOptions[0].dataset.reads === 'true' ? before : null;
    const result = await invoke('plugin_apply', { id: list.value, draft });
    if (token !== revision || input.value !== before || modal.classList.contains('hidden')) return;
    input.value = result;
    input.focus();
  });
}
