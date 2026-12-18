<script setup lang="ts">
import QuickFind from './QuickFind.vue'
import {useActions} from './actions'
import OutputControls from './OutputControls.vue'
import {watchEffect, type ButtonHTMLAttributes} from 'vue'
import {PopoverRoot, PopoverTrigger, PopoverPortal, PopoverContent, SwitchRoot, SwitchThumb} from 'reka-ui'
import {ChevronDown, SlidersHorizontal} from 'lucide-vue-next'
import {modules, panels, useWorkspace} from './workspace'

const props = defineProps<{controls: HTMLElement, save: (expanded: boolean) => void}>()
const layoutTrigger = {title: '调整工作区布局', 'aria-label': '调整工作区布局'} satisfies ButtonHTMLAttributes
const state = useWorkspace()
const actions = useActions()
watchEffect(() => document.getElementById('app')?.classList.toggle('wide-nav', state.expanded))
function expand(value: boolean) {
  state.expanded = value
  props.save(value)
}
function toggle(id: typeof panels[number][3]) {
  document.getElementById(id)?.click()
}
</script>

<template>
  <Teleport :to="controls"><OutputControls/></Teleport>
  <template v-for="([id, label, icon], i) in modules" :key="id">
    <span v-if="i === 5" class="tabs-sep" aria-hidden="true"></span>
    <button type="button" class="tab" :data-module="id" @click="actions.navigate(id)"
      :class="{active: state.active === id, 'tab-tool': i >= 5}"
      :aria-current="state.active === id ? 'page' : undefined"
      :title="i < 5 ? label + '（Alt+' + (i+1) + '）' : label">
      <component :is="icon" :stroke-width="1.8" aria-hidden="true"/>
      <span>{{ label }}</span>
      <kbd v-if="i < 5" aria-hidden="true">{{ i+1 }}</kbd>
    </button>
  </template>
  <Teleport to="#topbar-mod-badge">
    <PopoverRoot v-model:open="state.menuOpen">
      <PopoverTrigger class="layout-trigger" v-bind="layoutTrigger">
        {{ modules.find(item => item[0] === state.active)?.[1] }} <ChevronDown :size="14"/>
      </PopoverTrigger>
      <PopoverPortal>
        <PopoverContent class="layout-menu" align="start" :side-offset="10" aria-label="工作区布局">
          <strong><SlidersHorizontal :size="16"/>工作区布局</strong>
          <label v-for="[key, label, icon, button] in panels" :key="key">
            <component :is="icon" :size="17"/>{{ label }}
            <SwitchRoot :aria-label="label" :model-value="state[key]"
              :disabled="key === 'sidebar' && state.active === 'spl'"
              @update:model-value="toggle(button)"><SwitchThumb/></SwitchRoot>
          </label>
          <label>展开导航文字
            <SwitchRoot aria-label="展开导航文字" :model-value="state.expanded"
              @update:model-value="expand"><SwitchThumb/></SwitchRoot>
          </label>
        </PopoverContent>
      </PopoverPortal>
    </PopoverRoot>
    <QuickFind/>
  </Teleport>
</template>
