<script setup lang="ts">
import {computed, nextTick, onMounted, onUnmounted, ref, shallowRef} from 'vue'
import {Search, CornerDownLeft, ListVideo, type LucideIcon} from 'lucide-vue-next'
import {modules} from './workspace'
import {useActions} from './actions'

interface Result {
  title: string
  hint: string
  keywords: string
  number?: string
  icon: LucideIcon
  run(): void
}
const actions = useActions()
const dialog = ref<HTMLDialogElement>()
const input = ref<HTMLInputElement>()
const options = shallowRef<Result[]>([])
const query = ref('')
const index = ref(0)
const normalize = (text: string) => text.normalize('NFKC').toLowerCase().trim()
const matches = computed(() => {
  const term = normalize(query.value)
  if (/^#\d+$/.test(term)) return options.value.filter(item => item.number === term)
  return options.value.filter(item => item.keywords.includes(term))
})
function resetSelection() {
  index.value = 0
  document.getElementById('find-list')?.scrollTo(0, 0)
}
function refresh() {
  const rows: Result[] = []
  modules.forEach(([id, title, icon], i) => {
    if (document.documentElement.hasAttribute('data-hide-mod_' + id)) return
    rows.push({title, icon, hint: i < 5 ? 'Alt + ' + (i+1) : '模块',
      keywords: normalize(title + ' ' + id + (id === 'ppt' ? ' pdf 文稿' : '')),
      run: () => actions.navigate(id)})
  })
  actions.entries().forEach(({id, label, note}, i) => {
    const number = '#' + (i+1)
    rows.push({title: label, number, icon: ListVideo, hint: number + ' · 定位',
      keywords: normalize([number, label, note].join(' ')), run: () => actions.locate(id)})
  })
  options.value = rows
  resetSelection()
}
function onProgramChange() {
  // 等节目单宿主同步完存档，再读取新的序号和备注。
  if (dialog.value?.open) queueMicrotask(() => { if (dialog.value?.open) refresh() })
}
function open() {
  if (!dialog.value || dialog.value.open || !actions.canOpenFinder()) return
  query.value = ''
  refresh()
  dialog.value.showModal()
  input.value?.focus()
}
function releaseResults() {
  // close 异步派发，快速重开后保留本次结果。
  if (!dialog.value?.open) options.value = []
}
function choose(item?: Result) {
  if (!item) return
  dialog.value?.close()
  item.run()
}
function move(by: number) {
  const n = matches.value.length
  if (!n) return
  index.value = (index.value + by + n) % n
  nextTick(() => dialog.value?.querySelector('[aria-selected="true"]')?.scrollIntoView({block:'nearest'}))
}
function shortcut(e: KeyboardEvent) {
  if (e.isComposing || e.defaultPrevented || e.altKey || e.shiftKey) return
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault()
    if (!e.repeat) open()
  }
}
function handle(e: KeyboardEvent) {
  if (e.isComposing || e.target !== input.value) return
  if (e.key === 'Enter') {
    e.preventDefault()
    if (!e.repeat) choose(matches.value[index.value])
  } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault()
    move(e.key === 'ArrowDown' ? 1 : -1)
  }
}
onMounted(() => document.addEventListener('keydown', shortcut, true))
onUnmounted(() => document.removeEventListener('keydown', shortcut, true))
onMounted(() => document.addEventListener('sp:program-changed', onProgramChange))
onUnmounted(() => document.removeEventListener('sp:program-changed', onProgramChange))
</script>

<template>
  <button class="find-trigger" type="button" title="查找模块或节目（Ctrl+K）" aria-label="快速查找" @click="open">
    <Search :size="15"/><span>快速查找</span><kbd>Ctrl K</kbd>
  </button>
  <Teleport to="body">
    <dialog id="studio-find" ref="dialog" aria-label="快速查找" @click.self="dialog?.close()"
      @keydown.stop="handle" @close="releaseResults">
      <div class="find-box">
        <div class="find-field">
          <Search :size="20"/>
          <input ref="input" v-model="query" placeholder="搜索模块、节目名称、备注或 #序号" role="combobox"
            aria-label="搜索模块或节目" aria-expanded="true" aria-controls="find-list"
            :aria-activedescendant="matches.length ? 'result-' + index : undefined" @input="resetSelection"/>
          <button type="button" @click="dialog?.close()">Esc</button>
        </div>
        <div id="find-list" role="listbox">
          <div v-for="(item, i) in matches" :id="'result-' + i" :key="i" role="option" :aria-selected="i === index"
            @pointermove="index = i" @click="choose(item)">
            <component :is="item.icon" :size="18"/><span>{{ item.title }}</span><small>{{ item.hint }}</small>
          </div>
          <p v-if="!matches.length">没有匹配的模块或节目</p>
        </div>
        <footer>↑ ↓ 选择 <CornerDownLeft :size="13"/> 确认 <span>定位节目不会播放</span></footer>
      </div>
    </dialog>
  </Teleport>
</template>
