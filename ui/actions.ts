import {inject, type InjectionKey} from 'vue'
import type {ModuleId} from './workspace'

export interface ProgramEntry {
  id: string
  label: string
  note: string
}

// Vue 只拿当前列表的只读摘要。定位和激活有不同语义，查找面板只允许定位。
export interface ConsoleActions {
  navigate(id: ModuleId): void
  entries(): readonly ProgramEntry[]
  locate(id: string): void
  add(kind: 'mixed' | 'blank' | 'song' | 'songset'): void
  canOpenFinder(): boolean
}
export const actionsKey: InjectionKey<ConsoleActions> = Symbol('console-actions')
export const useActions = () => inject(actionsKey)!
