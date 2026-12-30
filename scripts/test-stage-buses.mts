import type {ProgramEvent, ProgramItem} from '#core/program-store.js'
import type {Request} from '#core/stage.js'
type OutputWindow = Window & BrowserFixture
interface Socket {onopen?: () => void; onmessage(event: {data: string}): void; close(): void}
import type { BrowserFixture, Args } from './browser-fixture.js'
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
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    const path = resolve(root, url.pathname.slice(1) || 'index.html')
    if (url.host !== 'stage.test' || !path.startsWith(root + sep)) return route.abort()
    return route.fulfill({path, contentType: /\.m?js$/.test(path) ? 'text/javascript' : undefined})
  })
  await page.addInitScript(() => {
    // Playwright 只传递函数源码，页面内补上 tsx 为嵌套函数生成的命名助手。
    Object.defineProperty(window, '__name', {configurable: true, value<T extends object>(fn: T, name: string) {
      return Object.defineProperty(fn, 'name', {value: name, configurable: true})
    }})
    window.hooks = {};window.sent=[];window.__TAURI__ = {
      core: {invoke: async cmd => ['get_monitors','list_monitors','list_audio_devices'].includes(cmd) ? [] : null,
        convertFileSrc: path => path},
      event: {
          listen: async (name,fn) => {
            if (location.pathname.endsWith('output.html') && name === 'output:captions') {
              await new Promise(resolve => setTimeout(resolve, 200))
            }
            (window.hooks[name]??=[]).push(fn);return ()=>{}
          },
          emit: async (name,payload) => {window.sent.push([name,payload])},
        },
      window: {getCurrentWindow: () => ({onDragDropEvent: async () => {}, onCloseRequested: async () => {}})},
    }
    localStorage.setItem('sp.ui.features.sundayPrompted', 'true')
    window.changes = []
    document.addEventListener('sp:module-change', e => window.changes.push((e as CustomEvent<string>).detail))
  })
  const ready = () => page.waitForFunction(() => window.__spMainReady)
  await page.goto('http://stage.test/')
  await ready()
  await page.evaluate(()=>{
    const api=window.__TAURI__.core
    const original=api.invoke
    api.invoke=async(cmd,args)=>{
      if(cmd==='media_library_dir')return 'D:/data/media'
      if(cmd==='existing_files'&&'paths' in args)return args.paths
      if(cmd==='parse_pptx'&&'path' in args&&String(args.path).includes('聚会默认文稿')){
        return {slides:Array.from({length:String(args.path).includes('信经')?17:12},()=>({raster:'mock'}))}
      }
      return original(cmd,args)
    }
    Object.assign(window,{restoreDefaultTest:()=>api.invoke=original})
  })
  await page.click('#service-new')
  const svc=page.locator('#service-modal')
  const fixedRow=(key:string)=>svc.locator('.svc-row[data-key="'+key+'"][data-state="默认"]')
  await fixedRow('creed').waitFor()
  assert.match(await fixedRow('creed').innerText(),/17 页/)
  assert.match(await fixedRow('offering').innerText(),/12 页/)
  await svc.locator('[data-clear=creed]').click()
  assert.equal(await fixedRow('creed').count(),0)
  await svc.locator('[data-clear=creed]').click()
  await fixedRow('creed').waitFor()
  await svc.locator('[data-role=cancel]').click()
  await svc.waitFor({state:'hidden'})
  await page.evaluate(()=>(window as typeof window & {restoreDefaultTest:()=>void}).restoreDefaultTest())
  console.log('Fixed service decks and undo PASS')
  const guide=page.locator('#pg-guide')
  const nextTip=()=>guide.locator('[data-forward]').click()
  const originalFrame=await page.evaluate(async()=> (await import('/js/output-main.js')).getCurrentOutput())
  await page.click('#pg-learn')
  await page.waitForSelector('#pg-folder-new.pg-guide-focus')
  await nextTip()
  await guide.locator('[data-back]').click()
  for(let n=0;n<10;n++)await nextTip()
  await guide.waitFor({state:'hidden'})
  assert.equal(await page.locator('.pg-guide-focus').count(),0)
  assert.deepEqual(await page.evaluate(async()=> (await import('/js/output-main.js')).getCurrentOutput()),originalFrame)
  console.log('Guided walkthrough and output isolation PASS')

  assert.ok(await page.evaluate(() => !!window.hooks['sp-audio-ended']?.length), '音频模块须成功初始化')

  const keys = await page.evaluate(async () => {
    const {mixer} = await import('/js/stage-bus.js')
    const {uiPrompt,uiConfirm} = await import('/js/ui-dialog.js')
    const {showCtxMenu} = await import('/js/ctx-menu.js')
    const notice = await import('/js/notice.js')
    const key = (key: string,opts: KeyboardEventInit={},el: EventTarget=document) => el.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true,cancelable:true,...opts}))
    const start = mixer.revision
    ;(document.activeElement as HTMLElement).blur()
    for (const k of ['b','B','.','。','F']) {
      key(k,{repeat:true,shiftKey:k==='F'})
      if (k !== 'F') key(k,{ctrlKey:true})
      key(k,{altKey:true})
    }
    const ignored = (await import('/js/stage-bus.js')).mixer.revision === start
    key('b')
    key('b',{repeat:true})
    const black = (await import('/js/stage-bus.js')).mixer.black
    key('b')
    key('F',{shiftKey:true})
    key('F',{shiftKey:true,repeat:true})
    const frozen = (await import('/js/stage-bus.js')).mixer.frozen
    key('F',{shiftKey:true})
    const prompt = uiPrompt('名称')
    const confirm = uiConfirm('删除？',{danger:true})
    await new Promise(requestAnimationFrame)
    key('Tab')
    const tab = (document.activeElement as HTMLElement).dataset.role
    key('Tab')
    const wrapped = (document.activeElement as HTMLElement).dataset.role
    key('Enter')
    notice.openNoticeModal()
    const input = document.querySelector<HTMLInputElement>('#notice-text')!
    input.value='临时通知'
    for (const opts of [{isComposing:true},{keyCode:229},{repeat:true}]) key('Enter',opts,input)
    const unsent = !notice.isNoticeActive()
    showCtxMenu(new MouseEvent('contextmenu'),[{label:'临时菜单'}])
    key('Escape')
    const layered = !!document.querySelector('.sp-ctx.hidden') && !document.querySelector<HTMLElement>('#notice-modal.hidden')!
    const original = window.__TAURI__.event.emit
    window.__TAURI__.event.emit = async () => { throw Error('测试失败') }
    key('Enter',{},input)
    await new Promise(resolve=>setTimeout(resolve,0))
    const feedback = document.querySelector<HTMLElement>('#sp-toast-box')!.textContent
    const button = document.querySelector<HTMLElement>('#btn-notice-open')!
    if (button.dataset.label !== '通知未同步') throw Error('缺少通知失败标记')
    button.click()
    await new Promise(resolve=>setTimeout(resolve,0))
    if ((button.dataset.label as string) !== '关闭未同步') throw Error('关闭失败不能伪装成已关闭')
    window.__TAURI__.event.emit = original
    button.click()
    if (window.sent.at(-1)?.[1]?.on !== false || button.dataset.label) throw Error('未重新发送关闭指令')
    return [ignored,black,frozen,await prompt,tab,wrapped,await confirm,unsent,layered,
      feedback.includes('通知同步失败') && !feedback.includes('已发送通知条')]
  })
  assert.deepEqual(keys,[true,true,true,null,'ok','cancel',false,true,true,true])
  const duck = await page.evaluate(async () => {
    const audio = await import('/js/audio.js')
    const transport = await import('/js/audio-transport.js')
    document.querySelector<HTMLInputElement>('#audio-volume')!.value='0'
    transport.setEngineVolState(0)
    await audio.toggleAudioDuck()
    const result = transport.getEngineVol()
    await audio.toggleAudioDuck()
    return result
  })
  assert.equal(duck,0)
  const highlights = await page.evaluate(async () => {
    const lyrics = await import('/js/lyrics-show.js')
    document.dispatchEvent(new CustomEvent('sp:switch-module',{detail:'lyrics'}))
    const text = Array.from({length:300},(_,i)=>'[经文'+(i+1)+']\n第一行'+i+'\n第二行\n第三行\n第四行').join('\n\n')
    lyrics.insertBibleLyricPages({title:'临时压力',text})
    const result = []
    for (const delta of [1,1,-1,-1]) {
      lyrics.lyricsStep(delta)
      result.push([
        ...Array.from(document.querySelectorAll<HTMLElement>('#lshow-lines .lshow-row.active'),el=>+el.dataset.i!),
        ...Array.from(document.querySelectorAll<HTMLElement>('#lshow-lines .is-active'),el=>+el.dataset.secCard!),
        ...Array.from(document.querySelectorAll<HTMLElement>('#lshow-secs .active'),el=>+el.dataset.sec!),
      ])
    }
    return result
  })
  assert.deepEqual(highlights,[[4,5,6,7,1,1],[8,9,10,11,2,2],[4,5,6,7,1,1],[0,1,2,3,0,0]])
  await page.reload()
  await ready()
  const result = await page.evaluate(async()=>{
    const out=await import('/js/output-main.js')
    const push=(title: string)=>out.pushToOutput({kind:'blank',title},out.claimOutputSeq())
    const show=async()=>{
      const win=document.createElement('iframe')
      win.src='/output.html'
      const loaded=new Promise(resolve=>win.onload=resolve)
      document.body.appendChild(win)
      const started=performance.now()
      while (performance.now()-started<2000) {
        const early=win.contentWindow as OutputWindow | null
        if (early?.sent?.some(([name])=>name==='output:ready') && early.hooks?.['output:set'] && early.hooks?.['output:config'] && !early.hooks?.['output:captions']) break
        await new Promise(resolve=>setTimeout(resolve,10))
      }
      const early=win.contentWindow as OutputWindow
      if (!early.sent?.some(([name])=>name==='output:ready') || early.hooks?.['output:captions']) {
        throw Error('输出窗未在字幕监听前发出 ready')
      }
      await loaded
      const readyAt=performance.now()
      while (performance.now()-readyAt<2000 && !(win.contentWindow as OutputWindow).hooks?.['output:captions']) {
        await new Promise(resolve=>setTimeout(resolve,10))
      }
      const w=win.contentWindow as OutputWindow
      if (!w.hooks['output:set']) throw Error('missing event handler')
      return {win,read:()=>w.document.querySelector<HTMLElement>('#output-stage')!.textContent.trim(),
        deliver:()=>{for(const [name,payload] of window.sent.splice(0)) for (const fn of w.hooks[name]||[]) fn({payload})}}
    }
    const routed: string[][] = []
    window.__TAURI__.event.emitTo = async (target,name,payload) => routed.push([target,name,payload.current])
    for (const fn of window.hooks['prompt:ready']) fn({})
    const one=await show()
    const output = one.win.contentWindow as OutputWindow
    const windowCalls: (boolean|string)[] = []
    let full = true
    output.__TAURI__.window.getCurrentWindow = () => ({
      isFullscreen:async()=>full,
      setFullscreen:async value=>{ full=value; windowCalls.push(value) },
    })
    output.__TAURI__.core.invoke = async cmd => windowCalls.push(cmd)
    const key = async (key: string, opts: KeyboardEventInit={}) => {
      output.document.dispatchEvent(new output.KeyboardEvent('keydown',{key,...opts}))
      await new Promise(resolve=>setTimeout(resolve,0))
    }
    await key('Escape')
    await key('Escape',{repeat:true})
    await key('f',{ctrlKey:true})
    await key('f',{repeat:true})
    await key('F',{shiftKey:true})
    if (windowCalls.join() !== 'false' || !output.sent.some(([name,k])=>name==='output:key' && k.shiftKey && k.key==='F')) {
      throw Error('输出窗口全屏、冻结或 Esc 重复触发')
    }
    push('A-public');one.deliver()
    const first=one.read()
    out.setOutputFrozen(true);one.deliver()
    push('B-preview');one.deliver()
    const frozen=one.read()
    if (routed.at(-1)!.join('/') !== 'prompt/prompt:set/A-public') throw Error('提词窗未跟随冻结的直播画面')
    const source=document.getElementById('prompt-source') as HTMLSelectElement & {onchange(): void}
    source.value='preview'
    source.onchange()
    if (routed.at(-1)!.join('/') !== 'prompt/prompt:set/B-preview' || one.read() !== first) throw Error('预监提词隔离失败')
    source.value='live'
    source.onchange()
    one.win.remove()
    const two=await show()
    window.sent=[]
    for(const fn of window.hooks['output:ready']) fn({payload:{}})
    const stale=window.sent.find(([name])=>name==='output:set')![1]
    two.deliver()
    const reopened=two.read()
    out.setOutputFrozen(false);two.deliver()
    const resumed=two.read()
    const click=(selector: string)=>document.querySelector<HTMLElement>(selector)!.click()
    click('#stage-manual')
    push('C');out.resyncOutput();two.deliver()
    const preview=two.read()
    click('[data-take=none]');two.deliver()
    const cut=two.read()
    const screen=two.win.contentDocument!.querySelector<HTMLElement>('#output-stage')!
    const direct=!screen.classList.contains('is-fading')
    push('D')
    out.setOutputFrozen(true)
    click('[data-take=smooth]')
    out.setOutputFrozen(false);two.deliver()
    const held=two.read()
    click('[data-take=smooth]');two.deliver()
    for(const fn of (two.win.contentWindow as OutputWindow).hooks['output:set']) fn({payload:stale})
    const taken=two.read()
    const transition=two.win.contentDocument!.querySelector<HTMLElement>('#output-stage')!.dataset.outTrans
    const faded=screen.classList.contains('is-fading')
    push('E');click('#stage-discard');two.deliver()
    const discarded=out.getCurrentOutput().title
    click('#stage-manual')
    out.setOutputBlack(true);out.resyncOutput();two.deliver()
    const black=two.win.contentDocument!.querySelector<HTMLElement>('#output-black-curtain')!.classList.contains('show')
    click('#stage-manual')
    push('private')
    const visible=!document.querySelector<HTMLElement>('#preview-wrap')!.classList.contains('is-blackout')
    out.resyncOutput();two.deliver()
    const underneath=two.read()
    click('#stage-discard')
    click('#stage-manual')
    out.setOutputBlack(false)
    out.setOutputFrozen(true)
    push('discard while frozen')
    click('#stage-discard')
    out.setOutputFrozen(false);two.deliver()
    const afterDiscard=two.read()
    const w=two.win.contentWindow as OutputWindow
    w.sent=[]
    const {mixer}=await import('/js/stage-bus.js')
    for (const fn of w.hooks['output:set']) fn({payload:{__stage:{
      revision:mixer.revision+1,frame:mixer.frame+1,black:true,frozen:false
    }}})
    const gap=w.sent.map(([name])=>name).filter(n=>['stage:applied','output:ready'].includes(n))
    two.win.remove()
    return {direct,faded,visible,underneath,afterDiscard,gap,first,frozen,reopened,resumed,preview,cut,held,taken,transition,discarded,black}
  })
  assert.deepEqual(result,{direct:true,faded:true,visible:true,underneath:'D',afterDiscard:'D',gap:['output:ready'],first:'A-public',frozen:'A-public',reopened:'A-public',resumed:'B-preview',
    preview:'B-preview',cut:'C',held:'C',taken:'D',transition:'smooth',discarded:'D',black:true})
  const lan = await page.evaluate(async () => {
    const out = await import('/js/output-main.js')
    const {resendStage} = await import('/js/lan-sync.js')
    const core = window.__TAURI__.core
    const invoke = core.invoke
    const frames: {payload: {title: string}; frozen: boolean; nextChroma?: unknown}[] = []
    let resumeRegistration!: (url: string) => void
    core.invoke = async (cmd,args) => {
      if (cmd === 'lan_sync_register_media') return new Promise(resolve=>{resumeRegistration=resolve})
      if (cmd === 'lan_sync_start_master') return {running:true,clients:1,ip:'localhost',port:0}
      if (cmd === 'lan_sync_stop_master') return {running:false,clients:0}
      if (cmd === 'lan_sync_broadcast' && (args as {isOutput: boolean}).isOutput) frames.push(JSON.parse((args as {msgJson: string}).msgJson))
      return invoke(cmd,args)
    }
    const role = document.querySelector<HTMLSelectElement>('#lan-role')!
    role.value = 'master'
    role.dispatchEvent(new Event('change'))
    const toggle = document.querySelector<HTMLElement>('#btn-lan-master-toggle')!
    await out.setOutputFrozen(true)
    out.pushToOutput({kind:'blank',title:'frozen private'})
    toggle.click()
    await new Promise(requestAnimationFrame)
    out.pushToOutput({kind:'blank',title:'edited private'})
    await new Promise(requestAnimationFrame)
    await resendStage()
    document.querySelector<HTMLElement>('#stage-discard')!.click()
    await out.setOutputFrozen(false)
    document.querySelector<HTMLElement>('#stage-manual')!.click()
    out.pushToOutput({kind:'blank',title:'approved'})
    await new Promise(requestAnimationFrame)
    document.querySelector<HTMLElement>('[data-take=none]')!.click()
    await new Promise(requestAnimationFrame)
    out.pushToOutput({kind:'image',path:'temporary.png',src:'data:image/png,invalid'})
    document.querySelector<HTMLElement>('[data-take=none]')!.click()
    await new Promise(requestAnimationFrame)
    toggle.click()
    await new Promise(requestAnimationFrame)
    resumeRegistration('http://stage.test/late.png')
    await new Promise(requestAnimationFrame)
    core.invoke = invoke
    return frames.map(m => [m.payload.title, m.frozen, 'nextChroma' in m])
  })
  assert.deepEqual(lan,[['D',true,false],['D',true,false],['approved',false,false]])
  const lanVideo = await page.evaluate(async () => {
    const out = await import('/js/output-main.js')
    const core = window.__TAURI__.core
    const invoke = core.invoke
    const frames: {path?: string; src?: string; startAt?: number; autoplay?: boolean}[] = []
    core.invoke = async (cmd, args) => {
      if (cmd === 'ensure_playable_video' && args && 'path' in args) return String(args.path).replace(/\.mkv$/i, '.mp4')
      if (cmd === 'lan_sync_register_media' && args && 'path' in args) return 'http://stage.test/media/' + encodeURIComponent(String(args.path))
      if (cmd === 'lan_sync_start_master') return {running:true,clients:1,ip:'localhost',port:0}
      if (cmd === 'lan_sync_stop_master') return {running:false,clients:0}
      if (cmd === 'lan_sync_broadcast' && (args as {isOutput: boolean}).isOutput) {
        frames.push(JSON.parse((args as {msgJson: string}).msgJson).payload)
      }
      return invoke(cmd, args)
    }
    const role = document.querySelector<HTMLSelectElement>('#lan-role')!
    role.value = 'master'
    role.dispatchEvent(new Event('change'))
    document.querySelector<HTMLElement>('#btn-lan-master-toggle')!.click()
    await new Promise(requestAnimationFrame)
    if (out.isManualPreview()) document.getElementById('stage-manual')!.click()
    out.pushToOutput({kind:'video', path:'clip.mkv', src:'http://127.0.0.1/clip.mp4', autoplay:true, startAt:0})
    await new Promise(resolve => setTimeout(resolve, 50))
    await out.sendVideoControl('pause')
    await new Promise(resolve => setTimeout(resolve, 50))
    await out.sendVideoControl('seek', 12)
    await new Promise(resolve => setTimeout(resolve, 50))
    for (const fn of window.hooks['lan-sync:clients'] || []) fn({payload: 2})
    await new Promise(resolve => setTimeout(resolve, 50))
    document.querySelector<HTMLElement>('#btn-lan-master-toggle')!.click()
    role.value = 'off'
    role.dispatchEvent(new Event('change'))
    core.invoke = invoke
    const last = frames.at(-1) || {}
    return {
      registeredMp4: frames.some(f => String(f.src || '').includes('clip.mp4')),
      paused: frames.some(f => f.autoplay === false),
      sought: frames.some(f => Number(f.startAt) >= 11),
      rebroadcast: frames.length >= 3,
      lastPath: last.path || '',
    }
  })
  assert.equal(lanVideo.registeredMp4, true)
  assert.equal(lanVideo.paused, true)
  assert.equal(lanVideo.sought, true)
  assert.equal(lanVideo.rebroadcast, true)
  const lanMedia = await page.evaluate(async () => {
    const out = await import('/js/output-main.js')
    const core = window.__TAURI__.core
    const invoke = core.invoke
    const frames: {kind?: string; bgImage?: string; src?: string; dataUrl?: string; startAt?: number}[] = []
    core.invoke = async (cmd, args) => {
      if (cmd === 'lan_sync_register_media' && args && 'path' in args) return 'http://stage.test/media/' + encodeURIComponent(String(args.path))
      if (cmd === 'lan_sync_stage_image' && args && 'dataUrl' in args) return 'http://stage.test/media/page'
      if (cmd === 'lan_sync_start_master') return {running:true,clients:1,ip:'localhost',port:0}
      if (cmd === 'lan_sync_stop_master') return {running:false,clients:0}
      if (cmd === 'lan_sync_broadcast' && (args as {isOutput: boolean}).isOutput) {
        frames.push(JSON.parse((args as {msgJson: string}).msgJson).payload)
      }
      return invoke(cmd, args)
    }
    const role = document.querySelector<HTMLSelectElement>('#lan-role')!
    role.value = 'master'
    role.dispatchEvent(new Event('change'))
    document.querySelector<HTMLElement>('#btn-lan-master-toggle')!.click()
    await new Promise(requestAnimationFrame)
    out.pushToOutput({kind:'blank', title:'底图', bgImage:'https://asset.localhost/E%3A/show/bg.png'})
    await new Promise(resolve => setTimeout(resolve, 40))
    out.pushToOutput({kind:'pdf', path:'page.pdf', dataUrl:'data:image/png;base64,aaa', page:1, index:0, total:1})
    await new Promise(resolve => setTimeout(resolve, 40))
    for (const fn of window.hooks['lan-sync:refresh'] || []) fn({payload: undefined})
    await new Promise(resolve => setTimeout(resolve, 40))
    out.noteOutputWindowOpen(true)
    out.pushToOutput({kind:'video', path:'live.mp4', src:'data:video/mp4,', autoplay:true, startAt:0})
    await new Promise(resolve => setTimeout(resolve, 40))
    if (!out.isManualPreview()) document.getElementById('stage-manual')!.click()
    const {mixer} = await import('/js/stage-bus.js')
    for (const fn of window.hooks['output:video-time'] || []) fn({payload:{
      path:'live.mp4', t:18, d:40, paused:false, ended:false, frame:mixer.frame
    }})
    for (const fn of window.hooks['lan-sync:refresh'] || []) fn({payload: undefined})
    await new Promise(resolve => setTimeout(resolve, 40))
    document.querySelector<HTMLElement>('#btn-lan-master-toggle')!.click()
    role.value = 'off'
    role.dispatchEvent(new Event('change'))
    out.noteOutputWindowOpen(false)
    if (out.isManualPreview()) document.getElementById('stage-manual')!.click()
    core.invoke = invoke
    const blank = frames.find(f => f.kind === 'blank')
    const pdf = frames.find(f => f.kind === 'pdf')
    const clock = [...frames].reverse().find(f => f.kind === 'video')
    return {
      bg: String(blank?.bgImage || ''),
      pdfSrc: String(pdf?.src || ''),
      pdfData: pdf?.dataUrl || '',
      refreshed: frames.filter(f => f.kind === 'pdf').length >= 2,
      startAt: Number(clock?.startAt) || 0,
    }
  })
  assert.match(lanMedia.bg, /media/)
  assert.equal(lanMedia.pdfSrc, 'http://stage.test/media/page')
  assert.equal(lanMedia.pdfData, '')
  assert.equal(lanMedia.refreshed, true)
  assert.ok(lanMedia.startAt >= 17)
  const nativeClock = await page.evaluate(async () => {
    const out = await import('/js/output-main.js')
    const {mixer} = await import('/js/stage-bus.js')
    const previous = window.__TAURI_INTERNALS__
    const invoke = window.__TAURI__.core.invoke
    window.__TAURI_INTERNALS__ = {}
    window.__TAURI__.core.invoke = async (cmd, args) => {
      if (cmd !== 'video_frame') return invoke(cmd, args)
      const header = new TextEncoder().encode('{"serial":2,"revision":1,"paused":false,"ended":false,"t":21}\n')
      return header.buffer
    }
    const previousManual = mixer.manual
    const previousProgram = mixer.program
    mixer.manual = true
    mixer.program = {kind:'video', path:'live.mp4', nativeFrame:3, startAt:0, autoplay:true}
    await new Promise(resolve => setTimeout(resolve, 400))
    const stamped = out.getProgramOutput()
    window.__TAURI__.core.invoke = invoke
    window.__TAURI_INTERNALS__ = previous
    mixer.manual = previousManual
    mixer.program = previousProgram
    return stamped.kind === 'video' ? Number(stamped.startAt) || 0 : -1
  })
  assert.equal(nativeClock, 21)
  // 打开期间被销毁，迟到的 IPC 不能复活 ON AIR，重复点击只创建一个窗。
  const windowRace = await page.evaluate(async () => {
    const out = await import('/js/output-main.js')
    const {core,event} = window.__TAURI__
    const {invoke} = core
    const {emit} = event
    const closed = () => window.hooks['output:closed'].forEach(fn => fn({}))
    closed()
    let opens = 0, finish!: () => void
    core.invoke = async (cmd,args) => {
      if (cmd !== 'open_output_window') return invoke(cmd,args)
      opens++
      return new Promise<void>(resolve => { finish = resolve })
    }
    const open = () => document.querySelector<HTMLElement>('#btn-open-output')!.click()
    open()
    open()
    await new Promise(requestAnimationFrame)
    if (!finish) throw Error('未发起开屏')
    closed()
    finish()
    await new Promise(resolve => setTimeout(resolve, 400))
    core.invoke = invoke
    await Promise.all(window.hooks['output:ready'].map(fn=>fn({payload:{}})))
    event.emit = async () => { throw Error('模拟 IPC 断开') }
    out.resyncOutput()
    await new Promise(requestAnimationFrame)
    event.emit = emit
    return [opens, out.isOutputWindowOpen(),document.body.textContent.includes('输出设置同步失败')]
  })
  assert.deepEqual(windowRace,[1,false,true])

  const media = await page.evaluate(async () => {
    const iframe = document.createElement('iframe')
    iframe.src = '/output.html'
    const loaded = new Promise(resolve => iframe.onload = resolve)
    document.body.appendChild(iframe)
    await loaded
    const w = iframe.contentWindow as OutputWindow
    const stage = w.document.querySelector<HTMLElement>('#output-stage')!
    const send = (src: string,revision: number,frame: number) => w.hooks['output:set'].forEach(fn => fn({payload:{
      kind:'image',src,__stage:{revision,frame}
    }}))
    const good = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="3" height="3"/>')
    send(good,1,1)
    const img = stage.querySelector('img')!
    await img.decode()
    send('data:image/png,invalid',2,2)
    for (let i=0;i<30 && !w.sent.some(([n])=>n==='output:error');i++) await new Promise(requestAnimationFrame)
    const retained = img.isConnected && w.sent.some(([n])=>n==='output:error')
    send(good+'#retry',3,2)
    for (let i=0;i<30 && img.isConnected;i++) await new Promise(requestAnimationFrame)
    const retried = !img.isConnected && stage.querySelector('img')!.naturalWidth === 3
    // 首次加载失败后同路径补发，也必须重新请求。
    const raw = stage.querySelector('img')!
    Object.defineProperty(raw,'naturalWidth',{value:0})
    send(good+'#retry',4,3)
    for (let i=0;i<30 && raw.isConnected;i++) await new Promise(requestAnimationFrame)
    if (raw.isConnected) throw Error('损坏图片未重新解码')
    iframe.remove()

    const {renderOutput,controlVideo: control,stopActiveVideo} = await import('/js/output-core.js')
    const controlVideo = control as (action: Parameters<typeof control>[0], value?: Parameters<typeof control>[1]) => void
    const host = document.createElement('div')
    document.body.appendChild(host)
    const reports: import('#core/render.js').VideoTime[] = []
    const video = (path: string) => renderOutput(host,{kind:'video',path,src:'data:video/mp4,',autoplay:false},
      {muted:true,send:rep=>reports.push(rep)})
    video('a')
    video('buffering')
    controlVideo('seek',8)
    video('b')
    const next = host.querySelectorAll('video')[1] as import('#core/output-core.js').Player
    next.dispatchEvent(new Event('loadeddata'))
    if (next.currentTime === 8) throw Error('过期定位套用了新片')
    controlVideo('restart')
    const signal = next._restartAbort!.signal
    controlVideo('pause')
    next.dispatchEvent(new Event('error'))
    const active = next.isConnected && host.querySelectorAll('video').length === 1
    stopActiveVideo(host)
    host.remove()
    return [retained,retried,signal.aborted,active,reports.filter(r=>r.error).length]
  })
  assert.deepEqual(media,[true,true,true,true,1])

  const held = await page.evaluate(async () => {
    const {renderOutput,stopActiveVideo} = await import('/js/output-core.js')
    const host = document.createElement('div')
    document.body.appendChild(host)
    const reports: import('#core/render.js').VideoTime[] = []
    renderOutput(host,{kind:'video',path:'keep',src:'data:video/mp4,',autoplay:true},
      {muted:true,send:rep=>reports.push(rep)})
    const old = host.querySelector('video') as HTMLVideoElement
    let paused = false
    let plays = 0
    old.pause = () => { paused = true }
    old.play = async () => { paused = false; plays++ }
    Object.defineProperty(old,'paused',{configurable:true,get:() => paused})
    Object.defineProperty(old,'ended',{configurable:true,get:() => false})
    Object.defineProperty(old,'error',{configurable:true,get:() => null})
    renderOutput(host,{kind:'video',path:'missing',src:'data:video/mp4,broken',autoplay:true},
      {muted:true,send:rep=>reports.push(rep)})
    const next = host.querySelectorAll('video')[1] as HTMLVideoElement | undefined
    next?.dispatchEvent(new Event('error'))
    const kept = old.isConnected && host.querySelectorAll('video').length === 1 && !old.paused && plays > 0
    const toasted = reports.some(rep => !!rep.error)
    stopActiveVideo(host)
    host.remove()
    return [kept, toasted]
  })
  assert.deepEqual(held,[true,true])

  const nativeHold = await page.evaluate(async () => {
    const {renderOutput} = await import('/js/output-core.js')
    const host = document.createElement('div')
    document.body.appendChild(host)
    renderOutput(host,{kind:'image',src:'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"/>')})
    const kept = host.querySelector('img')
    const previous = window.__TAURI_INTERNALS__
    window.__TAURI_INTERNALS__ = {}
    const invoke = window.__TAURI__.core.invoke
    let release: (() => void) | undefined
    const gate = new Promise<void>(resolve => { release = resolve })
    const jpeg = Uint8Array.from(atob('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA='), c => c.charCodeAt(0))
    window.__TAURI__.core.invoke = async (cmd, args) => {
      if (cmd !== 'video_frame') return invoke(cmd, args)
      await gate
      const header = new TextEncoder().encode('{"serial":1,"revision":1,"paused":false,"t":0}\n')
      const bytes = new Uint8Array(header.length + jpeg.length)
      bytes.set(header); bytes.set(jpeg, header.length)
      return bytes.buffer
    }
    renderOutput(host,{kind:'video',path:'next.mp4',nativeFrame:9,autoplay:true},{present(){}})
    const heldNow = !!kept?.isConnected && host.querySelectorAll('img').length === 2
    release!()
    for (let i=0;i<40 && kept?.isConnected;i++) await new Promise(requestAnimationFrame)
    const swapped = !kept?.isConnected && host.querySelectorAll('img').length === 1
    window.__TAURI__.core.invoke = invoke
    window.__TAURI_INTERNALS__ = previous
    host.remove()
    return [heldNow, swapped]
  })
  assert.deepEqual(nativeHold,[true,true])

  const crossHold = await page.evaluate(async () => {
    const {renderOutput} = await import('/js/output-core.js')
    const host = document.createElement('div')
    document.body.appendChild(host)
    renderOutput(host,{kind:'blank',title:'先留住'})
    const kept = host.firstChild
    const previous = HTMLImageElement.prototype.decode
    let release: (() => void) | undefined
    const gate = new Promise<void>(resolve => { release = resolve })
    HTMLImageElement.prototype.decode = function(){ return gate }
    const errors: string[] = []
    renderOutput(host,{kind:'image',src:'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"/>')},{onMediaError:msg=>errors.push(msg)})
    const heldNow = !!kept?.isConnected && host.querySelectorAll('img.out-fit').length === 1
    release!()
    for (let i=0;i<40 && kept?.isConnected;i++) await new Promise(requestAnimationFrame)
    const swapped = !kept?.isConnected && host.querySelectorAll('img.out-fit').length === 1
    HTMLImageElement.prototype.decode = () => Promise.reject(new Error('bad image'))
    renderOutput(host,{kind:'blank',title:'失败也留住'})
    const keptAfterFail = host.querySelector('.out-blank')
    renderOutput(host,{kind:'image',src:'data:image/svg+xml,broken'},{onMediaError:msg=>errors.push(msg)})
    await new Promise(resolve=>setTimeout(resolve,20))
    const keptOnFail = !!keptAfterFail?.isConnected && host.querySelectorAll('img.out-fit').length === 0 && errors.length === 1
    HTMLImageElement.prototype.decode = previous
    host.remove()
    return [heldNow, swapped, keptOnFail]
  })
  assert.deepEqual(crossHold,[true,true,true])

  const typeHold = await page.evaluate(async () => {
    const {renderOutput, stopActiveVideo} = await import('/js/output-core.js')
    const host = document.createElement('div')
    document.body.appendChild(host)
    renderOutput(host,{kind:'blank',title:'先留住'})
    const keptBlank = host.querySelector('.out-blank')
    const previous = HTMLImageElement.prototype.decode
    let release: (() => void) | undefined
    const gate = new Promise<void>(resolve => { release = resolve })
    HTMLImageElement.prototype.decode = function(){ return gate }
    renderOutput(host,{kind:'ppt',slide:{raster:'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='}})
    const pptHeld = !!keptBlank?.isConnected && !!host.querySelector('.slide-canvas')
    release!()
    for (let i=0;i<40 && keptBlank?.isConnected;i++) await new Promise(requestAnimationFrame)
    const pptSwapped = !keptBlank?.isConnected && !!host.querySelector('img.slide-raster')
    HTMLImageElement.prototype.decode = previous
    renderOutput(host,{kind:'blank',title:'再留住'})
    const keptAgain = host.querySelector('.out-blank')
    renderOutput(host,{kind:'video',path:'next.mp4',src:'data:video/mp4,',autoplay:false})
    const videoHeld = !!keptAgain?.isConnected && host.querySelectorAll('video').length === 1
    const incoming = host.querySelector('video')
    incoming?.dispatchEvent(new Event('loadeddata'))
    const videoSwapped = !keptAgain?.isConnected && host.querySelectorAll('video').length === 1
    stopActiveVideo(host)
    host.remove()
    return [pptHeld, pptSwapped, videoHeld, videoSwapped]
  })
  assert.deepEqual(typeHold,[true,true,true,true])

  const pageTurnHold = await page.evaluate(async () => {
    const {renderOutput} = await import('/js/output-core.js')
    const host = document.createElement('div')
    document.body.appendChild(host)
    const gif = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='
    renderOutput(host,{kind:'blank',title:'先留住'})
    const kept = host.querySelector('.out-blank')
    const previous = HTMLImageElement.prototype.decode
    let release: (() => void) | undefined
    const gate = new Promise<void>(resolve => { release = resolve })
    HTMLImageElement.prototype.decode = function(){ return gate }
    renderOutput(host,{kind:'pdf',dataUrl:gif,page:1,index:0,total:1})
    const wrap = host.querySelector('.out-page-stage')
    const pdfHeld = !!kept?.isConnected && !!wrap && getComputedStyle(wrap).backgroundColor !== 'rgb(0, 0, 0)'
    release!()
    for (let i=0;i<40 && kept?.isConnected;i++) await new Promise(requestAnimationFrame)
    const pdfSwapped = !kept?.isConnected && !!host.querySelector('.out-page-stage img.out-fit')
    HTMLImageElement.prototype.decode = previous
    renderOutput(host,{kind:'blank',title:'PPT前'})
    const keptBlank = host.querySelector('.out-blank')
    let releasePpt: (() => void) | undefined
    const gatePpt = new Promise<void>(resolve => { releasePpt = resolve })
    HTMLImageElement.prototype.decode = function(){ return gatePpt }
    renderOutput(host,{kind:'ppt',slide:{raster:gif}})
    renderOutput(host,{kind:'ppt',slide:{raster:gif}})
    const pptHeld = !!keptBlank?.isConnected && host.querySelectorAll('.slide-canvas').length === 1
    releasePpt!()
    for (let i=0;i<40 && keptBlank?.isConnected;i++) await new Promise(requestAnimationFrame)
    const pptSwapped = !keptBlank?.isConnected && host.dataset.outKind === 'ppt'
    HTMLImageElement.prototype.decode = previous
    renderOutput(host,{kind:'blank',title:'歌词前'})
    renderOutput(host,{kind:'lyricshow',songId:'s',title:'',lines:['一句'],secOf:[0],sections:[{name:'',type:'verse',start:0,end:1}],active:0,view:'page',step:1,bg:{mode:'gradient',color:'#111111'}})
    const lyricShown = host.dataset.outKind === 'lyricshow' && !!host.textContent?.includes('一句')
    renderOutput(host,{kind:'lyricshow',songId:'歌B',title:'歌B',lines:['第二句'],secOf:[0],sections:[{name:'',type:'verse',start:0,end:1}],active:0,view:'page',step:1,bg:{mode:'gradient',color:'#222222'}})
    const songChanged = host.dataset.outKind === 'lyricshow' && !!host.textContent?.includes('第二句')
    renderOutput(host,{kind:'lobby',title:'欢迎',kicker:'主日',startAt:Date.now()+65000,startLabel:'19:00'})
    const lobbyClock = !!host.querySelector('.out-lobby-clock') && host.querySelector('.out-lobby-kicker')?.textContent === '主日'
    host.remove()
    return [pdfHeld, pdfSwapped, pptHeld, pptSwapped, lyricShown, songChanged, lobbyClock]
  })
  assert.deepEqual(pageTurnHold,[true,true,true,true,true,true,true])

  page.setDefaultTimeout(12000)
  const switchTimeout = await page.evaluate(async () => {
    const {renderOutput, stopActiveVideo} = await import('/js/output-core.js')
    const host = document.createElement('div')
    document.body.appendChild(host)
    const reports: import('#core/render.js').VideoTime[] = []
    renderOutput(host,{kind:'video',path:'keep',src:'data:video/mp4,',autoplay:true},
      {muted:true,send:rep=>reports.push(rep)})
    const old = host.querySelector('video') as HTMLVideoElement
    let paused = false
    old.pause = () => { paused = true }
    old.play = async () => { paused = false }
    Object.defineProperty(old,'paused',{configurable:true,get:() => paused})
    Object.defineProperty(old,'ended',{configurable:true,get:() => false})
    Object.defineProperty(old,'error',{configurable:true,get:() => null})
    const srcDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src')!
    Object.defineProperty(HTMLMediaElement.prototype, 'src', {
      configurable: true,
      get() { return srcDesc.get!.call(this) },
      set(value) { this.dataset.pendingSrc = String(value) },
    })
    renderOutput(host,{kind:'video',path:'hang',src:'data:video/mp4,hang',autoplay:true},
      {muted:true,send:rep=>reports.push(rep)})
    const waiting = old.isConnected && host.querySelectorAll('video').length === 2
    await new Promise(resolve => setTimeout(resolve, 1000))
    const hangFailed = () => reports.some(rep => rep.path === 'hang' && !!rep.error)
    const stillWaiting = old.isConnected && host.querySelectorAll('video').length === 2 && !hangFailed()
    await new Promise(resolve => setTimeout(resolve, 4200))
    const kept = old.isConnected && host.querySelectorAll('video').length === 1 && hangFailed()
    Object.defineProperty(HTMLMediaElement.prototype, 'src', srcDesc)
    stopActiveVideo(host)
    host.remove()
    return [waiting, stillWaiting, kept]
  })
  page.setDefaultTimeout(6000)
  assert.deepEqual(switchTimeout,[true,true,true])

  const mirror = await page.evaluate(async () => {
    const out = await import('/js/output-main.js')
    const change = (id: string,value: string) => {
      const el = document.getElementById(id) as HTMLInputElement
      el.value = value
      el.dispatchEvent(new Event('change'))
    }
    if (out.isManualPreview()) document.getElementById('stage-manual')!.click()
    const original = window.WebSocket
    let socket!: Socket
    window.WebSocket = class {
      declare onmessage: Socket["onmessage"]
      constructor(){ socket = this }
      close(){}
    }
    change('lan-role','slave')
    change('lan-slave-mode','mirror')
    change('lan-slave-host','stage.test')
    const toggle = () => document.getElementById('btn-lan-slave-toggle')!.click()
    toggle()
    const push = (seq: number | undefined,title: string | null) => socket.onmessage({data:JSON.stringify({
      type:'output',seq,payload:title ? {kind:'blank',title} : null
    })})
    push(8,'live')
    push(undefined,'legacy')
    push(4,'stale')
    if (out.getProgramOutput()!.title !== 'live') throw Error('无序号消息重置了进度')
    push(100,null)
    push(9,'current')
    const current = out.getProgramOutput()!.title
    const old = socket
    toggle()
    toggle()
    push(1,'reconnected')
    const after = out.getProgramOutput()!.title
    change('lan-role','off')
    window.WebSocket = original
    return [current,after,old.onopen,old.onmessage]
  })
  assert.deepEqual(mirror,['current','reconnected',null,null])
  const cache = await page.evaluate(async()=>{
    const pg=await import('/js/program.js')
    const {flushStore}=await import('/js/store-sync.js')
    const {normalizeEvents}=await import('/js/program-store.js')
    const make=(id: string,body: string)=>({id,name:id,title:id,type:'blank',body} as ProgramItem)
    pg.programInsertItems([make('long', 'X'.repeat(80))],{focus:false})
    await flushStore()
    const ev=pg.getCurrentProgramEvent()!
    ev.items.find(x=>x.id==='long')!.body=''
    pg.programInsertItems([make('short','hello')],{focus:false})
    const stored=(): ProgramEvent[]=>JSON.parse(localStorage.getItem('sp.program.events')!)
    const restoredLength=normalizeEvents(stored()).flatMap(e=>e.items).find(i=>i.id==='long')!.body!.length
    await flushStore()
    const orig=Storage.prototype.setItem
    Storage.prototype.setItem=function(k,v){
      if(k==='sp.program.events')throw new DOMException('quota','QuotaExceededError')
      return orig.call(this,k,v)
    }
    const result=pg.programInsertItems([make('new-item','hello')],{focus:false})
    const flushed=await flushStore()
    const before: Record<string,boolean|number> = {restoredLength,insertReportedOk:result.ok,flushed,inMemory:pg.getCurrentProgramEvent()!.items.some(i=>i.id==='new-item'),saved:stored().flatMap(e=>e.items).some(i=>i.id==='new-item')}
    const calls: [string,Args][]=[]
    const invoke=window.__TAURI__.core.invoke
    window.__TAURI__.core.invoke=async(cmd,args)=>{
      calls.push([cmd,args])
      return invoke(cmd,args)
    }
    const closing=window.hooks['main:close-requested'][0]({payload:false})
    for(let i=0;i<60 && !document.querySelector<HTMLElement>('[data-role="cancel"]')!;i++) {
      await new Promise(requestAnimationFrame)
    }
    if(!document.querySelector<HTMLElement>('[data-role="cancel"]')!) throw Error('missing close warning')
    document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))
    await closing
    before.cancelSafe=!calls.some(([cmd])=>cmd==='quit_app') &&
      calls.some(([cmd,args])=>cmd==='close_request_handled' && args.active===false)
    window.__TAURI__.core.invoke=invoke
    Storage.prototype.setItem=orig
    const retry=await flushStore({drain:true})
    return {...before,retry,restored:stored().flatMap(e=>e.items).some(i=>i.id==='new-item')}
  })
  assert.deepEqual(cache,{restoredLength:0,insertReportedOk:false,flushed:false,inMemory:true,saved:false,cancelSafe:true,retry:true,restored:true})
  assert.deepEqual(errors,[])
  // 旧场次外置正文仍可恢复。首条图片未解码时连续前进，迟到的结果不能覆盖最后一条。
  const switches = await page.evaluate(async () => {
    const {normalizeEvents, LS_BODIES} = await import('/js/program-store.js')
    const pg = await import('/js/program-activate.js')
    const old = localStorage.getItem(LS_BODIES)
    localStorage.setItem(LS_BODIES, JSON.stringify({legacy:'旧正文'}))
    const [event] = normalizeEvents([{id:'legacy', items:[
      {id:'a',type:'image',path:'data:image/png;base64,AA=='}, {id:'b',type:'image',path:'data:image/png;base64,AQ=='},
      {id:'c',type:'blank',_bodyRef:'legacy'}
    ]}])
    if (old == null) localStorage.removeItem(LS_BODIES)
    else localStorage.setItem(LS_BODIES, old)
    const committed: (ProgramItem['id'] | null)[] = []
    const releases: (()=>void)[] = []
    const decode = HTMLImageElement.prototype.decode
    HTMLImageElement.prototype.decode = function () {
      if (!event.items.some(item => item.path === this.src)) return decode.call(this)
      return new Promise<void>(resolve => releases.push(resolve))
    }
    try {
      pg.bindActivateHost({
        curEvent: () => event, getActiveItemId: () => null,
        setActiveItemId: id => committed.push(id), getSplitAvMode: () => false,
      })
      const first = pg.activate(event.items[0])
      pg.programStep(1)
      const cursor = pg.programTransition()?.id
      pg.programStep(1)
      releases.reverse().forEach(done => done())
      const stale = await first
      await new Promise(requestAnimationFrame)
      return [event.items[2].body, cursor, releases.length, stale, committed]
    } finally {
      HTMLImageElement.prototype.decode = decode
    }
  })
  assert.deepEqual(switches, ['旧正文','b',2,false,['c']])
  assert.deepEqual(errors,[])
  // 用浏览器生成真实矢量 PDF。同一页切换输出分辨率时不能复用低清预热图。
  const paper = await browser.newPage()
  await paper.setContent('<style>@page{size:960px 540px;margin:0}</style><p style="border:1px solid red">PDF 012345</p>')
  const pdfBytes = await paper.pdf({preferCSSPageSize:true})
  await paper.setContent('<style>@page{size:960px 540px;margin:0}body{background:linear-gradient(90deg,#fff,#afdbfa);font:42px Microsoft YaHei;color:#703363;padding:60px}</style><div>本周通和</div><div style="margin-top:140px;font-size:26px">通知与安排 012345</div>')
  const typo=await paper.pdf({preferCSSPageSize:true,printBackground:true})
  await page.route('**/typo.pdf',route=>route.fulfill({body:typo,contentType:'application/pdf'}))
  const openTypo=()=>page.evaluate(async()=>{
    const {openPageEditor}=await import('/js/page-edit.js')
    void openPageEditor({kind:'pdf',path:'http://stage.test/typo.pdf',page:0})
  })
  const typoFrame=()=>page.evaluate(async()=>{
    const pdf=await import('/js/pdf.js')
    await pdf.playPage('http://stage.test/typo.pdf',0,{stay:true})
    const frame=(await import('/js/output-main.js')).getCurrentOutput()
    if(frame.kind!=='pdf'||frame.overlay)throw Error('期望 PDF 原页，不带叠字')
    return frame.dataUrl
  })
  const originalTypo=await typoFrame()
  await openTypo()
  const typoDialog=page.locator('#pdf-correction')
  await typoDialog.locator('canvas').waitFor()
  await typoDialog.locator('.pc-hit[title="和"]').click()
  await typoDialog.locator('input').fill('知')
  await typoDialog.locator('[data-try]').click()
  await typoDialog.locator('[data-save]:enabled').waitFor()
  assert.match(await typoDialog.locator('[role=status]').innerText(),/原页字形/)
  assert.ok(await typoFrame()===originalTypo,'应保留原始 PDF 画面')
  await typoDialog.screenshot({path:'.tmp-test/pdf-correction.png'})
  await typoDialog.locator('[data-save]').click()
  await typoDialog.waitFor({state:'hidden'})
  const correctedTypo=await typoFrame()
  const pixels=await page.evaluate(async urls=>{
    const canvas=document.createElement('canvas'),ctx=canvas.getContext('2d')!
    const read=async(url:string)=>{
      const img=new Image();img.src=url;await img.decode()
      canvas.width=img.naturalWidth;canvas.height=img.naturalHeight
      ctx.drawImage(img,0,0)
      return new Uint32Array(ctx.getImageData(0,0,canvas.width,canvas.height).data.buffer)
    }
    const a=await read(urls[0]),b=await read(urls[1])
    let changed=0,outside=0
    for(let i=0;i<a.length;i++)if(a[i]!==b[i]){
      changed++
      const x=i%canvas.width/canvas.width,y=Math.floor(i/canvas.width)/canvas.height
      if(x<.195||x>.25||y<.115||y>.23)outside++
    }
    return {changed,outside}
  },[originalTypo,correctedTypo])
  console.log('PDF pixel check',pixels)
  assert.ok(pixels.changed>0)
  assert.equal(pixels.outside,0)
  await openTypo()
  await typoDialog.locator('.modified[title="知"]').waitFor()
  await typoDialog.locator('[data-reset]').click()
  await typoDialog.locator('.pc-hit[title="和"]').waitFor()
  await typoDialog.locator('[data-save]').click()
  await typoDialog.waitFor({state:'hidden'})
  assert.ok(await typoFrame()===originalTypo,'应保留原始 PDF 画面')
  await openTypo()
  await typoDialog.locator('.pc-hit[title="和"]').click()
  await typoDialog.locator('input').fill('福')
  await typoDialog.locator('[data-try]').click()
  await typoDialog.locator('[data-save]:enabled').waitFor()
  assert.match(await typoDialog.locator('[role=status]').innerText(),/系统字体/)
  await typoDialog.locator('[data-cancel]').click()
  assert.ok(await typoFrame()===originalTypo,'应保留原始 PDF 画面')
  console.log('PDF single glyph replacement, fallback, cancel and restore PASS')
  await paper.close()
  await page.route('**/quality.pdf', route=>route.fulfill({body:pdfBytes,contentType:'application/pdf'}))
  const pdfFrames = await page.evaluate(async () => {
    const pdf = await import('/js/pdf.js')
    const output = await import('/js/output-main.js')
    const mode = document.querySelector<HTMLSelectElement>('#resolution-live')!
    const path = 'http://stage.test/quality.pdf'
    const frames = []
    mode.value='hd'
    await pdf.prepareShowPage(path,0,new AbortController().signal)
    const monitor = new Option('测试扩展屏','99',true,true)
    Object.assign(monitor.dataset,{width:'2560',height:'1440'})
    document.querySelector<HTMLSelectElement>('#sel-monitor')!.add(monitor)
    for(const value of ['full','uhd','hd','auto']){
      mode.value=value
      await pdf.playPage(path,0,{stay:true})
      const frame = output.getCurrentOutput()
      if(frame.kind!=='pdf') throw new Error('PDF 未输出')
      const img=new Image()
      img.src=frame.dataUrl
      await img.decode()
      frames.push({width:img.naturalWidth,height:img.naturalHeight,png:img.src.startsWith('data:image/png;')})
    }
    return frames
  })
  assert.deepEqual(pdfFrames.map(f=>f.width),[1920,3840,1280,2560])
  // Chromium 打印时纸张尺寸有小数舍入，等比渲染允许一像素误差。
  for(const frame of pdfFrames) assert.ok(frame.png && Math.abs(frame.height-frame.width*9/16)<=1)
  await page.reload()
  await ready()
  await page.route("**/intro.mp3",route=>route.abort())
  const timerTest=await page.evaluate(async()=>{
    const pg=await import('/js/program.js')
    const out=await import('/js/output-main.js')
    const {openingTarget}=await import('/js/program-countdown.js')
    const click=(id:string)=>document.getElementById(id)!.click()
    const text=()=>document.getElementById('topbar-cd-pill')!.textContent||''
    const delay=()=>new Promise(resolve=>setTimeout(resolve,320))
    const makeShow=(id:string)=>pg.appendImportedProgramEvent({id,name:id,items:[
      {id:id+'0',path:'intro.mp3',name:'暖场',type:'audio'},
      {id:id+'1',path:'',name:'略过',type:'blank',skipped:true},
      {id:id+'2',path:'',name:'首张',type:'blank',title:id+'首页',blankKind:'title'}
    ]})
    await out.setOutputBlack(false)
    await out.setOutputFrozen(false)
    if(out.isManualPreview()){click('stage-manual');await delay()}
    makeShow('早场')
    const audio=openingTarget(false).label
    const activated:string[]=[]
    document.addEventListener('sp:program-activated',e=>activated.push(String(e.detail.id)))
    const saved=performance.now.bind(performance)
    let elapsed=0
    Object.defineProperty(performance,'now',{configurable:true,value:()=>saved()+elapsed})
    const advance=async()=>{elapsed+=31000;await delay()}
    const start=(project=false)=>{
      click('btn-timers-toggle')
      click('cd-mode-duration')
      document.querySelector<HTMLElement>('[data-cd-min="0.5"]')!.click()
      const box=document.getElementById('cd-autostart-program') as HTMLInputElement
      if(!box.checked)box.click()
      click(project?'cd-modal-go':'cd-modal-only-start')
    }
    try{
      start(true)
      await delay()
      elapsed+=8000
      click('topbar-cd-pill')
      const paused=text()
      click('btn-timers-toggle')
      click('cd-modal-close')
      const reopened=text()
      click('topbar-cd-pill')
      await advance()
      const first=pg.programActiveItem()?.id
      const frame=out.getCurrentOutput().title
      start()
      elapsed+=12000
      await delay()
      click('btn-timers-toggle')
      click('cd-project-current')
      await delay()
      const remaining=text()
      out.pushToOutput({kind:'blank',title:'手动切换'},out.claimOutputSeq())
      await advance()
      const takeover=out.getCurrentOutput().title
      start()
      await out.setOutputBlack(true)
      await advance()
      const black=text()
      await out.setOutputBlack(false)
      start()
      await out.setOutputFrozen(true)
      await advance()
      const frozen=text()
      await out.setOutputFrozen(false)
      click('topbar-cd-pill');click('topbar-cd-pill')
      await delay()
      start()
      makeShow('晚场')
      await advance()
      const changed=text()
      const before=activated.slice()
      click('topbar-cd-pill')
      click('cd-auto-now')
      await delay()
      start()
      click('cd-reset')
      await advance()
      return {remaining,takeover,black,audio,paused,reopened,first,frame,frozen,changed,before,activated}
    }finally{Reflect.deleteProperty(performance,'now')}
  })
  assert.match(timerTest.remaining,/^00:1[5678]/)
  assert.equal(timerTest.takeover,'手动切换')
  assert.match(timerTest.black,/重试/)
  assert.match(timerTest.audio,/暖场/)
  assert.match(timerTest.paused,/已暂停/)
  assert.equal(timerTest.paused,timerTest.reopened)
  assert.equal(timerTest.first,'早场2')
  assert.equal(timerTest.frame,'早场首页')
  assert.match(timerTest.frozen,/重试/)
  assert.match(timerTest.changed,/重试/)
  assert.deepEqual(timerTest.before,['早场2','早场2'])
  assert.deepEqual(timerTest.activated,['早场2','早场2','晚场2'])
  console.log('Countdown first visual, pause, retry, event switch and reset PASS')
  await page.reload()
  await ready()
  await page.setViewportSize({width:1920,height:1080})
  const songFrame=await page.evaluate(async()=>{
    const pg=await import('/js/program.js')
    const out=await import('/js/output-main.js')
    const items=[0,1,0].map((sectionIndex,n)=>({id:'theme'+n,type:'lyrics' as const,path:'',name:'晨光',text:'[主歌]\n晨光照进窗里\n我们迎接新的一天',songId:'demo-theme',sectionIndex}))
    pg.appendImportedProgramEvent({id:'theme-test',name:'主题测试',items})
    await (await import('/js/program-activate.js')).activate(items[0])
    return out.getCurrentOutput()
  })
  const themePanel=page.locator('#pg-lyric-theme')
  async function openGroupTheme(){
    await page.click('#pg-outline [data-id="theme0"] [data-op="more"]')
    await page.click('#pg-card-actions [data-op="lyric-theme"]')
    await themePanel.locator('.out-lshow').waitFor()
  }
  await openGroupTheme()
  await themePanel.getByText('深蓝',{exact:true}).click()
  await page.waitForTimeout(250)
  await page.locator('#preview').screenshot({path:'.tmp-test/theme-side.png'})
  await themePanel.locator('[data-close]').click()
  const themeRows=()=>page.evaluate(async()=>(await import('/js/program.js')).getCurrentProgramEvent()!.items.map(i=>i.lyricTheme?.gradient||''))
  assert.deepEqual(await themeRows(),['','',''])
  await page.setViewportSize({width:1280,height:720})
  await openGroupTheme()
  await themePanel.getByText('松绿',{exact:true}).click()
  await themePanel.locator('[data-key=font]').selectOption('song')
  await themePanel.locator('[data-key=mode]').selectOption('page')
  await themePanel.screenshot({path:'.tmp-test/theme-mid.png'})
  await themePanel.locator('[data-apply]').click()
  assert.deepEqual(await themeRows(),['#167764','#167764',''])
  assert.deepEqual(await page.evaluate(async()=>(await import('/js/output-main.js')).getCurrentOutput()),songFrame)
  const themedFrame=await page.evaluate(async()=>{
    const pg=await import('/js/program.js')
    await (await import('/js/program-activate.js')).activate(pg.getCurrentProgramEvent()!.items[1])
    const out=(await import('/js/output-main.js')).getCurrentOutput()
    if(out.kind==='lyricshow')return [out.bg?.color,out.style?.font,out.view]
    return []
  })
  assert.deepEqual(themedFrame,['#167764','song','page'])
  await openGroupTheme()
  await themePanel.locator('[data-reset]').click()
  await themePanel.locator('[data-apply]').click()
  assert.deepEqual(await themeRows(),['','',''])
  console.log('Group lyrics theme preview, cancel, scoped save and restore PASS')
  await page.reload()
  await ready()
  const readLive=()=>page.evaluate(async()=>(await import('/js/program.js')).getCurrentProgramEvent()!)
  await page.evaluate(async()=>{
    let resume=()=>{},changed=false
    Object.assign(window,{finishCopy:(altered:boolean)=>{changed=altered;resume()}})
    const api=window.__TAURI__.core,original=api.invoke
    api.invoke=async(cmd,args)=>{
      if(cmd==='refresh_program_folder')return {root:'D:/现场',skipped:0,versions:['10-1','11-2'],files:['D:/现场/本周通知.pptx','D:/现场/证道/信息.pptx']}
      if(cmd==='pick_program_folder')throw Error('不应重新选择目录')
      if(cmd==='service_file_digest'&&'path' in args)return String(args.path)+(changed?'changed':'')
      if(cmd==='import_media'&&'path' in args){
        await new Promise<void>(resolve=>{resume=resolve;document.body.dataset.copying='yes'})
        delete document.body.dataset.copying
        return String(args.path)
      }
      if(cmd==='parse_pptx'){
        const raster='data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='
        await new Promise(resolve=>setTimeout(resolve,220))
        return {slides:[{raster},{raster}]}
      }
      return original(cmd,args)
    }
    localStorage.setItem('sp.folder.live-arrivals',JSON.stringify({root:'D:/现场',recursive:true,seen:[]}))
    const pg=await import('/js/program.js')
    pg.appendImportedProgramEvent({id:'other-live',name:'其他场次',items:[]})
    pg.appendImportedProgramEvent({id:'live-arrivals',name:'现场',service:{kind:'sunday',date:'2026-12-27'},
      items:['开场','第二页','第三页'].map(name=>({id:name,type:'blank',title:name,name,path:'',servicePart:'worship'}))})
    globalThis.dispatchEvent(new Event('focus'))
    const out=await import('/js/output-main.js')
    if(out.isManualPreview())document.getElementById('stage-manual')!.click()
    await out.setOutputBlack(false)
    await out.setOutputFrozen(false)
    const activate=await import('/js/program-activate.js')
    await activate.activate(pg.getCurrentProgramEvent()!.items[0])
  })
  const frameNow=()=>page.evaluate(async()=>{
    const out=await import('/js/output-main.js')
    return [(await import('/js/program.js')).programActiveItem()?.id,out.getCurrentOutput().title,out.getProgramOutput().title]
  })
  assert.deepEqual(await frameNow(),['开场','开场','开场'])
  const arrival=page.locator('#pg-folder-arrivals')
  async function startCopy(key='notice'){
    await arrival.locator('[data-part='+key+']').click()
    await page.waitForSelector('body[data-copying=yes]')
    assert.equal(await page.locator('#import-wait[open]').count(),0)
  }
  async function finishCopy(changed=false){
    await page.evaluate(value=>(window as typeof window & {finishCopy:(changed:boolean)=>void}).finishCopy(value),changed)
    await page.locator('#pg-arrival-progress').waitFor({state:'hidden'})
  }
  await startCopy()
  await finishCopy(true)
  assert.equal((await readLive()).items.length,3)
  await page.evaluate(()=>(window as typeof window & {finishCopy:(changed:boolean)=>void}).finishCopy(false))
  await startCopy()
  await page.click('#btn-live-lock')
  await finishCopy()
  assert.equal((await readLive()).items.length,3)
  await page.click('#btn-live-lock')
  assert.deepEqual(await frameNow(),['开场','开场','开场'])
  await startCopy()
  await page.evaluate(async()=> (await import('/js/program.js')).programSelectEvent('other-live'))
  await finishCopy()
  assert.equal((await readLive()).items.length,0)
  await page.evaluate(async()=> (await import('/js/program.js')).programSelectEvent('live-arrivals'))
  assert.equal((await readLive()).items.length,3)
  await startCopy()
  for(let n=0;n<3;n++)await page.click('#pg-next')
  assert.deepEqual(await frameNow(),['第三页','第三页','第三页'])
  await finishCopy()
  assert.deepEqual(await frameNow(),['第三页','第三页','第三页'])
  await startCopy('sermon')
  await finishCopy()
  assert.deepEqual((await readLive()).items.map(it=>it.servicePart),['worship','worship','worship','sermon','sermon','notice','notice'])
  assert.deepEqual(await frameNow(),['第三页','第三页','第三页'])
  console.log('Live import with file change, lock, show switch, paging and program output PASS')
  // 桌面端 stage_apply 异步确认。拒绝时不得提前更新当前节目和走台计时。
  await page.addInitScript(() => {
    window.__TAURI_INTERNALS__ = {}
    document.addEventListener('readystatechange', () => {
      const original = window.__TAURI__.core.invoke
      window.__TAURI__.core.invoke = (cmd,args) => cmd === 'stage_read'
        ? {revision:0,selection_revision:0,preview_revision:0,frame:0,manual:false,
           pending:false,frozen:false,black:false,preview:{kind:'clear'},program:{kind:'clear'}}
        : original(cmd,args)
    }, {once:true})
  })
  await page.reload()
  await ready()
  const activation = await page.evaluate(async () => {
    const stage = await import('/js/stage-bus.js')
    const program = await import('/js/program-activate.js')
    const item = {id:'deferred', type:'blank', title:'待确认'} as ProgramItem
    const event = {id:'test',items:[item]} as ProgramEvent
    const activated: (ProgramItem['id'] | null)[] = []
    program.bindActivateHost({curEvent:()=>event,setActiveItemId:id=>activated.push(id)})
    let respond!: (ok: boolean) => void
    const original = window.__TAURI__.core.invoke
    window.__TAURI__.core.invoke = (cmd,args) => {
      if (cmd !== 'stage_apply') return original(cmd,args)
      const {id,change} = (args as {request: Request}).request
      return new Promise(resolve => {
        respond = ok => {
          const revision = stage.mixer.revision+1
          resolve(ok ? {id,state:{...stage.mixer,revision,selection_revision:revision,
            preview_revision:revision,preview:change.preview}} : {id,state:stage.mixer,error:'指令过期'})
        }
      })
    }
    const run = async (ok: boolean) => {
      const pending = program.activate(item)
      await new Promise(resolve=>setTimeout(resolve,0))
      const before = activated.length
      respond(ok)
      return [before,await pending,activated.length]
    }
    return [await run(false),await run(true)]
  })
  assert.deepEqual(activation,[[0,false,0],[0,true,1]])
  await page.evaluate(async () => {
    const stage = await import('/js/stage-bus.js')
    window.readings = 0
    document.addEventListener('sp:temporary-reading',()=>window.readings++)
    const original = window.__TAURI__.core.invoke
    window.__TAURI__.core.invoke = (cmd,args) => {
      if (cmd !== 'stage_apply') return original(cmd,args)
      const {id,change} = (args as {request: Request}).request
      return new Promise(resolve => {
        window.replyReading = ok => {
          window.replyReading = null
          const revision = stage.mixer.revision+1
          resolve(ok ? {id,state:{...stage.mixer,revision,selection_revision:revision,
            pending:true,preview_revision:revision,preview:change.preview}} : {id,state:stage.mixer,error:'指令过期'})
        }
      })
    }
    const quick = await import('/js/bible-quick.js')
    quick.openBibleQuick()
  })
  const input = page.locator('#bible-quick-input')
  await input.fill('诗23:1-2')
  await page.waitForFunction(()=>document.querySelector<HTMLElement>('#bible-quick-preview')!.textContent.includes('23:'))
  await input.dispatchEvent('keydown',{key:'Enter',isComposing:true})
  await input.dispatchEvent('keydown',{key:'Enter',repeat:true})
  await page.waitForTimeout(100)
  assert.equal(await page.evaluate(()=>!!window.replyReading),false)
  for (const ok of [false,true]) {
    await input.press('Enter')
    await page.waitForFunction(()=>!!window.replyReading)
    assert.equal(await page.evaluate(()=>window.readings),0)
    assert.ok(await input.isVisible())
    await page.evaluate(ok=>window.replyReading!(ok),ok)
    await page.waitForFunction(ok=>document.querySelector<HTMLElement>('#sp-toast-box')!.textContent.includes(ok?'预监待切出':'指令过期'),ok)
    assert.equal(await input.isVisible(),!ok)
    assert.equal(await page.evaluate(()=>window.readings),Number(ok))
  }
  assert.deepEqual(errors,[])
  const returns = await page.evaluate(async () => {
    const room = await import('/js/stage-room.js')
    const {emitBus} = await import('/js/sp-bus.js')
    const original = (await import('/js/output-main.js')).getCurrentOutput()
    if (!original.selectionId || original.kind !== 'bible') throw Error('缺少经文画面标识')
    document.querySelector('#panel-program')!.classList.add('active')
    document.dispatchEvent(new CustomEvent('sp:program-activated',{detail:{type:'bible'}}))
    document.dispatchEvent(new CustomEvent('sp:temporary-reading'))
    emitBus('sp:output-changed',{...original,selectionId:'another'})
    const stillTemporary = !!room.interruptionInfo()
    emitBus('sp:output-changed',structuredClone(original))
    return [stillTemporary,!!room.interruptionInfo()]
  })
  assert.deepEqual(returns,[true,false])
  assert.deepEqual(errors,[])
  // 首次切歌回执延迟时接连前进两首、后退两首。
  await page.addInitScript(()=>{
    localStorage.setItem('sp.audio.library',JSON.stringify(['A','B','C','D'].map(name=>({name,path:name+'.mp3'}))))
  })
  await page.route(/\/[A-D]\.mp3$/,route=>route.abort())
  await page.reload()
  await ready()
  // 从节目单启用保护，首次进入音频库无需再切开关。
  const guardResult = await page.evaluate(async () => {
    const audio = await import('/js/audio.js')
    const stage = await import('/js/stage-bus.js')
    const original = window.__TAURI__.core.invoke
    const played: string[] = []
    let engine = {session:0,exists:false,playing:false,paused:false,path:''}
    window.__TAURI__.core.invoke = async (cmd,args) => {
      if (cmd==='audio_state') return engine
      if (cmd!=='stage_apply') return original(cmd,args)
      const {id,change,expectedRevision}=(args as {request: Request}).request
      const revision=expectedRevision+1
      if(change.audio?.action==='play'){
        played.push(change.audio.path!)
        engine={session:revision,exists:true,playing:true,paused:false,path:change.audio.path!}
      } else if(change.audio?.action==='pause'||change.audio?.action==='resume'){
        engine.paused=change.audio.action==='pause'
        engine.playing=!engine.paused
      } else if(change.audio?.action==='stop'){
        engine={session:revision,exists:false,playing:false,paused:false,path:''}
      }
      return {id,state:{...stage.mixer,revision,audio_live:engine}}
    }
    document.getElementById('pg-replay-guard')!.click()
    const switches = () => ['pg','audio','video'].map(scope =>
      document.getElementById(scope+'-replay-guard')!.getAttribute('aria-pressed'))
    const on=switches()
    document.dispatchEvent(new CustomEvent('sp:switch-module',{detail:'audio'}))
    await new Promise(requestAnimationFrame)
    const card = (name:string) => document.querySelector<HTMLElement>('.audio-card[data-path="'+name+'.mp3"]')!
    const click = async (name:string) => {
      card(name).click()
      await new Promise(requestAnimationFrame)
      await stage.applyStage({sync:true})
      await new Promise(requestAnimationFrame)
    }
    await click('A')
    await audio.toggleAudio()
    const paused=engine.paused
    await audio.toggleAudio()
    const resumed=engine.playing
    await click('B')
    await click('A')
    const blocked = card('A').classList.contains('is-replay-warn')
    await audio.stopAudio()
    const badge=!!card('B').querySelector('.media-played-badge')
    await click('B')
    const stopped = card('B').classList.contains('is-replay-warn')
    const beforeConfirm=played.slice()
    await new Promise(resolve=>setTimeout(resolve,550))
    await click('B')
    document.getElementById('audio-replay-guard')!.click()
    const off=switches()
    await click('A')
    return {beforeConfirm,played,blocked,stopped,paused,resumed,badge,on,off}
  })
  assert.deepEqual(guardResult,{beforeConfirm:['A.mp3','B.mp3'],played:['A.mp3','B.mp3','B.mp3','A.mp3'],
    blocked:true,stopped:true,paused:true,resumed:true,badge:true,on:['true','true','true'],off:['false','false','false']})
  await page.reload()
  await ready()
  for (const keys of [['ArrowRight','ArrowRight','ArrowLeft','ArrowLeft'],[']',']','[','[']]) {
    const music = await page.evaluate(async (keys: string[])=>{
      const audio = await import('/js/audio.js')
      const stage = await import('/js/stage-bus.js')
      const original=window.__TAURI__.core.invoke
      const played: string[] = [], rejected: string[] = []
      let engine: {session: number; exists: boolean; path?: string | null; playing?: boolean; position?: number} =
        stage.mixer.audio_live || {session:0,exists:false}
      let release!: () => void
      const gate=new Promise<void>(resolve=>{release=resolve})
      window.__TAURI__.core.invoke=async(cmd,args)=>{
        if(cmd==='audio_state') return engine
        if(cmd!=='stage_apply') return original(cmd,args)
        const {id,change,expectedRevision,issuedAt}=(args as {request: Request}).request
        const a=change.audio, revision=expectedRevision+1
        if(a?.action==='play') {
          // Rust 在执行前检查 3 秒时限。第一首已受理，但打开设备和回执可能很慢。
          if(Date.now()-issuedAt>3000) {
            rejected.push('过期:'+a.path)
            return {id,state:stage.mixer,error:'画面指令已过期'}
          }
          if(played.length===1) await gate
          if(a.session!==engine.session) {
            rejected.push(a.path!)
            return {id,state:stage.mixer,error:'音频已切换'}
          }
          played.push(a.path!)
          engine={session:revision,path:a.path,playing:true,exists:true,position:0}
        }
        return {id,state:{...stage.mixer,revision,audio_live:engine}}
      }
      await audio.playByPath('B.mp3',{pushOutput:false})
      await new Promise(requestAnimationFrame)
      for(const key of keys){
        document.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true,cancelable:true}))
        await new Promise(requestAnimationFrame)
      }
      if(keys[0]==='ArrowRight') await new Promise(resolve=>setTimeout(resolve,3200))
      release()
      await stage.applyStage({sync:true})
      await new Promise(requestAnimationFrame)
      const {path,playing}=audio.getAudioSnapshot()
      window.__TAURI__.core.invoke=original
      return {played,rejected,path,playing,engine:engine.path}
    },keys)
    assert.deepEqual(music,{played:['B.mp3','C.mp3','B.mp3'],rejected:[],path:'B.mp3',playing:true,engine:'B.mp3'})
  }
  assert.deepEqual(errors,[])
  // 模拟慢声卡。检查实际下发的操作，不能只看 UI 图标。
  const controls = await page.evaluate(async () => {
    const audio = await import('/js/audio.js')
    const stage = await import('/js/stage-bus.js')
    const original = window.__TAURI__.core.invoke
    let engine = stage.mixer.audio_live as {session: number; exists: boolean; path?: string; playing?: boolean; paused?: boolean; position?: number}
    let gate: Promise<void> | null = null
    let release!: () => void
    let trace: [string, string | number | null][] = []
    let rejectStop = false
    const results: Record<string, {trace: [string, string | number | null][]; playing: boolean | undefined; ui: boolean; stopped: boolean}> = {}
    const tick = () => new Promise(requestAnimationFrame)
    window.__TAURI__.core.invoke = async (cmd,args) => {
      if (cmd === 'audio_state') return engine
      if (cmd !== 'stage_apply') return original(cmd,args)
      const {id,change,expectedRevision} = (args as {request: Request}).request
      const op = change.audio, revision = expectedRevision+1
      if (op) {
        if (op.session !== engine.session) throw Error('控制目标已变化')
        trace.push([op.action,op.path ?? op.t ?? op.v ?? null])
        if (op.action === 'play') {
          await gate
          engine = {session:revision,path:op.path,playing:true,exists:true,position:0}
        }
        if (op.action === 'stop') {
          if (rejectStop) return {id,state:stage.mixer,error:'模拟停止失败'}
          engine = {session:revision,exists:false,playing:false}
        }
        if (op.action === 'pause') engine = {...engine,playing:false,paused:true}
        if (op.action === 'seek') {
          await gate
          engine = {...engine,position:op.t}
        }
      }
      return {id,state:{...stage.mixer,revision,audio_live:engine}}
    }
    try {
      for (const action of ['pause','volume','seek','drag','stopFail','stop'] as const) {
        gate = null
        trace = []
        await audio.playByPath('A.mp3',{pushOutput:false})
        trace = []
        gate = new Promise<void>(resolve => {release=resolve})
        rejectStop = action === 'stopFail'
        if (action === 'drag') audio.seekAudio(10)
        else audio.audioStep(1)
        await tick()
        let done: Promise<unknown> | undefined
        if (action === 'pause') done = audio.toggleAudio()
        if (action === 'volume') {
          audio.setAudioVolume(0.6)
          audio.setAudioVolume(0.33)
          await new Promise(resolve => setTimeout(resolve,200))
        }
        if (action === 'seek' || action === 'drag') {
          audio.seekAudio(20)
          done = audio.seekAudio(42)
        }
        if (action === 'stop') {
          audio.audioStep(1)
          document.querySelector<HTMLElement>('#bg-audio-stop')!.click()
        }
        if (rejectStop) document.querySelector<HTMLElement>('#bg-audio-stop')!.click()
        release()
        await done
        await tick()
        await stage.applyStage({sync:true})
        const status = document.querySelector('#sp-toast-box')!.textContent || ''
        results[action] = {trace,playing:engine.playing,ui:audio.getAudioSnapshot().playing,
          stopped:status.includes('已停止背景音乐')}
      }
    } finally {window.__TAURI__.core.invoke=original}
    return results
  })
  const playB: [string, string | null] = ['play','B.mp3']
  const live = {playing:true,ui:true,stopped:false}
  assert.deepEqual(controls.pause,{trace:[playB,['pause',null]],playing:false,ui:false,stopped:false})
  assert.deepEqual(controls.volume,{...live,trace:[playB,['set_volume',0.33]]})
  assert.deepEqual(controls.seek,{...live,trace:[playB,['seek',42]]})
  assert.deepEqual(controls.drag,{...live,trace:[['seek',10],['seek',42]]})
  assert.deepEqual(controls.stopFail,{...live,trace:[playB,['stop',null]]})
  assert.deepEqual(controls.stop,{trace:[playB,['stop',null]],playing:false,ui:false,stopped:true})
  assert.deepEqual(errors,[])
  await page.route("**/*.mp3",route=>route.abort())
  await page.setViewportSize({width:1680,height:960})
  await page.evaluate(async()=>{
    const pg=await import('/js/program.js')
    const invoke=window.__TAURI__.core.invoke
    window.__TAURI__.core.invoke=async (cmd,args)=>{
      if(cmd==='existing_files')return []
      if(cmd==='measure_track')return [-10,-1]
      if(cmd==='pick_save_path')return 'report.txt'
      if(cmd==='write_text_file'){localStorage.setItem('test-report',String(args && 'text' in args ? args.text : ''));return}
      return invoke(cmd,args)
    }
    pg.appendImportedProgramEvent({id:'demo',name:'演出测试',items:[
      {id:'one',type:'blank',name:'开场',path:''},
      {id:'two',type:'audio',name:'音乐',path:'演出.mp3'},
    ]})
    document.dispatchEvent(new CustomEvent('sp:switch-module',{detail:'program'}))
    document.dispatchEvent(new CustomEvent('sp:program-activated',{detail:{id:'one',type:'blank'}}))
  })
  await page.evaluate(async()=>{
    const lyrics=await import('/js/lyrics-show.js')
    lyrics.restoreSongs([{id:'insert-demo',title:'插入测试',text:'[主歌]\n第一段\n\n[副歌]\n第二段'}])
  })
  const order=()=>page.evaluate(async()=>(await import('/js/program.js')).getCurrentProgramEvent()?.items.map(i=>i.songId||i.id))
  const undoInsert=async()=>{
    await page.evaluate(async()=> (await import('/js/undo.js')).undoLast())
    assert.deepEqual(await order(),['one','two'])
  }
  const chooseSong=async()=>{
    await page.click('#pg-card-actions [data-op="insert-lyrics"]')
    await page.locator('#room-song [data-local] button').filter({hasText:'插入测试'}).click()
  }
  await page.click('#pg-items [data-id="one"] [data-op="more"]')
  await chooseSong()
  await page.click('#room-song-play')
  assert.deepEqual(await order(),['one','insert-demo','insert-demo','two'])
  await undoInsert()
  await page.click('#pg-outline [data-id="one"] [data-op="more"]')
  await chooseSong()
  await page.selectOption('#song-side','before')
  await page.click('#room-song-play')
  assert.deepEqual(await order(),['insert-demo','insert-demo','one','two'])
  await undoInsert()
  const outputSeq=()=>page.evaluate(async()=> (await import('/js/output-main.js')).currentOutputSeq())
  const beforeSong=await outputSeq()
  await page.click('[data-pg-menu="add"]')
  await page.click('#pg-insert-lyrics')
  assert.equal(await page.inputValue('#song-anchor'),'1')
  await page.locator('#room-song [data-local] button').filter({hasText:'插入测试'}).click()
  await page.evaluate(()=>document.body.classList.add('live-locked'))
  await page.click('#room-song-play')
  assert.deepEqual(await order(),['one','two'])
  await page.evaluate(()=>document.body.classList.remove('live-locked'))
  await page.click('#room-song-play')
  assert.deepEqual(await order(),['one','two','insert-demo','insert-demo'])
  assert.equal(await outputSeq(),beforeSong)
  await openArrangeTest()
  await page.locator('#pg-arranger nav button').last().click()
  assert.equal(await page.locator('#pg-arranger .st-grid button[aria-pressed=true]').count(),2)
  await page.click('#pg-arranger [data-up]')
  await page.click('#pg-arranger [data-confirm]')
  assert.deepEqual(await order(),['one','insert-demo','insert-demo','two'])
  await page.evaluate(async()=> (await import('/js/undo.js')).undoLast())
  assert.deepEqual(await order(),['one','two','insert-demo','insert-demo'])
  await openArrangeTest()
  const cardsForArrange=page.locator('#pg-arranger .st-grid button')
  await cardsForArrange.nth(1).click()
  await cardsForArrange.nth(2).click({modifiers:['Shift']})
  assert.equal(await page.inputValue('#pg-arranger [aria-label="起始序号"]'),'2')
  assert.equal(await page.inputValue('#pg-arranger [aria-label="结束序号"]'),'3')
  await page.click('#pg-arranger [data-before]')
  await page.keyboard.press('Escape')
  await page.locator('#pg-arranger [data-before][aria-pressed=false]').waitFor({timeout:2000})
  assert.equal(await page.getAttribute('#pg-arranger [data-before]','aria-pressed'),'false')
  const firstThumb=await cardsForArrange.first().locator('.pg-thumb').elementHandle()
  await page.click('#pg-arranger [data-before]')
  await cardsForArrange.first().click()
  assert.equal(await page.inputValue('#pg-arranger [aria-label="起始序号"]'),'1')
  assert.ok(await firstThumb!.evaluate(el=>el.isConnected && el.getAttribute('data-index')==='2'))
  await page.click('#pg-arranger [data-after]')
  await page.locator('#pg-arranger nav button').last().click()
  assert.equal(await page.inputValue('#pg-arranger [aria-label="起始序号"]'),'3')
  assert.deepEqual(await order(),['one','two','insert-demo','insert-demo'])
  await page.keyboard.press('Escape')
  await page.locator('#pg-arranger').waitFor({state:'detached',timeout:2000})
  await undoInsert()
  const switchModuleForSong=(detail:string)=>page.evaluate(detail=>document.dispatchEvent(new CustomEvent('sp:switch-module',{detail})),detail)
  await switchModuleForSong('lyrics')
  const openTarget=async()=>{
    await page.locator('#lyrics-songs .file-item[data-id="insert-demo"]').click({button:'right',timeout:3000})
    await page.getByRole('menuitem',{name:'加入节目单',exact:true}).click({timeout:3000})
    await page.locator('#song-target[open]').waitFor({timeout:3000})
  }
  await openTarget()
  assert.equal(await page.locator('#song-target nav button').count(),2)
  await page.locator('#song-target nav button').first().click()
  assert.ok(await page.locator('#song-target').evaluate(el=>{
    const rect=el.getBoundingClientRect()
    return Math.abs(rect.left*2+rect.width-innerWidth)<2 && getComputedStyle(el).backgroundColor!=='rgba(0, 0, 0, 0)'
  }))
  await page.click('#song-target [data-confirm]')
  assert.deepEqual(await order(),['one','insert-demo','insert-demo','two'])
  await undoInsert()
  await openTarget()
  await page.locator('#song-target .st-grid button').nth(1).click()
  await page.click('#song-target [data-side="before"]')
  await page.click('#song-target [data-confirm]')
  assert.deepEqual(await order(),['one','insert-demo','insert-demo','two'])
  await undoInsert()
  await openTarget()
  await page.locator('#song-target select').selectOption({index:0})
  await page.click('#song-target [data-cancel]')
  assert.deepEqual(await order(),['one','two'])
  assert.equal(await outputSeq(),beforeSong)
  await switchModuleForSong('program')
  assert.deepEqual(await page.evaluate(async()=>{
    const {buildProgramOutline,groupRange}=await import('/js/program-groups.js')
    return buildProgramOutline([0,1,4,4,5].map((page,i)=>({id:String(i),type:'pdf' as const,path:'a.pdf',name:'A',page,pages:6}))).map(groupRange)
  }),['第 1–2 页','第 5 页','第 5–6 页'])
  await openArrangeTest()
  async function openArrangeTest(){
    await page.click('#pg-arrange',{timeout:3000})
    await page.locator('#pg-arranger[open]').waitFor({timeout:3000})
  }
  await page.click('#pg-arranger [data-down]')
  assert.deepEqual(await order(),['one','two'])
  await page.click('#pg-arranger [data-undo]')
  assert.ok(await page.isDisabled('#pg-arranger [data-confirm]'))
  await page.click('#pg-arranger [data-down]')
  await page.click('#pg-arranger [data-cancel]')
  assert.deepEqual(await order(),['one','two'])
  await openArrangeTest()
  await page.locator('#pg-arranger nav button').last().click()
  await page.selectOption('#pg-arranger select','0')
  await page.click('#pg-arranger [data-move]')
  await page.click('#pg-arranger [data-confirm]')
  assert.deepEqual(await order(),['two','one'])
  await undoInsert()
  assert.equal(await outputSeq(),beforeSong)
  await openArrangeTest()
  const arranger=page.locator('#pg-arranger')
  await arranger.locator('[data-copy]').click()
  await arranger.locator('[data-skip]').click()
  await arranger.locator('[data-time]').click()
  await page.fill('.plan-popup [name=time]','0:36')
  await page.click('.plan-popup [data-confirm]')
  await arranger.locator('[data-chapter]').click()
  await page.fill('.plan-popup [name=name]','第二幕')
  await page.click('.plan-popup [data-confirm]')
  if(process.env.STAGE_TEST_CAPTURE)await arranger.screenshot({path:'.tmp-test/arrange-more.png'})
  await arranger.locator('[data-confirm]').click()
  assert.deepEqual(await page.evaluate(async()=>{
    const items=(await import('/js/program.js')).getCurrentProgramEvent()!.items
    const it=items.find(it=>it.chapterTitle==='第二幕')!
    return [items.length,it.skipped,it.planSec,new Set(items.map(it=>it.id)).size]
  }),[3,true,36,3])
  await undoInsert()
  const desk=page.locator('.show-desk')
  const action=(name:string)=>desk.locator('[data-action="'+name+'"]').first().click()
  const tab=(name:string)=>desk.locator('nav button').filter({hasText:name}).click()
  await page.click('#show-desk-open')
  await tab('历史版本')
  await desk.locator('form input').fill('彩排版')
  await desk.locator('form button').click()
  await action('close')
  await page.evaluate(async()=>{
    const pg=await import('/js/program.js')
    pg.programInsertItems([{id:'three',name:'结束',type:'blank',path:''}],{focus:false})
  })
  await page.click('#show-desk-open')
  await tab('历史版本')
  assert.match(await desk.innerText(),/彩排版/)
  assert.match(await desk.innerText(),/\+1/)
  await action('restore')
  await desk.getByRole('button',{name:'仍然恢复'}).waitFor()
  assert.match(await desk.locator('.sd-missing').innerText(),/演出.mp3/)
  await action('restore')
  await desk.waitFor({state:'hidden'})
  assert.equal(await page.evaluate(async()=>(await import('/js/program.js')).getCurrentProgramEvent()?.items.length),2)
  await page.click('#show-desk-open')
  await tab('响度均衡')
  await action('measure')
  await desk.locator('[data-action="toggle"]').waitFor()
  await page.evaluate(()=>document.body.classList.add('live-locked'))
  await action('toggle')
  assert.match(await desk.innerText(),/现场锁定中/)
  assert.equal(await page.evaluate(()=>JSON.parse(localStorage.getItem('sp.shows.levels')!)['演出.mp3'].enabled),false)
  await page.evaluate(()=>document.body.classList.remove('live-locked'))
  await action('toggle')
  assert.equal(await page.evaluate(()=>JSON.parse(localStorage.getItem('sp.shows.levels')!)['演出.mp3'].enabled),true)
  assert.equal(await page.evaluate(()=>JSON.parse(localStorage.getItem('sp.shows.levels')!)['演出.mp3'].gain),-6)
  const adjusted=await page.evaluate(async()=>{
    const levels=await import('/js/show-records.js')
    return levels.balancedVolume('演出.mp3',.8)
  })
  assert.ok(Math.abs(adjusted-.401)<.001)
  await tab('走台记录')
  await action('export')
  assert.match(await page.evaluate(()=>localStorage.getItem('test-report')||''),/未切入 1 项.*音乐[\s\S]+开场/)
  await action('reset')
  await action('reset')
  await tab('演前准备')
  assert.doesNotMatch(await desk.innerText(),/上次切入/)
  await action('close')
  await page.setViewportSize({width:1240,height:820})
  await page.click('[data-pg-menu="manage"]')
  await page.click('#show-desk-menu')
  await tab('素材关联')
  await desk.getByRole('button',{name:'音频 1'}).click()
  assert.match(await desk.innerText(),/音频 · 1 处引用/)
  await action('storage')
  await page.fill('#settings-query','投屏')
  await page.locator('#settings-matches button').first().click()
  await page.locator('.settings-hit').first().waitFor({state:'visible'})
  assert.equal(await page.evaluate(()=>localStorage.getItem('stageplayer.pendingCut')),null)
  await page.evaluate(()=>{
    document.dispatchEvent(new CustomEvent('sp:program-activated',{detail:{id:'one',type:'blank'}}))
  })
  await page.reload()
  await ready()
  await page.evaluate(()=>{document.dispatchEvent(new CustomEvent('sp:switch-module',{detail:'program'}))})
  await page.locator('#show-recovery button').first().click()
  assert.deepEqual(await page.evaluate(async()=>{
    const standby=await import('/js/program-standby.js')
    const pg=await import('/js/program.js')
    return [standby.sharedStandby().id,pg.programActiveItem()?.id??null,localStorage.getItem('stageplayer.pendingCut')]
  }),['one',null,null])
  const pages=await page.evaluate(async()=>{
    const ppt=await import('/js/ppt.js')
    const mode=document.querySelector<HTMLSelectElement>('#resolution-live')!
    const previous=mode.value
    mode.value='uhd'
    const sizes: unknown[]=[]
    const invoke=window.__TAURI__.core.invoke
    let finish!:()=>void
    let started!:()=>void
    const start=new Promise<void>(resolve=>{started=resolve})
    window.__TAURI__.core.invoke=async(cmd,args)=>{
      if(cmd!=='parse_pptx') return invoke(cmd,args)
      sizes.push('outputSize' in args ? args.outputSize : null)
      const full='phase' in args && args.phase==='rasters'
      if(full)await new Promise<void>(resolve=>{finish=resolve;started()})
      return {slides:[0,1].map(index=>({index,raster:full?'slide-'+index+'.png':undefined}))}
    }
    try{
      const first=ppt.prepareShowSlide('test.pptx',0)
      const second=ppt.prepareShowSlide('test.pptx',1)
      await start
      const done:boolean[]=[]
      first.then(()=>done.push(true))
      second.then(()=>done.push(false))
      const send=(path:string)=>window.hooks['ppt:page-ready'].forEach(fn=>fn({payload:[path,0,'slide-0.png']}))
      send('other.pptx')
      await new Promise(resolve=>setTimeout(resolve,15))
      const unrelated=done.length
      send('test.pptx')
      await new Promise(resolve=>setTimeout(resolve,15))
      const partial=done.slice()
      finish()
      return {unrelated,partial,complete:await Promise.all([first,second]),sizes}
    }finally{window.__TAURI__.core.invoke=invoke;mode.value=previous}
  })
  assert.deepEqual(pages,{unrelated:0,partial:[true],complete:[true,true],sizes:[[3840,2160],[3840,2160]]})
  const jumped=await page.evaluate(async()=>{
    const ppt=await import('/js/ppt.js')
    const invoke=window.__TAURI__.core.invoke
    let finish!:()=>void
    let started!:()=>void
    const start=new Promise<void>(resolve=>{started=resolve})
    window.__TAURI__.core.invoke=async(cmd,args)=>{
      if(cmd!=='parse_pptx') return invoke(cmd,args)
      const full='phase' in args && args.phase==='rasters'
      if(full) await new Promise<void>(resolve=>{finish=resolve;started()})
      const raster='data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='
      return {slide_width:16,slide_height:9,slides:[0,1].map(index=>({index,raster:full?raster:undefined}))}
    }
    const raster='data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='
    const send=(index:number)=>window.hooks['ppt:page-ready'].forEach(fn=>fn({payload:['wait-goto.pptx',index,raster]}))
    try{
      const opening=ppt.playPage('wait-goto.pptx',0)
      await start
      send(0)
      await opening
      const opened=ppt.getPptRemoteState().page
      const accepted=ppt.pptJumpPage(1)
      await new Promise(resolve=>setTimeout(resolve,20))
      const before=ppt.getPptRemoteState().page
      document.querySelector<HTMLElement>('#ppt-grid .thumb-cell[data-i="1"] .thumb-edit-btn')?.click()
      await new Promise(resolve=>setTimeout(resolve,40))
      const editedWhileWaiting=!!document.querySelector('.page-edit-mask')
      send(1)
      await new Promise(resolve=>setTimeout(resolve,30))
      const after=ppt.getPptRemoteState().page
      document.querySelector<HTMLElement>('#ppt-grid .thumb-cell[data-i="1"] .thumb-edit-btn')?.click()
      await new Promise(resolve=>setTimeout(resolve,40))
      const editedAfterReady=!!document.querySelector('.page-edit-mask')
      document.querySelector<HTMLElement>('.page-edit-mask [data-role="cancel"]')?.click()
      finish()
      return {accepted,opened,before,editedWhileWaiting,after,editedAfterReady}
    }finally{window.__TAURI__.core.invoke=invoke}
  })
  assert.deepEqual(jumped,{accepted:true,opened:0,before:0,editedWhileWaiting:false,after:1,editedAfterReady:true})
  await (await import('./check-document-review.mts')).checkDocumentReview(page)
  const chaptersPdf=await browser.newPage()
  await chaptersPdf.setContent('<style>@page{size:960px 540px;margin:0}body{margin:0}h1{break-before:page;margin:0;line-height:540px;text-align:center;color:white;background:linear-gradient(115deg,#223454,#35676b);font-size:82px}h1:nth-child(2){background:linear-gradient(120deg,#40263c,#805675)}</style><h1>开场欢迎</h1><h1>音乐</h1><h1>信息分享</h1>')
  const chaptersBody=await chaptersPdf.pdf({preferCSSPageSize:true,outline:true,tagged:true,printBackground:true})
  await chaptersPdf.close()
  await page.route('**/chapters.pdf',route=>route.fulfill({body:chaptersBody,contentType:'application/pdf'}))
  assert.deepEqual(await page.evaluate(async()=>[...(await (await import('/js/pdf.js')).pdfTitleCandidates('http://stage.test/chapters.pdf')).values()]),['开场欢迎','音乐','信息分享'])
  await page.evaluate(async()=>{
    const pg=await import('/js/program.js')
    pg.appendImportedProgramEvent({id:'chapter-show',name:'目录测试',items:Array.from({length:3},(_,page)=>({
      id:'ch'+page,type:'pdf',path:'http://stage.test/chapters.pdf',name:'目录测试',page,pages:3
    }))})
    document.dispatchEvent(new CustomEvent('sp:switch-module',{detail:'program'}))
  })
  await page.click('#pg-items [data-id="ch1"] [data-op="more"]',{timeout:3500})
  await page.click('#pg-card-actions [data-op="chapter"]',{timeout:3500})
  const chapterFields=page.locator('#pg-chapters .chapter-list input')
  const chapterSearch=page.locator('#pg-chapters input[type=search]')
  const shownChapters=page.locator('#pg-chapters .chapter-list input:visible')
  assert.equal(await chapterFields.count(),3)
  await page.keyboard.press('Control+f')
  assert.ok(await chapterSearch.evaluate(el=>el===document.activeElement))
  await chapterSearch.fill('第２页')
  assert.equal(await shownChapters.count(),1)
  await chapterSearch.press('Enter')
  assert.ok(await chapterFields.nth(1).evaluate(el=>el===document.activeElement))
  await chapterFields.nth(1).fill('敬拜')
  await page.keyboard.press('Escape')
  assert.equal(await shownChapters.count(),3)
  await page.click('#pg-chapters [data-filter=marked]')
  assert.equal(await shownChapters.count(),1)
  await page.click('#pg-chapters [data-filter=all]')
  await page.click('#pg-chapters [data-import]')
  await page.locator('#pg-chapters [data-import]:enabled').waitFor()
  assert.deepEqual(await chapterFields.evaluateAll(nodes=>nodes.map(el=>(el as HTMLInputElement).value)),['开场欢迎','敬拜','信息分享'])
  await chapterSearch.fill('分享')
  assert.equal(await shownChapters.inputValue(),'信息分享')
  await shownChapters.fill('')
  await page.click('#pg-chapters [data-import]')
  await page.locator('#pg-chapters [data-import]:enabled').waitFor()
  assert.equal(await chapterFields.last().inputValue(),'')
  await chapterSearch.fill('#3')
  await shownChapters.fill('信息分享')
  await page.click('#pg-chapters [data-filter=all]')
  await page.click('#pg-chapters [data-filter=changed]')
  assert.equal(await shownChapters.count(),3)
  if(process.env.STAGE_TEST_CAPTURE) await page.locator('#pg-chapters').screenshot({path:'.tmp-test/chapter-edit.png'})
  await page.click('#pg-chapters [data-save]')
  assert.equal(await page.locator('#pg-outline .pg-outline-row').count(),3)
  const beforeLocate=await outputSeq()
  await page.locator('#pg-outline [data-id="ch1"] .pg-outline-jump').dblclick()
  assert.equal(await outputSeq(),beforeLocate)
  await page.selectOption('#room-mode','live')
  await page.selectOption('#room-chapters','ch1',{timeout:3500})
  await page.locator('#room-board [data-id="ch1"].pg-taken').waitFor({timeout:2000})
  await page.click('#room-parts [data-chapter="ch2"]',{timeout:2000})
  await page.locator('#room-board [data-id="ch2"].pg-taken').waitFor({timeout:2000})
  assert.equal(await page.locator('#room-board .pg-taken').count(),1)
  if(process.env.STAGE_TEST_CAPTURE) {
    await page.locator('#room-board [data-id="ch2"] img').waitFor({timeout:3000})
    await page.locator('#panel-program').screenshot({path:'.tmp-test/chapter-live.png'})
  }
  assert.equal(await outputSeq(),beforeLocate)
  await page.evaluate(async()=>{
    const {previewProgram}=await import('/js/program-standby.js')
    const {revealProgramItem}=await import('/js/program.js')
    previewProgram('ch0')
    revealProgramItem('ch0')
  })
  await page.locator('#room-review').waitFor({timeout:2000})
  await page.click('#room-parts [data-chapter="ch2"]')
  assert.ok(await page.isVisible('#room-review'))
  await page.click('#room-board [data-id="ch2"]')
  await page.locator('#room-board [data-id="ch2"].queued').waitFor({timeout:2000})
  assert.equal(await outputSeq(),beforeLocate)
  await page.click('#room-skip')
  await page.locator('#room-resume:visible').waitFor({timeout:2000})
  assert.equal(await page.evaluate(async()=>{
    const items=(await import('/js/program.js')).getCurrentProgramEvent()!.items
    return (await import('/js/program-activate.js')).programStepIndex(items,-1,1)
  }),1)
  await page.click('#room-resume')
  await page.fill('#room-work input','2')
  await page.press('#room-work input','Enter')
  await page.locator('#room-take-page:enabled').waitFor({timeout:2000})
  assert.equal(await outputSeq(),beforeLocate)
  await page.selectOption('#room-mode','manage')
  await openArrangeTest()
  const sections=arranger.locator('.arr-section [data-id]')
  await sections.nth(2).dragTo(sections.first(),{targetPosition:{x:10,y:4}})
  assert.match(await sections.first().innerText(),/信息分享/)
  await arranger.locator('[data-cancel]').click()
  await page.evaluate(async()=> (await import('/js/undo.js')).undoLast())
  assert.equal(await page.locator('#pg-outline .pg-outline-row').count(),1)
  console.log('PDF bookmarks, custom chapters, live navigation and undo PASS')
  await page.evaluate(async()=>{
    const pg=await import('/js/program.js')
    pg.appendImportedProgramEvent({id:'backup-demo',name:'备份测试',items:[
      {type:'pdf',id:'b0',path:'http://stage.test/chapters.pdf',page:0,pages:3,name:'聚会',chapterTitle:'开场',note:'开灯'},
      {type:'audio',id:'b1',path:'演出.mp3',name:'音乐'},
      {type:'pdf',id:'b2',path:'http://stage.test/chapters.pdf',page:1,pages:3,name:'聚会'},
      {type:'pdf',id:'b3',path:'http://stage.test/chapters.pdf',page:2,pages:3,name:'聚会'}
    ]})
  })
  await page.route('**/chapters-new.pdf',route=>route.fulfill({body:chaptersBody,contentType:'application/pdf'}))
  const startReplacement=()=>page.evaluate(()=>{
    const request:import('#core/program-document-review.js').ReviewRequest={
      oldPath:'http://stage.test/chapters.pdf',newPath:'http://stage.test/chapters-new.pdf',newType:'pdf',newPages:3,
      labels:async()=>['开场欢迎','音乐','信息分享'],progress:{ask:fn=>fn(),file(){},stage(){}}
    }
    document.dispatchEvent(new CustomEvent('sp:review-media-doc',{detail:request}))
    Object.assign(window,{review:request.review!.then(plan=>{
      if(!plan)return false
      const detail={...request,plan,updatedEvents:0}
      document.dispatchEvent(new CustomEvent('sp:replace-media-doc',{detail}))
      return detail.updatedEvents
    })})
  })
  const replaced=()=>page.evaluate(()=>(window as BrowserFixture & {review:Promise<number|false>}).review)
  const backups=()=>page.evaluate(async()=>(await import('/js/show-records.js')).versions()
    .filter(v=>v.replacement && v.pinned).map(v=>v.show.id).sort())
  await startReplacement()
  await page.click('.doc-review footer button:first-child',{timeout:4000})
  assert.equal(await replaced(),false)
  assert.deepEqual(await backups(),[])
  await startReplacement()
  await page.click('.doc-review footer button:last-child',{timeout:4000})
  assert.equal(await replaced(),2)
  assert.deepEqual(await backups(),['backup-demo','chapter-show'])
  const currentPage=()=>page.evaluate(async()=>(await import('/js/program.js')).getCurrentProgramEvent()!.items[0])
  assert.match((await currentPage()).path,/chapters-new.pdf$/)
  await page.setViewportSize({width:1680,height:960})
  await page.click('#show-desk-open',{timeout:4000})
  await tab('历史版本')
  assert.match(await desk.innerText(),/替换前 · 聚会/)
  await action('restore')
  await desk.getByRole('button',{name:/^(仍然恢复|确认恢复)$/}).waitFor({timeout:4000})
  await action('restore')
  await desk.waitFor({state:'hidden',timeout:4000})
  assert.match((await currentPage()).path,/chapters.pdf$/)
  assert.equal((await currentPage()).note,'开灯')
  assert.equal((await currentPage()).chapterTitle,'开场')
  assert.deepEqual(await order(),['b0','b1','b2','b3'])
  assert.ok(await page.evaluate(async()=>{
    const records=await import('/js/show-records.js')
    const prior=JSON.stringify(records.versions())
    const show=(await import('/js/program.js')).getCurrentProgramEvent()!
    const large=records.cleanCopy(show)
    large.items[0].note='x'.repeat(910000)
    return !records.backupBeforeReplacement([show,{...large,id:'large'}],'超限测试') && prior===JSON.stringify(records.versions())
  }))
  console.log('Replacement cancellation, atomic snapshots, history restore and quota protection PASS')
  await page.click('[data-pg-menu=manage]')
  await page.click('#pg-templates')
  await page.fill('.plan-templates input','每周排练')
  await page.click('.plan-templates [data-confirm]')
  await page.click('.plan-templates [data-create="0"]')
  assert.equal(await page.evaluate(async()=>(await import('/js/program.js')).getCurrentProgramEvent()?.name),'每周排练 · 新场次')
  await page.evaluate(()=>{
    const api=window.__TAURI__.core
    const original=api.invoke
    let failOnce=true,versionsCase=true
    api.invoke=async(cmd,args)=>{
      if(cmd==='pick_program_folder'&&versionsCase){
        versionsCase=false
        return {root:'D:/圣诞',skipped:0,versions:['994-100','969-200','300-120','400-120'],
          files:['2026圣诞节流程(2).pptx','2026圣诞节流程(2)最新.pptx','2026圣诞节流程(1).pptx','第二堂/2026圣诞节流程(2).pptx'].map(f=>'D:/圣诞/'+f)}
      }
      if(cmd==='service_file_digest' && 'path' in args)return String(args.path).endsWith('chapters.pdf')?'D:/周末/活动.pdf':String(args.path)
      if(cmd==='parse_pptx' && 'lyricsOnly' in args && args.lyricsOnly){
        return {slides:[['文件夹测试','所属歌手：测试'],['完整的测试第一句','完整的测试第二句','完整的测试第三句']].map(lines=>({
          text_boxes:[{x:0,y:0,lines:lines.map(text=>({text}))}]
        }))}
      }
      if(cmd==='refresh_program_folder')return {root:'D:/周末',skipped:0,versions:['v1','v1','v1','v1'],files:['2 敬拜/合唱.mp3','活动/预告.mp4','活动.pdf','文稿.ppt'].map(f=>'D:/周末/'+f)}
      if(cmd==='pick_program_folder')return {root:'D:/周末',skipped:0,versions:['v1','v1','v1','v1'],files:['10 证道/信息.png','2 敬拜/合唱.mp3','说明.txt','11 尾声.mp4'].map(f=>'D:/周末/'+f)}
      if(cmd==='import_media' && 'path' in args){
        if(failOnce){failOnce=false;throw Error('模拟复制失败')}
        if(String(args.path).endsWith('活动.pdf'))return 'http://stage.test/chapters.pdf'
        return args.path
      }
      return original(cmd,args)
    }
    Object.assign(window,{restoreFolder:()=>api.invoke=original})
  })
  const folder=page.locator('.folder-create')
  await page.click('#pg-folder-new')
  const versions=folder.locator('.folder-list')
  const oldVersion=versions.locator('label').filter({hasText:/^PPT2026圣诞节流程[(]2[)].pptx/i})
  for(const kind of ['sunday','']){
    await folder.locator('[aria-label=场次类型]').selectOption(kind)
    await versions.getByText(/同名版本 · 推荐/).first().waitFor()
    assert.equal(await versions.locator('input:checked').count(),3)
    assert.equal(await oldVersion.locator('input').isChecked(),false)
  }
  await oldVersion.locator('input').check()
  assert.equal(await versions.locator('input:checked').count(),4)
  await folder.locator('[data-recommend]').click()
  await folder.locator('[data-preview]').click()
  assert.equal(await folder.locator('.folder-preview').count(),3)
  assert.match(await versions.innerText(),/流程[(]2[)]最新.pptx/)
  await folder.locator('[data-close]').click()
  console.log('Folder version selection and manual override PASS')
  await page.click('#pg-learn')
  await page.click('#pg-folder-new',{timeout:3000})
  await folder.locator('[data-confirm].pg-guide-focus').waitFor()
  await folder.locator('[aria-label=场次类型]').selectOption('')
  await folder.locator('.folder-list label').first().waitFor()
  assert.equal(await folder.locator('.folder-list label').count(),3)
  assert.match(await folder.locator('.folder-list label').first().innerText(),/合唱/)
  await folder.locator('[data-query]').fill('敬拜 合唱')
  assert.equal(await folder.locator('.folder-list label').count(),1)
  await folder.locator('[data-none]').click()
  await folder.locator('[data-clear]').click()
  assert.equal(await folder.locator('.folder-list input:checked').count(),2)
  await folder.locator('[data-media]').selectOption('video')
  assert.equal(await folder.locator('.folder-list label').count(),1)
  await folder.locator('[data-preview]').click()
  assert.equal(await folder.locator('.folder-preview').count(),2)
  await folder.locator('[data-preview]').click()
  await folder.locator('[data-clear]').click()
  await folder.locator('[data-all]').click()
  const readFolder=()=>page.evaluate(async()=>(await import('/js/program.js')).getCurrentProgramEvent()!)
  const initialShow=(await readFolder()).id
  await folder.locator('[data-confirm]').click()
  await folder.getByText(/模拟复制失败/).waitFor()
  await folder.locator('[data-confirm].pg-guide-focus').waitFor()
  assert.equal((await readFolder()).id,initialShow)
  await folder.locator('[data-close]').click()
  await page.waitForSelector('#pg-folder-new.pg-guide-focus')
  assert.equal((await readFolder()).id,initialShow)
  await page.click('#pg-folder-new')
  await folder.locator('[aria-label=场次类型]').selectOption('')
  await folder.locator('[data-confirm]').click()
  await page.waitForSelector('#program-events .pg-guide-focus')
  await guide.locator('[data-exit]').click()
  await folder.waitFor({state:'hidden',timeout:3500})
  assert.deepEqual((await readFolder()).items.map(it=>it.chapterTitle||''),['2 敬拜','10 证道',''])
  await page.click('#pg-folder-new')
  assert.equal(await folder.locator('[aria-label=场次类型]').inputValue(),'sunday')
  await folder.locator('.folder-list select').last().waitFor()
  assert.equal(await folder.locator('.folder-list select').last().inputValue(),'notice')
  await folder.locator('.folder-list select').last().selectOption('')
  await folder.locator('[data-query]').fill('证道')
  await folder.locator('[data-pending]').click()
  assert.ok(await folder.locator('.folder-list select').last().evaluate(el=>el===document.activeElement))
  await folder.locator('.folder-list select').last().selectOption('notice')
  await folder.locator('[data-confirm]').click()
  await folder.waitFor({state:'hidden',timeout:3500})
  assert.deepEqual((await readFolder()).items.map(it=>it.servicePart),['worship','sermon','notice'])
  const serviceId=(await readFolder()).id
  await page.click('#pg-folder-sync')
  await folder.locator('.folder-list select').first().waitFor()
  assert.deepEqual(await folder.locator('.folder-list select').evaluateAll(nodes=>nodes.map(el=>(el as HTMLSelectElement).value)),['worship','notice','notice'])
  await folder.locator('[data-proof]').click()
  await page.locator('#svc-proof .proof-left button').last().click()
  assert.match(await page.locator('#svc-proof .proof-text pre').first().innerText(),/完整的测试第三句/)
  await page.locator('#svc-proof header button').click()
  await folder.locator('[data-original]').click()
  assert.equal(await folder.locator('[data-original]').getAttribute('aria-pressed'),'true')
  await folder.locator('[data-original]').click()
  await page.evaluate(()=>{
    const api=window.__TAURI__.core,original=api.invoke
    let modified=true
    api.invoke=async(cmd,args)=>{
      if(modified&&cmd==='service_file_digest'&&'path' in args&&String(args.path).endsWith('文稿.ppt')){
        modified=false
        return 'updated-during-review'
      }
      return original(cmd,args)
    }
  })
  await folder.locator('[data-confirm]').click()
  await folder.getByText(/核对后文件已变动/).waitFor()
  assert.equal((await readFolder()).items.length,3)
  await folder.locator('[data-confirm]').click()
  await folder.waitFor({state:'hidden'})
  assert.equal((await readFolder()).id,serviceId)
  const synced=(await readFolder()).items
  assert.deepEqual(synced.map(it=>it.servicePart),['worship','worship','worship','sermon','notice','notice','notice','notice','notice'])
  assert.deepEqual(synced.slice(1,3).map(it=>it.type),['lyrics','lyrics'])
  assert.deepEqual(synced.filter(it=>it.type==='pdf').map(it=>it.page),[0,1,2])
  await page.click('#pg-folder-sync')
  await folder.getByText(/未发现新增素材/).waitFor()
  await folder.locator('[data-close]').click()
  await page.evaluate(()=>{
    const api=window.__TAURI__.core
    const original=api.invoke
    api.invoke=async(cmd,args)=>{
      if(cmd==='import_media'&&'path' in args&&String(args.path).endsWith('活动.pdf'))return 'http://stage.test/chapters-new.pdf'
      if(cmd==='service_file_digest')return 'changed-content'
      if(cmd==='refresh_program_folder')return {root:'D:/周末',skipped:0,versions:['v2'],files:['D:/周末/活动.pdf']}
      if(cmd==='pick_program_folder')return {root:'D:/合用',skipped:0,files:['20261227周日二堂敬拜（现场）.ppt','20261227周日二堂敬拜（字幕）.ppt'].map(f=>'D:/合用/'+f)}
      return original(cmd,args)
    }
  })
  await page.click('#pg-folder-sync')
  await folder.getByText(/同名更新/).last().waitFor()
  assert.equal(await folder.locator('.folder-list input').isChecked(),false)
  const previousDoc=synced.filter(i=>i.type==='pdf')
  await folder.locator('[data-replace]').click()
  await page.click('.doc-review footer button:first-child')
  assert.deepEqual((await readFolder()).items.filter(i=>i.type==='pdf'),previousDoc)
  await folder.locator('[data-replace]').click()
  await page.click('.doc-review footer button:last-child')
  await folder.waitFor({state:'hidden'})
  const revised=(await readFolder()).items
  assert.deepEqual(revised.map(i=>i.id),synced.map(i=>i.id))
  assert.ok(revised.filter(i=>i.type==='pdf').every(i=>i.path.endsWith('chapters-new.pdf')))
  assert.ok((await backups()).includes(serviceId!))
  await page.click('#pg-folder-sync')
  await folder.getByText(/未发现新增素材/).waitFor()
  await folder.locator('[data-close]').click()
  await page.evaluate(async()=> (await import('/js/undo.js')).undoLast())
  assert.deepEqual((await readFolder()).items.filter(i=>i.type==='pdf'),previousDoc)
  await page.click('#pg-folder-sync')
  await folder.locator('[data-replace]').waitFor()
  await folder.locator('[data-unlink]').click()
  await page.click('#pg-folder-new')
  await folder.locator('.folder-list label').first().waitFor()
  assert.equal(await folder.locator('input[type=date]').inputValue(),'2026-12-27')
  assert.equal(await folder.locator('[data-session]').inputValue(),'第二堂')
  assert.equal(await folder.locator('.folder-list label').filter({hasText:'字幕'}).locator('input').isChecked(),false)
  assert.equal(await folder.locator('.folder-list label').filter({hasText:'现场'}).locator('input').isChecked(),true)
  await folder.locator('[data-close]').click()
  // 同一目录多堂、多日，重复副本按内容核对。PDF 用真实文字层。
  const introPdf=await browser.newPage()
  await introPdf.setContent('<h1>讲道大纲</h1><p>测试信息</p>')
  const introBytes=await introPdf.pdf()
  await introPdf.close()
  await page.route('**/folder-intro.pdf',route=>route.fulfill({body:introBytes,contentType:'application/pdf'}))
  await page.evaluate(()=>{
    const api=window.__TAURI__.core
    const original=api.invoke
    const files=['20261227周日第一堂敬拜.ppt','20261227周日第二堂敬拜.ppt','20261227周日第二堂敬拜(2).ppt',
      '20261220周日第二堂敬拜.ppt','一、二堂共用/通知.png','无标题.pdf','备份/过期.ppt']
    api.invoke=async(cmd,args)=>{
      if(cmd==='pick_program_folder'||cmd==='refresh_program_folder')return {root:'D:/混合',skipped:0,versions:files.map(()=> 'test1'),files:files.map(f=>'D:/混合/'+f)}
      if(cmd==='service_file_digest'&&'path' in args)return String(args.path).includes('敬拜')?'worship-document':'a-pdf'
      if(cmd==='media_url'&&'path' in args&&String(args.path).endsWith('无标题.pdf'))return 'http://stage.test/folder-intro.pdf'
      if(cmd==='import_media'&&'path' in args&&String(args.path).endsWith('无标题.pdf'))return 'http://stage.test/folder-intro.pdf'
      return original(cmd,args)
    }
  })
  await page.click('#pg-folder-new')
  await folder.getByText('PDF 正文',{exact:true}).waitFor()
  const pickMeeting=(v:string)=>folder.getByRole('button',{name:v,exact:true}).click()
  const selectedFiles=()=>folder.locator('.folder-list label:has(input:checked)').allTextContents()
  assert.ok(await folder.locator('[data-confirm]').isDisabled())
  await pickMeeting('2026-12-27')
  await pickMeeting('第二堂')
  await folder.getByText(/内容相同/).last().waitFor()
  assert.deepEqual((await selectedFiles()).map(t=>t.slice(0,3)),['PPT','PDF','图片一'])
  assert.match((await selectedFiles())[0],/20261227周日第二堂敬拜\.ppt/)
  assert.equal(await folder.locator('[data-row]').filter({hasText:'无标题'}).locator('select').inputValue(),'sermon')
  await folder.locator('[data-row]').filter({hasText:'无标题'}).locator('select').selectOption('offering')
  await pickMeeting('第一堂')
  await folder.locator('[data-confirm]:enabled').waitFor()
  assert.match((await selectedFiles())[0],/第一堂/)
  assert.equal(await folder.locator('[data-row]').filter({hasText:'无标题'}).locator('select').inputValue(),'offering')
  await folder.locator('[data-review]').check()
  assert.equal(await folder.locator('.folder-list label').count(),4)
  await folder.locator('[data-review]').uncheck()
  await folder.locator('[data-confirm]').click()
  await folder.waitFor({state:'hidden'})
  assert.equal((await readFolder()).service?.session,'第一堂')
  assert.match((await readFolder()).name,/2026-12-27 · 第一堂/)
  assert.deepEqual((await readFolder()).items.map(i=>i.servicePart),['worship','worship','offering','notice'])
  await page.click('#pg-folder-sync')
  await folder.locator('.folder-list label').first().waitFor()
  assert.equal((await selectedFiles()).length,0)
  await folder.locator('[data-close]').click()
  await page.evaluate(()=>{
    const api=window.__TAURI__.core
    const original=api.invoke
    api.invoke=async(cmd,args)=>{
      if(cmd==='refresh_program_folder')return {root:'D:/混合',skipped:0,versions:['test2','test2'],files:['D:/混合/无标题.pdf','D:/混合/改过名字.ppt']}
      if(cmd==='service_file_digest'&&'path' in args)return String(args.path).endsWith('.ppt')?'worship-document':'a-pdf'
      return original(cmd,args)
    }
  })
  await page.click('#pg-folder-sync')
  await folder.getByText(/内容已导入/).last().waitFor()
  assert.equal(await folder.locator('[data-row]').filter({hasText:'内容未变'}).locator('select').inputValue(),'offering')
  assert.equal((await selectedFiles()).length,0)
  await folder.locator('[data-close]').click()
  await page.evaluate(()=>{
    const api=window.__TAURI__.core,original=api.invoke
    api.invoke=async(cmd,args)=>{
      if(cmd==='pick_program_folder')return {root:'D:/年会',skipped:0,files:['谢幕.mp4','相约.mp3','相约.mp4','暖场音乐.mp3','开场视频.mp4'].map(f=>'D:/年会/'+f)}
      return original(cmd,args)
    }
  })
  await page.click('[data-pg-menu=manage]')
  await page.click('#pg-order-new')
  await folder.locator('textarea').fill('1. 开场视频\n2. 合唱《相约》\n3. 颁奖\n4. 视频《相约》\n5. 谢幕\n6. 谢幕')
  await folder.locator('[data-pick]').click()
  await folder.getByText('多个候选',{exact:true}).waitFor()
  assert.ok(await folder.locator('[data-confirm]').isDisabled())
  await folder.getByLabel('第2项素材',{exact:true}).selectOption({label:'相约.mp3'})
  await folder.getByLabel('第3项素材',{exact:true}).selectOption('-2')
  await folder.getByText('重复使用',{exact:true}).waitFor()
  await folder.locator('[data-confirm]').click()
  await folder.waitFor({state:'hidden'})
  const arranged=(await readFolder()).items
  assert.deepEqual(arranged.map(i=>i.chapterTitle),['开场视频','合唱《相约》','视频《相约》','谢幕','谢幕'])
  assert.deepEqual(arranged.map(i=>i.type),['video','audio','video','video','video'])
  assert.equal(new Set(arranged.map(i=>i.id)).size,5)
  console.log('Pasted show order, ambiguous matches, skipped cues and encore PASS')
  await page.evaluate(()=>{
    const api=window.__TAURI__.core,original=api.invoke
    api.invoke=async(cmd,args)=>{
      if(cmd==='pick_program_folder'||cmd==='refresh_program_folder'){
        const n=cmd==='pick_program_folder'?83:84
        return {root:'D:/汇演',skipped:0,versions:Array(n).fill('1'),files:Array.from({length:n},(_,i)=>'D:/汇演/'+(i+1)+' 合唱.mp3')}
      }
      return original(cmd,args)
    }
  })
  await page.click('#pg-folder-new')
  await page.setViewportSize({width:1024,height:720})
  await folder.locator('[data-next]').click()
  assert.ok(await folder.evaluate(el=>el.scrollWidth<=el.clientWidth+1&&el.scrollHeight<=el.clientHeight+1))
  await folder.locator('[data-preview]').click()
  await folder.locator('[data-preview]').click()
  assert.equal(await folder.locator('.folder-list label').count(),3)
  await folder.locator('[data-none]').click()
  await folder.locator('[data-refresh]').click()
  await folder.locator('[data-preview]').click()
  assert.match(await folder.locator('[role=status]').innerText(),/81 \/ 84/)
  await folder.locator('[data-next]').click()
  assert.match(await folder.locator('.folder-preview').first().innerText(),/84 合唱/)
  await folder.locator('[data-move="-1"]').click()
  assert.match(await folder.locator('.folder-preview').last().innerText(),/84 合唱/)
  await folder.locator('[data-confirm]').click()
  await folder.waitFor({state:'hidden'})
  const large=(await readFolder()).items
  assert.equal(large.length,81)
  assert.match(large[79].path,/84 合唱/)
  assert.match(large[80].path,/80 合唱/)
  console.log('Directory filters, paging, rescan, preview and positioning PASS')
  await page.evaluate(()=>(window as typeof window & {restoreFolder:()=>void}).restoreFolder())
  console.log('Folder event and service creation PASS')
  console.log('Batch edit, chapter drag, title detection, standby, skip and template PASS')
  console.log('Recovery without autoplay and per-page PPT readiness PASS')
  console.log('Show desk snapshots, restore, gain and report PASS')
  assert.deepEqual(errors,[])
  console.log('Stage buses, reconnect, stale events, cache retry, rapid audio keys and controls PASS')
} finally {await browser.close()}
