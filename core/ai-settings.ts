export type Vendor = 'deepseek' | 'qwen' | 'chatgpt';
export type AiState = Record<Vendor, {label: string; hasKey: boolean; keyHint: string; model: string; defaultModel: string}> & {
  provider: Vendor; local: {hasKey: boolean; mode: string; modeLabel: string; baseUrl: string; defaultUrl: string; model: string; defaultModel: string}
};
export interface AiInput {provider?: string; vendor?: string; apiKey?: string | null; model?: string | null; clearKey?: boolean;
  localPreprocess?: string; localBaseUrl?: string | null; localModel?: string | null}
// 系统级 AI 配置：设置弹窗统一管理 DeepSeek / 千问 / ChatGPT，各模块共用 ai.json

import { invoke, toast } from './util.js';
import { uiConfirm } from './ui-dialog.js';

export const VENDOR_LABEL: Record<string,string> = { deepseek: 'DeepSeek', qwen: '千问', chatgpt: 'ChatGPT' };
export const VENDOR_MODELS: Record<string,string[]> = {
  deepseek: ['deepseek-chat', 'deepseek-reasoner'],
  qwen: ['qwen3.8-flash', 'qwen3.8-max', 'qwen3.7-plus'],
  chatgpt: ['gpt-6-luna', 'GPT-6-Luna', 'GPT-5.6-Terra'],
};

let aiState: AiState | null = null;
const listeners = new Set<(state: AiState | null) => void>();

export function getAiState() {
  return aiState;
}

export function onAiSettingsChange(fn: (state: AiState | null) => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function emit() {
  for (const fn of listeners) {
    try { fn(aiState); } catch { /* ignore */ }
  }
}

export async function loadAiSettings() {
  try {
    aiState = await invoke('ai_settings_get');
  } catch (err) {
    console.warn('[ai] load failed', err);
    return null;
  }
  emit();
  return aiState;
}

export function curProvider() {
  return aiState?.provider || 'deepseek';
}

export function providerSummary() {
  if (!aiState) return 'AI 未加载';
  const p = aiState.provider || 'deepseek';
  const vs = aiState[p];
  if (!vs) return 'AI 未配置';
  return `${vs.label}：${vs.hasKey ? `已保存 ${vs.keyHint}` : '未设置 Key'}`;
}

function $(id: string) {
  return document.getElementById(id)!;
}

function paintSettingsForm() {
  if (!aiState) return;
  const p = aiState.provider || 'deepseek';
  const vs = aiState[p];
  if ($('ai-provider')) ($('ai-provider') as HTMLSelectElement).value = p;
  if ($('ai-model')) {
    ($('ai-model') as HTMLInputElement).value = vs?.model || vs?.defaultModel || '';
    ($('ai-model') as HTMLInputElement).placeholder = `模型，默认 ${vs?.defaultModel || ''}`;
  }
  if ($('ai-model-list')) {
    $('ai-model-list').innerHTML = (VENDOR_MODELS[p] || [])
      .map((m) => `<option value="${m}"></option>`).join('');
  }
  if ($('ai-key')) {
    ($('ai-key') as HTMLInputElement).value = '';
    ($('ai-key') as HTMLInputElement).placeholder = `${vs?.label || 'AI'} API Key（只保存在本机）`;
  }
  if ($('ai-key-state')) {
    $('ai-key-state').textContent = providerSummary();
    $('ai-key-state').classList.toggle('is-ok', !!vs?.hasKey);
  }
  if ($('ai-hint')) {
    $('ai-hint').textContent = p === 'chatgpt'
      ? 'ChatGPT：识谱看图、生成背景图需要它；网络不稳时可把「当前服务」切到 DeepSeek 做找词/总结。'
      : '当前服务用于：转写总结、精修、AI 找词等文本任务。歌谱「看图识词」仍需配置 ChatGPT Key。';
  }
  // 本地预处理（与转写共用）
  const loc = aiState.local;
  if (loc) {
    if ($('ai-local-mode')) ($('ai-local-mode') as HTMLSelectElement).value = loc.mode || 'off';
    if ($('ai-local-url')) ($('ai-local-url') as HTMLInputElement).value = loc.baseUrl || loc.defaultUrl || '';
    if ($('ai-local-model')) ($('ai-local-model') as HTMLInputElement).value = loc.model || loc.defaultModel || '';
  }
}

export async function setAiProvider(provider: string) {
  aiState = await invoke('ai_settings_set', { input: { provider } });
  paintSettingsForm();
  emit();
  return aiState;
}

export async function saveAiVendorCreds({ vendor, apiKey, model }: AiInput = {}) {
  const v = vendor || curProvider();
  aiState = await invoke('ai_settings_set', {
    input: {
      vendor: v,
      apiKey: apiKey || null,
      model: model || null,
      provider: v,
    },
  });
  paintSettingsForm();
  emit();
  return aiState;
}

export async function clearAiVendorKey(vendor?: string) {
  const v = vendor || curProvider();
  aiState = await invoke('ai_settings_set', { input: { vendor: v, clearKey: true } });
  paintSettingsForm();
  emit();
  return aiState;
}

export async function saveAiLocalSettings() {
  const mode = ($('ai-local-mode') as HTMLSelectElement)?.value || 'off';
  const baseUrl = ($('ai-local-url') as HTMLInputElement)?.value?.trim() || '';
  const model = ($('ai-local-model') as HTMLInputElement)?.value?.trim() || '';
  aiState = await invoke('ai_settings_set', {
    input: {
      localPreprocess: mode,
      localBaseUrl: baseUrl || null,
      localModel: model || null,
    },
  });
  paintSettingsForm();
  emit();
  return aiState;
}

/** 打开设置弹窗并切到 AI 页 */
export function openAiSettingsTab() {
  const pop = $('settings-pop');
  if (!pop) return;
  pop.classList.remove('hidden');
  pop.querySelectorAll<HTMLElement>('.pop-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.popTab === 'ai');
  });
  pop.querySelectorAll<HTMLElement>('.pop-pane').forEach((pane) => {
    pane.classList.toggle('hidden', pane.dataset.popPane !== 'ai');
  });
  loadAiSettings().then(() => paintSettingsForm());
}

