import ProgramStart from './ProgramStart.vue'
import {actionsKey, type ConsoleActions} from './actions'
import {createApp, defineCustomElement} from 'vue'
import {createPinia} from 'pinia'
import ConsoleNav from './ConsoleNav.vue'
import {useWorkspace} from './workspace'

export function mountConsole(expanded: boolean, save: (value: boolean) => void, actions: ConsoleActions) {
  const rail = document.querySelector<HTMLElement>('#nav-rail .tabs')!
  const badge = document.getElementById('topbar-mod-badge')!
  const originalControls = document.querySelector<HTMLElement>('.output-pill')!
  const controls = originalControls.cloneNode(false) as HTMLElement
  const nav = rail.cloneNode(false) as HTMLElement
  const pinia = createPinia()
  const workspace = useWorkspace(pinia)
  workspace.expanded = expanded
  const app = createApp(ConsoleNav, {save, controls})
  app.use(pinia)
  app.provide(actionsKey, actions)
  const original = badge.textContent
  try {
    badge.textContent = ''
    app.mount(nav)
    customElements.define('sp-program-start', defineCustomElement(ProgramStart, {
      shadowRoot: false,
      configureApp: app => { app.provide(actionsKey, actions) },
    }))
    originalControls.replaceWith(controls)
    rail.replaceWith(nav)
    return workspace
  } catch (error) {
    badge.textContent = original
    throw error
  }
}
