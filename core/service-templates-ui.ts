// 自定义聚会流程模板管理器（周三祷告会 / 圣诞特会 / 受难周等）

import { esc, lsSet, toast } from './util.js';
import { uiConfirm } from './ui-dialog.js';
import { pruneDraftKind } from './service-drafts.js';
import {
  getCustomTemplates, saveCustomTemplate, deleteCustomTemplate,
  isWorshipPart, isSermonPart,
} from './service-plan.js';

// 预设快捷模板（一键填充再微调）
const QUICK_PRESETS = [
  {
    name: '周三祷告会',
    parts: [
      ['worship', '敬拜赞美', '敬拜 · PPT 转歌词'],
      ['sermon', '信息分享', '分享 · 翻页笔'],
      ['part_pray', '同心祷告', '固定'],
      ['notice', '家事通知', '可沿用或跳过'],
    ],
  },
  {
    name: '圣诞特会',
    parts: [
      ['part_open', '开场序幕', '固定'],
      ['worship', '圣诞敬拜', '敬拜 · PPT 转歌词'],
      ['part_program', '特会节目', '固定'],
      ['sermon', '圣诞信息', '信息 · 翻页笔'],
      ['part_bless', '呼召与祝福', '固定'],
    ],
  },
  {
    name: '受难周默想',
    parts: [
      ['worship', '默想诗歌', '敬拜 · PPT 转歌词'],
      ['part_scripture', '经文诵读', '固定'],
      ['sermon', '十架信息', '信息 · 翻页笔'],
      ['part_communion', '圣餐礼', '固定'],
    ],
  },
];

const ROLE_OPTIONS = [
  ['fixed', '常规环节（下次可沿用）', '固定'],
  ['worship', '敬拜诗歌（PPT 转歌词 / 贴歌单）', '敬拜 · PPT 转歌词'],
  ['sermon', '证道分享（翻页笔保护锁定）', '分享 · 翻页笔'],
  ['notice', '通知（可沿用或跳过）', '可沿用或跳过'],
];

function roleOfKey(key: string) {
  if (isWorshipPart(key)) return 'worship';
  if (isSermonPart(key)) return 'sermon';
  if (key === 'notice') return 'notice';
  return 'fixed';
}

function buildKeyForRole(role: string, usedKeys: Set<string>) {
  if (role === 'notice' && !usedKeys.has('notice')) return 'notice';
  const prefix = role === 'worship' ? 'worship' : role === 'sermon' ? 'sermon' : 'part';
  if ((prefix === 'worship' || prefix === 'sermon') && !usedKeys.has(prefix)) return prefix;
  let n = 1;
  while (usedKeys.has(`${prefix}_${n}`)) n++;
  return `${prefix}_${n}`;
}

/**
 * 打开「自定义聚会流程模板」管理弹窗
 * @param {string} [initialId] 若当前选中的是自定义模板，默认载入编辑
 * @returns {Promise<{ changed: boolean, selectedId?: string }>}
 */
