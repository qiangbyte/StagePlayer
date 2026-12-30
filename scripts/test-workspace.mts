import type { BrowserFixture } from './browser-fixture.js'
declare const window: BrowserFixture
import assert from 'node:assert/strict'
import {chromium} from 'playwright-core'
import {resolve, sep} from 'node:path'

const root = resolve('src')
const browser = await chromium.launch({channel: process.env.SP_BROWSER || (process.platform === 'win32' ? 'msedge' : 'chrome')})
try {
  const page = await browser.newPage()
  page.setDefaultTimeout(6000)
  const errors: string[] = []
  page.on('pageerror', e => errors.push(e.message))
  page.on('console', msg => {
    if (msg.text().includes('[workspace]')) console.log(msg.text())
  })
  let fallback = false
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    const path = resolve(root, url.pathname.slice(1) || 'index.html')
    if (url.host !== 'stage.test' || !path.startsWith(root + sep) ||
        (fallback && path.includes(sep + 'generated' + sep))) return route.abort()
    return route.fulfill({path, contentType: /\.m?js$/.test(path) ? 'text/javascript' : undefined})
  })
  await page.addInitScript(() => {
    // Playwright 只传递函数源码，页面内补上 tsx 为嵌套函数生成的命名助手。
    Object.defineProperty(window, '__name', {configurable: true, value<T extends object>(fn: T, name: string) {
      return Object.defineProperty(fn, 'name', {value: name, configurable: true})
    }})
    window.__TAURI__ = {
      core: {invoke: async cmd => ['get_monitors','list_monitors','list_audio_devices'].includes(cmd) ? [] : null,
        convertFileSrc: path => path},
      event: {listen: async () => () => {}, emit: async () => {}},
      window: {getCurrentWindow: () => ({onDragDropEvent: async () => {}, onCloseRequested: async () => {}})},
    }
    localStorage.setItem('sp.ui.features.sundayPrompted', 'true')
    localStorage.setItem('sp.ppt.paths', JSON.stringify(['demo.pptx','cached.pptx']))
    window.changes = []
    document.addEventListener('sp:module-change', e => window.changes.push((e as CustomEvent<string>).detail))
  })
  const ready = () => page.waitForFunction(() => window.__spMainReady)
  await page.goto('http://stage.test/')
  await ready()
  const find = (selector: string) => page.locator(selector)
  for (const width of [960, 1240, 1366, 1600]) {
    await page.setViewportSize({width, height: Math.round(width * .625)})
    await find('#btn-black').click()
    await find('#btn-black[aria-pressed=true]').waitFor()
    await find('#btn-freeze').click()
    await find('#btn-freeze[aria-pressed=true]').waitFor()
    await page.evaluate(async () => {
      const out = await import('/js/output-main.js')
      out.setOutputBlack(false)
      out.setOutputFrozen(false)
    })
    await find('#btn-black[aria-pressed=false]').waitFor()
    await find('#btn-freeze[aria-pressed=false]').waitFor()
    await find('.layout-trigger').click()
    await find('.layout-menu').waitFor()
    await page.keyboard.press('b')
    await find('#btn-black[aria-pressed=true]').waitFor()
    await page.keyboard.press('b')
    await find('#btn-black[aria-pressed=false]').waitFor()
    for (const [label, key] of [['模块导航','rail'], ['左侧目录','sidebar'], ['输出预览','preview']]) {
      const button = page.getByRole('switch', {name: label})
      for (const collapsed of [true, false]) {
        await button.click()
        assert.equal(await find('#app.' + key + '-collapsed').count(), +collapsed)
      }
    }
    if (width === 1366) await page.getByRole('switch', {name:'展开导航文字'}).click()
    await page.keyboard.press('Escape')
    await find('.layout-menu').waitFor({state:'hidden'})
    for (const id of ['lyrics','audio','video','ppt','spl','talk','transcribe','program']) {
      await page.evaluate(() => window.changes.length = 0)
      await find('.tab[data-module="' + id + '"]').click()
      await find('#panel-' + id + '.active').waitFor()
      assert.deepEqual(await page.evaluate(() => window.changes), [id])
      assert.equal(await find('.tab[aria-current=page]').getAttribute('data-module'), id)
      const overflow = await find('#topbar, .panel.active, #nav-rail .tabs, .panel.active .lib-toolbar, .pg-showbar').evaluateAll(
        els => els.filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 1).map(el => el.id || el.className))
      assert.deepEqual(overflow, [], width + ' ' + id + ' ' + overflow)
    }
    console.log(width, 'OK')
  }
  await find('sp-program-start #pg-empty-blank').click()
  await find('#pg-blank-title:focus').waitFor()
  await find('#pg-blank-title').fill('开场')
  await page.keyboard.press('Control+Enter')
  await find('#pg-items .pg-item').first().waitFor()
  await page.evaluate(() => {
    const items = ['开场', '主持人致辞', '谢幕'].map((name,i) => ({
      name, title: name, type: 'blank', id: 'demo'+i, note: i === 1 ? '备用话筒' : '',
    }))
    localStorage.setItem('sp.program.events', JSON.stringify([{id:'show',name:'测试场',items}]))
    localStorage.setItem('sp.program.current', JSON.stringify('show'))
    document.dispatchEvent(new CustomEvent('sp:program-changed',{detail:{source:'storage'}}))
  })
  await find('#pg-go').click()
  await find('.pg-item.active[data-id=demo0]').waitFor()
  await find('#pg-view-grid').click()
  for (const [width, height] of [[960,620], [1240,680], [1366,768], [1600,900]]) {
    await page.setViewportSize({width,height})
    const cards = await find('#pg-items .pg-item.card').evaluateAll(items => items.map(el => el.getBoundingClientRect().top))
    assert.equal(cards[0], cards[1], '自动网格至少应显示两列 '+width)
    const overflow = await find('#pg-toolbar,.pg-showbar,.preview-head,#show-clock,.program-keys').evaluateAll(
      els => els.filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.id || el.className))
    assert.deepEqual(overflow, [], '播放时溢出 '+width+' '+overflow)
  }
  await page.keyboard.press('Control+k')
  const search = find('#studio-find input')
  await search.fill('pdf')
  await page.keyboard.press('Enter')
  await find('#panel-ppt.active').waitFor()
  await find('.find-trigger').click()
  await search.fill('备用话筒')
  await page.keyboard.press('Enter')
  await find('.pg-item-jump-flash[data-id=demo1]').waitFor()
  assert.equal(await find('.pg-item.active').getAttribute('data-id'), 'demo0')
  await page.keyboard.press('Control+k')
  await search.fill('＃３')
  assert.equal(await find('#find-list [role=option] span').innerText(), '谢幕')
  await page.evaluate(() => {
    const items = Array.from({length: 30}, (_, i) => ({
      type:'blank', name:'新节目'+(i+1), id:'demo'+i,
    }))
    localStorage.setItem('sp.program.events', JSON.stringify([{id:'show', name:'测试场', items}]))
    document.dispatchEvent(new CustomEvent('sp:program-changed',{detail:{source:'storage'}}))
  })
  await find('#find-list').getByText('新节目3', {exact:true}).waitFor()
  await search.fill('＃１')
  assert.deepEqual(await find('#find-list [role=option] span').allTextContents(), ['新节目1'])
  await search.fill('视频库')
  await page.keyboard.press('Tab')
  await page.keyboard.press('Enter')
  await find('#studio-find').waitFor({state:'hidden'})
  await find('#panel-program.active').waitFor()
  await page.reload()
  await ready()
  await find('#app.wide-nav').waitFor()
  await page.keyboard.press('Alt+3')
  await find('#panel-audio.active').waitFor()
  await find('#btn-clear').click()
  const confirmClear = find('.sp-modal-mask [data-role=ok]')
  await confirmClear.waitFor()
  await page.evaluate(() => {
    document.addEventListener('sp:clear-list', () => window.changes.push('unexpected-clear'))
    document.dispatchEvent(new CustomEvent('sp:switch-module', {detail:'video'}))
  })
  await find('#panel-video.active').waitFor()
  await confirmClear.click()
  assert.equal(await page.evaluate(() => window.changes.includes('unexpected-clear')), false)
  await page.keyboard.press('Control+l')
  await find('#btn-live-lock.is-locked').waitFor()
  await page.keyboard.press('Control+l')
  await find('#btn-live-lock.is-locked').waitFor({state:'hidden'})
  await page.evaluate(() => {
    document.dispatchEvent(new CustomEvent('sp:switch-module', {detail:'pdf'}))
  })
  await find('#panel-ppt.active').waitFor()
  // 模拟 Office 尚未启动完毕。先拿到可编排的 40 页，后补原稿，不能抢回新输出。
  const preview = await page.evaluate(async () => {
    const ppt = await import('/js/ppt.js')
    const out = await import('/js/output-main.js')
    const api = window.__TAURI__.core
    const original = api.invoke
    const phases: string[] = []
    const png = document.createElement('canvas').toDataURL()
    let finish!: () => void
    const wait = new Promise<void>(resolve => { finish = resolve })
    api.invoke = async (cmd,args) => {
      if (cmd !== 'parse_pptx') return original(cmd,args)
      const {phase,path} = args as {phase:string; path:string}
      phases.push(phase)
      if (phase === 'rasters') await wait
      const full = phase === 'rasters' || path === 'cached.pptx'
      return {slide_width:1600, slide_height:900, slides:Array.from({length:40},(_,index) =>
        ({index, text_boxes:[], pictures:[], raster:full ? png+'#'+index : undefined}))}
    }
    try {
      ppt.pptSelectDoc(0)
      const count = await ppt.getPageCount('demo.pptx')
      const pending = ppt.pptJumpPage(0)
      const play = ppt.playPage('demo.pptx', 1, {stay:true}).then(() => '', e => String(e))
      await Promise.resolve()
      out.claimOutputSeq()
      finish()
      const stale = await play
      const last = ppt.getPptSlideRaster('demo.pptx',39)?.raster === png+'#39'
      const stolen = out.getProgramOutput().kind === 'ppt' && out.getProgramOutput().page === 0
      await ppt.getPageCount('cached.pptx')
      return {count, pending, stale, last, phases, stolen}
    } finally { api.invoke = original }
  })
  assert.equal(preview.count,40)
  assert.equal(preview.pending,true)
  assert.equal(preview.stolen,false)
  assert.match(preview.stale,/已被更新的节目取代/)
  assert.equal(preview.last,true)
  assert.deepEqual(preview.phases,['preview','rasters','preview'])
  assert.equal(await find('#ppt-grid .thumb-cell').count(),40)
  await find('#ppt-grid .slide-raster').first().waitFor()
  fallback = true
  await page.reload()
  await ready()
  await find('.tab[data-module="video"]').click()
  await find('#panel-video.active').waitFor()
  await find('#btn-freeze').click()
  await find('#btn-freeze.active').waitFor()
  await find('#btn-black').click()
  await find('#btn-black.active').waitFor()
  assert.deepEqual(errors, [])
} finally {
  await browser.close()
}