export function initAiSettingsPanel() {
  onAiSettingsChange(() => paintSettingsForm());

  $('ai-provider')?.addEventListener('change', async (e) => {
    try {
      await setAiProvider((e.target as HTMLInputElement).value);
      toast(`已切换到 ${VENDOR_LABEL[(e.target as HTMLInputElement).value] || (e.target as HTMLInputElement).value}`);
    } catch (err) {
      toast('切换失败：' + ((err as Error)?.message || err));
    }
  });

  $('ai-key-save')?.addEventListener('click', async () => {
    const vendor = ($('ai-provider') as HTMLSelectElement)?.value || curProvider();
    const key = ($('ai-key') as HTMLInputElement)?.value?.trim() || '';
    const model = ($('ai-model') as HTMLInputElement)?.value?.trim() || '';
    try {
      await saveAiVendorCreds({ vendor, apiKey: key || null, model: model || null });
      if ($('ai-key')) ($('ai-key') as HTMLInputElement).value = '';
      toast(key ? 'API Key 已保存到本机' : '设置已保存');
    } catch (err) {
      toast('保存失败：' + ((err as Error)?.message || err));
    }
  });

  $('ai-key-clear')?.addEventListener('click', async () => {
    const vs = aiState?.[curProvider()];
    if (!vs?.hasKey) return toast('当前服务没有已保存的 Key');
    if (!(await uiConfirm(`从本机删除已保存的 ${vs.label} API Key？`, {
      title: '清除 API Key', okText: '删除', danger: true,
    }))) return;
    try {
      await clearAiVendorKey();
      toast('已清除 Key');
    } catch (err) {
      toast('清除失败：' + ((err as Error)?.message || err));
    }
  });

  $('ai-local-save')?.addEventListener('click', async () => {
    try {
      const st = await saveAiLocalSettings();
      const mode = st?.local?.mode || 'off';
      toast(mode === 'off' ? '已关闭本地预处理' : `已保存：${st.local?.modeLabel || mode}`);
    } catch (err) {
      toast('保存失败：' + ((err as Error)?.message || err));
    }
  });

  // 打开设置时或切换到 AI 页时刷新
  document.getElementById('btn-settings')?.addEventListener('click', () => {
    setTimeout(() => {
      const pane = document.querySelector<HTMLElement>('.pop-pane[data-pop-pane="ai"]');
      if (pane && !pane.classList.contains('hidden')) loadAiSettings();
    }, 0);
  });
  document.querySelector<HTMLElement>('.pop-tab[data-pop-tab="ai"]')?.addEventListener('click', () => {
    loadAiSettings();
  });

  loadAiSettings();
}