export function openServiceTemplateManager(initialId = '') {
  return new Promise<{changed: boolean; selectedId?: string}>((resolve) => {
    const mask = document.createElement('div');
    mask.className = 'sp-modal-mask';
    mask.id = 'svc-tpl-modal';
    mask.innerHTML = `<div class="sp-modal-card svc-tpl-card" role="dialog" aria-modal="true" aria-label="自定义聚会流程模板">
      <header>
        <strong>自定义聚会流程模板</strong>
        <span>除主日 / 安息日外，可为祷告会、特会、节日聚会建专属流程</span>
        <button type="button" class="mini-btn" data-act="close">关闭</button>
      </header>
      <div class="svc-tpl-body">
        <div class="svc-tpl-saved" id="svc-tpl-saved"></div>
        <div class="svc-tpl-saved">
          <span class="muted" style="font-size:12px">快捷套用：</span>
          ${QUICK_PRESETS.map((p, i) => `<button type="button" class="mini-btn" data-preset="${i}">＋ ${esc(p.name)}</button>`).join('')}
        </div>
        <div class="svc-tpl-name-row">
          <label for="svc-tpl-name" style="font-size:13px;white-space:nowrap">模板名称</label>
          <input id="svc-tpl-name" type="text" maxlength="20" placeholder="例如：周三祷告会 / 圣诞特会" />
          <button type="button" class="mini-btn" id="svc-tpl-new">新建空白</button>
        </div>
        <div class="svc-tpl-parts" id="svc-tpl-parts"></div>
        <div>
          <button type="button" class="mini-btn" id="svc-tpl-add-part">＋ 增加一个环节</button>
        </div>
      </div>
      <footer class="svc-tpl-foot">
        <button type="button" class="btn danger" id="svc-tpl-del" hidden>删除此模板</button>
        <div class="svc-sl-foot-right">
          <button type="button" class="btn" data-act="close">取消</button>
          <button type="button" class="btn primary" id="svc-tpl-save">保存模板并选用</button>
        </div>
      </footer>
    </div>`;

    let changed = false;
    let editingId = '';
    let draftRows: {key?: string; title: string; role: string}[] = [
      { title: '敬拜诗歌', role: 'worship' },
      { title: '信息分享', role: 'sermon' },
      { title: '祷告祝福', role: 'fixed' },
    ];

    const savedBox = mask.querySelector<HTMLElement>('#svc-tpl-saved')!;
    const nameEl = mask.querySelector<HTMLInputElement>('#svc-tpl-name')!;
    const partsBox = mask.querySelector<HTMLElement>('#svc-tpl-parts')!;
    const delBtn = mask.querySelector<HTMLButtonElement>('#svc-tpl-del')!;

    const loadTemplate = (tpl: ReturnType<typeof getCustomTemplates>[number] | null) => {
      if (!tpl) {
        editingId = '';
        nameEl.value = '';
        draftRows = [
          { key: 'worship', title: '敬拜诗歌', role: 'worship' },
          { key: 'sermon', title: '信息分享', role: 'sermon' },
          { key: 'part_1', title: '祷告祝福', role: 'fixed' },
        ];
      } else {
        editingId = tpl.id;
        nameEl.value = tpl.name;
        draftRows = tpl.parts.map(([k, title]) => ({ key: k, title, role: roleOfKey(k) }));
      }
      paint();
    };

    const syncInputsToDraft = () => {
      partsBox.querySelectorAll<HTMLElement>('.svc-tpl-part-row').forEach((row, i) => {
        if (!draftRows[i]) return;
        draftRows[i].title = row.querySelector('input')?.value || '';
        draftRows[i].role = row.querySelector('select')?.value || 'fixed';
      });
    };

    const paint = () => {
      const list = getCustomTemplates();
      savedBox.innerHTML = `<span class="muted" style="font-size:12px">已保存模板：</span>` + (
        list.length
          ? list.map((t) => `<span class="svc-tpl-chip ${t.id === editingId ? 'active' : ''}">
              <button type="button" data-load="${esc(t.id)}">${esc(t.name)} (${t.parts.length}环节)</button>
            </span>`).join('')
          : `<span class="muted" style="font-size:12px">暂无（点击下方快捷套用或直接新建）</span>`
      );
      delBtn.hidden = !editingId;
      partsBox.innerHTML = draftRows.map((r, i) => `<div class="svc-tpl-part-row" data-idx="${i}">
        <b>${String(i + 1).padStart(2, '0')}</b>
        <input type="text" maxlength="16" value="${esc(r.title)}" placeholder="环节名称，如：开场祷告" />
        <select aria-label="环节类型">
          ${ROLE_OPTIONS.map(([val, label]) => `<option value="${val}" ${r.role === val ? 'selected' : ''}>${esc(label)}</option>`).join('')}
        </select>
        <button type="button" class="mini-btn" data-up="${i}" ${i === 0 ? 'disabled' : ''} title="上移">↑</button>
        <button type="button" class="mini-btn" data-dn="${i}" ${i === draftRows.length - 1 ? 'disabled' : ''} title="下移">↓</button>
        <button type="button" class="mini-btn" data-rm="${i}" ${draftRows.length <= 1 ? 'disabled' : ''} title="移除">✕</button>
      </div>`).join('');
    };

    const close = (selectedId?: string) => {
      document.removeEventListener('keydown', onKey, true);
      mask.remove();
      resolve({ changed, selectedId });
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      const masks = document.querySelectorAll<HTMLElement>('.sp-modal-mask:not(.hidden)');
      if (masks[masks.length - 1] !== mask) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      const activeEl = document.activeElement;
      if (activeEl && activeEl.tagName === 'INPUT' && mask.contains(activeEl)) {
        (activeEl as HTMLElement).blur();
        return;
      }
      close(undefined);
    };

    mask.addEventListener('click', async (e) => {
      if (e.target === mask || (e.target as HTMLElement).closest<HTMLButtonElement>('[data-act="close"]')) {
        close(undefined);
        return;
      }
      const loadBtn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-load]');
      if (loadBtn) {
        const hit = getCustomTemplates().find((t) => t.id === loadBtn.dataset.load);
        if (hit) loadTemplate(hit);
        return;
      }
      const preBtn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-preset]');
      if (preBtn) {
        const preset = QUICK_PRESETS[+preBtn.dataset.preset!];
        if (preset) {
          editingId = '';
          nameEl.value = preset.name;
          draftRows = preset.parts.map(([k, title]) => ({ key: k, title, role: roleOfKey(k) }));
          paint();
        }
        return;
      }
      if ((e.target as HTMLElement).closest<HTMLButtonElement>('#svc-tpl-new')) {
        loadTemplate(null);
        nameEl.focus();
        return;
      }
      if ((e.target as HTMLElement).closest<HTMLButtonElement>('#svc-tpl-add-part')) {
        syncInputsToDraft();
        draftRows.push({ key: '', title: '', role: 'fixed' });
        paint();
        partsBox.querySelectorAll('input').item(draftRows.length - 1)?.focus();
        return;
      }
      const up = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-up]');
      if (up && !up.disabled) {
        syncInputsToDraft();
        const i = +up.dataset.up!;
        [draftRows[i - 1], draftRows[i]] = [draftRows[i], draftRows[i - 1]];
        paint();
        return;
      }
      const dn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-dn]');
      if (dn && !dn.disabled) {
        syncInputsToDraft();
        const i = +dn.dataset.dn!;
        [draftRows[i + 1], draftRows[i]] = [draftRows[i], draftRows[i + 1]];
        paint();
        return;
      }
      const rm = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-rm]');
      if (rm && !rm.disabled) {
        syncInputsToDraft();
        draftRows.splice(+rm.dataset.rm!, 1);
        paint();
        return;
      }
      if ((e.target as HTMLElement).closest<HTMLButtonElement>('#svc-tpl-del') && editingId) {
        const target = getCustomTemplates().find((t) => t.id === editingId);
        const ok = await uiConfirm(`删除自定义流程模板「${target?.name || '此模板'}」？\n已创建的聚会场次不受影响。`, {
          title: '删除流程模板', okText: '删除', danger: true,
        });
        if (!ok) return;
        deleteCustomTemplate(editingId, lsSet);
        pruneDraftKind(editingId);
        changed = true;
        toast('已删除自定义模板');
        loadTemplate(null);
        return;
      }
      if ((e.target as HTMLElement).closest<HTMLButtonElement>('#svc-tpl-save')) {
        syncInputsToDraft();
        const name = nameEl.value.trim();
        if (!name) return toast('请填写模板名称');
        const noticeCount = draftRows.filter((r) => String(r.title || '').trim() && r.role === 'notice').length;
        if (noticeCount > 1) return toast('一个模板最多只能设置 1 个「通知」环节');
        const used = new Set<string>();
        const builtParts: import('./service-plan.js').Part[] = [];
        for (const row of draftRows) {
          const title = String(row.title || '').trim();
          if (!title) continue;
          const keepOld = row.key && roleOfKey(row.key) === row.role && !used.has(row.key);
          const key = keepOld ? row.key! : buildKeyForRole(row.role, used);
          used.add(key);
          const hint = ROLE_OPTIONS.find(([v]) => v === row.role)?.[2] || '固定';
          builtParts.push([key, title, hint]);
        }
        if (!builtParts.length) return toast('请至少填写一个环节名称');
        try {
          const saved = saveCustomTemplate({ id: editingId, name, parts: builtParts }, lsSet);
          changed = true;
          toast(`已保存流程模板「${saved.name}」`);
          close(saved.id);
        } catch (err) {
          toast((err as Error)?.message || String(err));
        }
      }
    });

    const initHit = initialId && getCustomTemplates().find((t) => t.id === initialId);
    loadTemplate(initHit || null);
    document.addEventListener('keydown', onKey, true);
    document.body.append(mask);
    nameEl.focus();
  });
}
