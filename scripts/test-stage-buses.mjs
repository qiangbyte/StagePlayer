import assert from 'node:assert/strict'
import {chromium} from 'playwright-core'
import {resolve, sep} from 'node:path'

const root = resolve('src')
const browser = await chromium.launch({channel: process.env.SP_BROWSER || (process.platform === 'win32' ? 'msedge' : 'chrome')})
try {
  const page = await browser.newPage()
  page.setDefaultTimeout(6000)
  const errors = []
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
    window.hooks = {};window.sent=[];window.__TAURI__ = {
      core: {invoke: async cmd => ['get_monitors','list_monitors','list_audio_devices'].includes(cmd) ? [] : null,
        convertFileSrc: path => path},
      event: {
          listen: async (name,fn) => { (window.hooks[name]??=[]).push(fn);return ()=>{} },
          emit: async (name,payload) => {window.sent.push([name,payload])},
        },
      window: {getCurrentWindow: () => ({onDragDropEvent: async () => {}, onCloseRequested: async () => {}})},
    }
    localStorage.setItem('sp.ui.features.sundayPrompted', 'true')
    window.changes = []
    document.addEventListener('sp:module-change', e => window.changes.push(e.detail))
  })
  const ready = () => page.waitForFunction(() => window.__spMainReady)
  await page.goto('http://stage.test/')
  await ready()

  const result = await page.evaluate(async()=>{
    const out=await import('/js/output-main.js')
    const push=title=>out.pushToOutput({kind:'blank',title},out.claimOutputSeq())
    const show=async()=>{
      const win=document.createElement('iframe')
      win.src='/output.html'
      const loaded=new Promise(resolve=>win.onload=resolve)
      document.body.appendChild(win)
      await loaded
      const w=win.contentWindow
      if (!w.hooks['output:set']) throw Error('missing event handler')
      return {win,read:()=>w.document.querySelector('#output-stage').textContent.trim(),
        deliver:()=>{for(const [name,payload] of window.sent.splice(0)) for (const fn of w.hooks[name]||[]) fn({payload})}}
    }
    const one=await show()
    push('A-public');one.deliver()
    const first=one.read()
    out.setOutputFrozen(true);one.deliver()
    push('B-preview');one.deliver()
    const frozen=one.read()
    one.win.remove()
    const two=await show()
    window.sent=[]
    for(const fn of window.hooks['output:ready']) fn({payload:{}})
    const stale=window.sent.find(([name])=>name==='output:set')[1]
    two.deliver()
    const reopened=two.read()
    out.setOutputFrozen(false);two.deliver()
    const resumed=two.read()
    const click=selector=>document.querySelector(selector).click()
    click('#stage-manual')
    push('C');out.resyncOutput();two.deliver()
    const preview=two.read()
    click('[data-take=none]');two.deliver()
    const cut=two.read()
    push('D')
    out.setOutputFrozen(true)
    click('[data-take=smooth]')
    out.setOutputFrozen(false);two.deliver()
    const held=two.read()
    click('[data-take=smooth]');two.deliver()
    for(const fn of two.win.contentWindow.hooks['output:set']) fn({payload:stale})
    const taken=two.read()
    const transition=two.win.contentDocument.querySelector('#output-stage').dataset.outTrans
    push('E');click('#stage-discard');two.deliver()
    const discarded=out.getCurrentOutput().title
    click('#stage-manual')
    out.setOutputBlack(true);out.resyncOutput();two.deliver()
    const black=two.win.contentDocument.querySelector('#output-black-curtain').classList.contains('show')
    two.win.remove()
    return {first,frozen,reopened,resumed,preview,cut,held,taken,transition,discarded,black}
  })
  assert.deepEqual(result,{first:'A-public',frozen:'A-public',reopened:'A-public',resumed:'B-preview',
    preview:'B-preview',cut:'C',held:'C',taken:'D',transition:'smooth',discarded:'D',black:true})
  const cache = await page.evaluate(async()=>{
    const pg=await import('/js/program.js')
    const {flushStore}=await import('/js/store-sync.js')
    const {normalizeEvents}=await import('/js/program-store.js')
    const make=(id,body)=>({id,name:id,title:id,type:'blank',body})
    pg.programInsertItems([make('long', 'X'.repeat(80))],{focus:false})
    await flushStore()
    const ev=pg.getCurrentProgramEvent()
    ev.items.find(x=>x.id==='long').body=''
    pg.programInsertItems([make('short','hello')],{focus:false})
    const stored=()=>JSON.parse(localStorage.getItem('sp.program.events'))
    const restoredLength=normalizeEvents(stored()).flatMap(e=>e.items).find(i=>i.id==='long').body.length
    await flushStore()
    const orig=Storage.prototype.setItem
    Storage.prototype.setItem=function(k,v){
      if(k==='sp.program.events')throw new DOMException('quota','QuotaExceededError')
      return orig.call(this,k,v)
    }
    const result=pg.programInsertItems([make('new-item','hello')],{focus:false})
    const flushed=await flushStore()
    const before = {restoredLength,insertReportedOk:result.ok,flushed,inMemory:pg.getCurrentProgramEvent().items.some(i=>i.id==='new-item'),saved:stored().flatMap(e=>e.items).some(i=>i.id==='new-item')}
    const calls=[]
    const invoke=window.__TAURI__.core.invoke
    window.__TAURI__.core.invoke=async(cmd,args)=>{
      calls.push([cmd,args])
      return invoke(cmd,args)
    }
    const closing=window.hooks['main:close-requested'][0]({payload:false})
    for(let i=0;i<60 && !document.querySelector('[data-role="cancel"]');i++) {
      await new Promise(requestAnimationFrame)
    }
    if(!document.querySelector('[data-role="cancel"]')) throw Error('missing close warning')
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
  console.log('Stage buses, reconnect, stale events, cache retry PASS')
} finally {await browser.close()}
