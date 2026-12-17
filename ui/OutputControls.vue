<script setup lang="ts">
import {MonitorOff, Snowflake} from 'lucide-vue-next'
import {useWorkspace} from './workspace'
const state = useWorkspace()
</script>

<template>
  <button id="btn-black" type="button" class="btn dark" :class="{active: state.black}"
    :aria-pressed="state.black" title="黑屏 / 恢复（B）">
    <MonitorOff :size="14"/>{{ state.black ? '取消黑屏' : '黑屏' }}
  </button>
  <button id="btn-freeze" type="button" class="btn" :class="{active: state.frozen, primary: state.frozen}"
    :aria-pressed="state.frozen" title="冻结输出（Shift+F）后，主控可切换内容，输出画面保持不动">
    <Snowflake :size="14"/>{{ state.frozen ? '解冻' : '冻结' }}
  </button>
  <button id="btn-close-output" type="button" class="btn danger" title="关闭扩展屏输出（Esc 末级确认；非节目单可用 X）">关闭</button>
</template>
