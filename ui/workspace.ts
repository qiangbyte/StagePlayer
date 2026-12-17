import {defineStore} from 'pinia'
import {
  ListMusic, MicVocal, AudioLines, Film, Presentation, Gauge, Speech, FileAudio,
  PanelLeft, PanelRight, PanelsTopLeft,
} from 'lucide-vue-next'

export const modules = [
  ['program', '节目单', ListMusic], ['lyrics', '歌词投屏', MicVocal],
  ['audio', '音频库', AudioLines], ['video', '视频库', Film],
  ['ppt', '演示文稿', Presentation], ['spl', '声压测量', Gauge],
  ['talk', '讲话记录', Speech], ['transcribe', '录音转写', FileAudio],
] as const
export type ModuleId = typeof modules[number][0]
export const panels = [
  ['rail', '模块导航', PanelsTopLeft, 'btn-rail-toggle'],
  ['sidebar', '左侧目录', PanelLeft, 'sidebar-toggle'],
  ['preview', '输出预览', PanelRight, 'preview-toggle'],
] as const

export const useWorkspace = defineStore('workspace', {
  state: () => ({
    active: 'program' as ModuleId,
    rail: true, sidebar: true, preview: true, expanded: false,
    menuOpen: false, outputOpen: false, liveLocked: false, black: false, frozen: false,
  }),
})
