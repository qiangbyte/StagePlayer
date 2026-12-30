import {chromium} from 'playwright-core'
import {resolve, sep} from 'node:path'

const root = resolve('src')
const browser = await chromium.launch({channel: process.env.SP_BROWSER || (process.platform === 'win32' ? 'msedge' : 'chrome')})
const page = await browser.newPage()
let releaseHang
const hang = new Promise(resolve => { releaseHang = resolve })
await page.route('**/*', async route => {
  const url = new URL(route.request().url())
  if (url.pathname === '/hang.gif' || url.pathname === '/hang.mp4') {
    await hang
    if (url.pathname === '/hang.gif') {
      return route.fulfill({status: 200, contentType: 'image/gif', body: Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64')})
    }
    return route.abort()
  }
  const path = resolve(root, url.pathname.slice(1) || 'index.html')
  if (url.host !== 'stage.test' || !path.startsWith(root + sep)) return route.abort()
  return route.fulfill({path, contentType: /\.m?js$/.test(path) ? 'text/javascript' : undefined})
})
await page.addInitScript(() => {
  window.__TAURI__ = {
    core: {
      invoke: async () => null,
      convertFileSrc: path => `http://asset.localhost/${encodeURIComponent(path)}`,
    },
    event: {listen: async () => () => {}, emit: async () => {}},
  }
  window.__TAURI_INTERNALS__ = {}
})
await page.goto('http://stage.test/output.html')
const result = await page.evaluate(async () => {
  const {renderOutput} = await import('/js/output-core.js')
  const {renderSlide, makeSlideCanvas} = await import('/js/slide-render.js')
  const host = document.getElementById('output-stage')
  host.className = 'out-stage'
  host.style.width = '640px'
  host.style.height = '360px'
  const gif = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='
  const lyric = extra => ({kind: 'lyricshow', songId: 's', title: '', lines: ['一句'], secOf: [0], sections: [{name: '', type: 'verse', start: 0, end: 1}], active: 0, view: 'page', step: 1, ...extra})

  renderOutput(host, {kind: 'blank', title: '先留住'})
  const kept = host.querySelector('.out-blank')
  const previous = HTMLImageElement.prototype.decode
  let release
  const gate = new Promise(resolve => { release = resolve })
  HTMLImageElement.prototype.decode = function () { return gate }
  renderOutput(host, {kind: 'pdf', src: gif, page: 1, index: 0, total: 1})
  const wrap = host.querySelector('.out-page-stage')
  const pdfCover = wrap ? getComputedStyle(wrap).backgroundColor : ''
  const pdfHeld = !!kept?.isConnected
  release()
  for (let i = 0; i < 40 && kept?.isConnected; i++) await new Promise(requestAnimationFrame)
  const pdfSwapped = !kept?.isConnected && !!host.querySelector('.out-page-stage img.out-fit')
  HTMLImageElement.prototype.decode = previous

  renderOutput(host, {kind: 'blank', title: 'PPT前'})
  const keptBlank = host.querySelector('.out-blank')
  let releasePpt
  const gatePpt = new Promise(resolve => { releasePpt = resolve })
  HTMLImageElement.prototype.decode = function () { return gatePpt }
  renderOutput(host, {kind: 'ppt', slide: {raster: gif}})
  renderOutput(host, {kind: 'ppt', slide: {raster: gif}})
  const pptHeld = !!keptBlank?.isConnected && host.querySelectorAll('.slide-canvas').length === 1
  releasePpt()
  for (let i = 0; i < 40 && keptBlank?.isConnected; i++) await new Promise(requestAnimationFrame)
  const pptSwapped = !keptBlank?.isConnected && host.dataset.outKind === 'ppt' && host.querySelector('.slide-canvas')?.style.opacity !== '0'
  HTMLImageElement.prototype.decode = previous

  renderOutput(host, {kind: 'blank', title: '歌词前'})
  renderOutput(host, lyric({bg: {mode: 'color', color: '#111111'}}))
  const lyricShown = host.dataset.outKind === 'lyricshow' && host.textContent.includes('一句') && host.childNodes.length > 0

  renderOutput(host, {kind: 'blank', title: '图词前'})
  const beforeImg = host.querySelector('.out-blank')
  renderOutput(host, lyric({bg: {mode: 'image', image: 'http://stage.test/hang.gif'}}))
  const imgLyricHeld = !!beforeImg?.isConnected && host.dataset.outKind !== 'lyricshow'

  renderOutput(host, {kind: 'blank', title: '视频词前'})
  const beforeVideo = host.querySelector('.out-blank')
  renderOutput(host, lyric({bg: {mode: 'video', video: 'http://stage.test/hang.mp4'}}))
  const videoLyricHeld = !!beforeVideo?.isConnected && (host.querySelector('video.lshow-media')?.readyState || 0) < 2

  renderOutput(host, lyric({songId: '歌A', title: '歌A', lines: ['第一句'], bg: {mode: 'gradient', color: '#111111'}}))
  const songA = [...host.querySelectorAll('*')].find(node => node.childNodes.length === 1 && node.textContent === '第一句')
  renderOutput(host, lyric({songId: '歌B', title: '歌B', lines: ['第二句'], bg: {mode: 'gradient', color: '#222222'}}))
  const songChanged = host.textContent.includes('第二句') && host.dataset.outKind === 'lyricshow'

  renderOutput(host, lyric({bg: {mode: 'gradient', color: '#111111'}}))
  const beforeCss = host.querySelector('.out-lshow')
  renderOutput(host, {kind: 'blank', title: '有背景', bgImage: 'http://stage.test/hang.gif'})
  const cssBlankHeld = !!beforeCss?.isConnected && host.dataset.outKind !== 'blank'

  renderOutput(host, {kind: 'blank', title: '开场前'})
  renderOutput(host, {kind: 'lobby', title: '欢迎', kicker: '主日', startAt: Date.now() + 65000, startLabel: '19:00'})
  const lobbyClock = !!host.querySelector('.out-lobby-clock') && (host.querySelector('.out-lobby-kicker')?.textContent || '') === '主日'

  const canvas = makeSlideCanvas()
  renderSlide(canvas, {raster: 'http://192.168.1.8:19830/media/abc'})
  const pptSrc = canvas.querySelector('img.slide-raster')?.getAttribute('src') || ''
  const lyricHost = document.createElement('div')
  lyricHost.className = 'out-stage'
  document.body.appendChild(lyricHost)
  renderOutput(lyricHost, lyric({bg: {mode: 'image', image: 'http://192.168.1.8:19830/media/lyric'}}))
  const lyricSrc = lyricHost.querySelector('img.lshow-media')?.getAttribute('src') || ''
  lyricHost.remove()

  return {pdfHeld, pdfCover, pdfSwapped, pptHeld, pptSwapped, lyricShown, imgLyricHeld, videoLyricHeld, songChanged, cssBlankHeld, lobbyClock, pptSrc, lyricSrc}
})
console.log(JSON.stringify(result, null, 2))
releaseHang()
await page.waitForTimeout(250)
await browser.close()
if (!result.pdfHeld || result.pdfCover === 'rgb(0, 0, 0)' || !result.pdfSwapped || !result.pptHeld || !result.pptSwapped || !result.lyricShown || !result.imgLyricHeld || !result.videoLyricHeld || !result.songChanged || !result.cssBlankHeld || !result.lobbyClock || result.pptSrc.includes('asset.localhost/http') || result.lyricSrc.includes('asset.localhost/http')) {
  process.exitCode = 1
}
