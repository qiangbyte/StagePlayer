"""用隔离的 Edge 检查主控窗口。仅加载本地前端，模拟 Tauri 和演出数据。"""

from pathlib import Path
from os import getenv
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

SRC = Path(__file__).resolve().parents[1] / "src"


def serve(route):
    url = urlsplit(route.request.url)
    path = (SRC / (url.path.lstrip("/") or "index.html")).resolve()
    if url.netloc != "stage.test" or not path.is_relative_to(SRC) or not path.is_file():
        return route.abort()
    if path.suffix in (".js", ".mjs"):
        return route.fulfill(path=path, content_type="application/javascript")
    route.fulfill(path=path)


def capture(page, selector, name):
    if getenv('STAGE_TEST_CAPTURE'):
        out = SRC.parent / '.tmp-test'
        out.mkdir(exist_ok=True)
        page.locator(selector).screenshot(path=out / (name + '.png'))


def run(page):
    page.set_default_timeout(5000)
    errors = []
    page.on("pageerror", lambda exc: errors.append(str(exc)))
    page.route("**/*", serve)
    page.add_init_script("""
      window.handlers = {};
      window.__TAURI__ = {
        core: {
          invoke: async (cmd,args) => {
            if(cmd==='audio_play') (window.plays ??= []).push(args);
            if(cmd==='media_url' && args.path==='test.mp4') return window.testVideo;
            if(cmd==='remote_publish_preview') { window.previewPacket = {type:'preview', ...args}; return; }
            if(cmd==='remote_status') return {running:true,clientCount:2,code:'123456'};
            if(cmd==='list_monitors') return [{name:'大屏',index:1,width:1920,height:1080,is_primary:false}];
            if(cmd==='existing_files') return args.paths.filter(p=>window.available?.includes(p));
            if(cmd==='pick_files') return window.picked || [];
            if(cmd==='parse_pptx' && ['X:/show.pptx','X:/slow.pptx'].includes(args.path)) {
              if(window.holdSlides) return new Promise(resolve=>window.finishSlides=()=>resolve({slides:[{},{}]}));
              throw new Error('测试文稿缺失');
            }
            if(cmd==='parse_pptx' && args.path==='D:/show.pptx') return {slides:Array.from({length:window.pageCount},()=>({text_boxes:[]}))};
            if(cmd==='list_audio_output_devices') return [{index:0,name:'内置声卡',is_default:true}];
            if(cmd==='songdb_status') return {available:true,songCount:1,authorCount:1};
            if(cmd==='songdb_authors') return [{id:1,name:'作者',songCount:1}];
            if(cmd==='songdb_search') return [{id:2,name:'测试离线歌',authorName:'作者'}];
            if(cmd==='songdb_get') return {id:2,name:'测试离线歌',content:'甲乙丙'};
            if(cmd==='search_song_scores') return new Promise(()=>{});
            return ['get_monitors','list_monitors','list_audio_devices'].includes(cmd) ? [] : null; },
          convertFileSrc: path => path
        },
        event: {listen: async (name, cb) => {window.handlers[name]=cb; return ()=>{};},
          emit: async (name, data) => {if (name === 'sp-remote-state') window.broadcast = data;} },
        window: {getCurrentWindow: () => ({onDragDropEvent: async () => {}, onCloseRequested: async () => {}})}
      };
      localStorage.setItem('sp.ui.features.sundayPrompted', 'true');
    """)
    page.add_init_script(r"""
      localStorage.setItem('sp.lyrics.songs', JSON.stringify([
        {id:'a',title:'测试',category:'原歌',text:'[封面]\n测试\n作曲：甲\n\n[V]\n@123\n第一句\n第二句\n第三句\n第四句\n第五句',bg:{mode:'image',image:'test.jpg'}},
        {id:'b',title:'测试',category:'字幕 · 原歌',text:'保留这首'}
      ]));
      if (sessionStorage.scripture) {
        const songs=JSON.parse(localStorage.getItem('sp.lyrics.songs'));
        songs[0].text=songs[0].text.replace('第五句','[C]\n第五句');
        songs[0].bg={mode:'gradient',color:'#427ea1',dim:0.15,anim:false};
        localStorage.setItem('sp.lyrics.songs',JSON.stringify(songs));
      }
      localStorage.setItem('sp.lyrics.current','"a"');
    """)
    page.goto("http://stage.test/")
    page.wait_for_function("window.__spMainReady")
    if getenv("STAGE_SCRIPTURE_ONLY"):
        check_scripture(page)
        assert not errors,errors
        return
    find = page.locator
    find('.tab[data-module="lyrics"]').click()
    read = lambda: page.evaluate("JSON.parse(localStorage.getItem('sp.lyrics.songs'))")
    output = lambda: page.evaluate("async () => (await import('/js/output-main.js')).getCurrentOutput()")
    original = read()
    find('#lyric-order').click()
    find('#song-order [data-op=repeat]').first.click()
    capture(page, '#song-order', 'song-order')
    find('#song-order [data-save]').click()
    assert read()[0]['order']['sequence'] == [1,1]
    assert read()[0]['text'] == original[0]['text']
    assert find('#lshow-lines .lshow-sec').count() == 3
    find('#lyric-order').click()
    assert find('#song-order .order-row').count() == 2
    find('#song-order [data-reset]').click()
    find('#song-order [data-save]').click()
    assert find('#lshow-lines .lshow-sec').count() == 2
    find('#lshow-lines .lshow-row[data-i="6"]').first.click()
    live = output()
    assert live['songId'] == 'a' and live['active'] == 6, live
    find('#lshow-lines .lshow-row[data-i="2"]').click(modifiers=['Alt'])
    assert output() == live
    find('#lyric-cue-cancel').click()
    assert output() == live
    find('#lyric-cue-mode').click()
    find('#lshow-lines .lshow-row[data-i="2"]').click()
    page.keyboard.press('Escape')
    assert not find('#lyric-cue-take').is_visible()
    assert output() == live
    find('#lshow-lines .lshow-row[data-i="4"]').click()
    assert output() == live
    assert find('#lshow-lines .is-cued').inner_text() == '第三句'
    page.keyboard.press('Enter')
    assert output()['active'] == 4
    find('#lshow-lines .lshow-row[data-i="6"]').click()
    assert output()['active'] == 4
    find('#lyric-cue-take').click()
    assert output()['active'] == 6
    find('#lyric-cue-mode').click()
    live = output()
    find('#lshow-gen-sub').click()
    assert not find('#subgen-push').is_checked()
    find('#subgen-mode').select_option('inplace')
    find('.sp-modal-mask [data-role=ok]').click()
    assert output() == live
    assert read()[0]['bg']['mode'] == 'chroma'
    state = lambda: page.evaluate("async () => (await import('/js/lyrics-show.js')).getLyricsRemoteState()")
    assert state()['active'] == 5, state()
    find('#lshow-restore-normal').click()
    assert output() == live
    assert state()['active'] == 6
    assert read()[0]['bg']['image'] == 'test.jpg'
    assert read()[0]['text'] == original[0]['text']
    find('#lshow-gen-sub').click()
    find('#subgen-push').check()
    find('.sp-modal-mask [data-role=ok]').click()
    assert len(read()) == 3 and read()[2] == original[1]
    assert output()['songId'] == read()[0]['id']
    page.keyboard.press('Control+z')
    page.wait_for_function("JSON.parse(localStorage.getItem('sp.lyrics.songs')).length === 2")
    assert output()['songId'] == 'a'
    find('#lyrics-songdb').click()
    find('#songdb-pv-body').get_by_text('甲乙丙').wait_for()
    assert find('.songdb-modal').evaluate('el=>el.scrollWidth<=el.clientWidth+1')
    find('#songdb-act-import').click()
    assert read()[0]['title'] == '测试离线歌'
    find('#lyrics-score').click()
    find('#score-q').fill('测试')
    find('#score-q').press('Enter')
    find('.score-hit').filter(has_text='测试离线歌').first.click()
    page.wait_for_function("!!document.querySelector('.score-hit.active')")
    find('#score-template').select_option('live-chroma')
    find('#score-page-lines').select_option('2')
    find('.sp-modal-mask [data-role=ok]').click()
    assert '甲乙丙' in read()[0]['text']
    assert read()[0]['layout'] == {'pageLines': 2, 'subtitle': True}
    assert output()['songId'] == 'a'
    find('.tab[data-module="program"]').click()
    page.evaluate("""() => {
      localStorage.setItem('sp.audio.deviceName', JSON.stringify('外接声卡'));
      const items = [
        {id:'first',type:'blank',title:'开场',name:'开场'},
        {id:'song',type:'lyrics',songId:'a',name:'测试',sectionIndex:9,text:'旧歌词'},
        {id:'p1',type:'ppt',name:'第一页',path:'X:/show.pptx',page:0,pages:2},
        {id:'p2',type:'ppt',name:'第二页',path:'X:/show.pptx',page:1,pages:2}
      ];
      localStorage.setItem('sp.program.events', JSON.stringify([{id:'show',name:'主日敬拜',items}]));
      localStorage.setItem('sp.program.current', JSON.stringify('show'));
      document.dispatchEvent(new CustomEvent('sp:program-changed',{detail:{source:'storage'}}));
    }""")
    find('#show-clock button').click()
    find('#plan-editor [data-fill]').click()
    find('#plan-editor [data-time]').first.fill('1:30')
    assert '3:00' in find('#plan-editor [data-total]').inner_text()
    capture(page, '#plan-editor', 'plan-editor')
    find('#plan-editor [data-save]').click()
    find('#show-clock button').click()
    assert find('#plan-editor [data-time]').first.input_value() == '1:30'
    find('#plan-editor [data-cancel]').click()
    assert '预计' in find('#show-clock span').inner_text()
    find('#pg-go').click()
    current = output()
    assert current['kind'] == 'blank'
    find('#pg-preshow-check-quick').click()
    find('#preshow [data-filter=err]').wait_for()
    assert find('#preshow').get_by_text('指定声卡未连接').count() == 1
    assert find('#preshow').get_by_text('节目素材缺失', exact=False).count() == 1
    assert find('#preshow').get_by_text('歌词背景缺失').count() == 1
    find('#preshow [data-filter=err]').click()
    assert find('#preshow article').count() == 2
    page.evaluate("window.available=window.picked=['D:/show.pptx'];window.pageCount=1")
    find('#preshow [data-find]').click()
    assert find('#preshow [data-match]').is_disabled()
    assert find('#preshow [data-apply]').is_disabled()
    page.evaluate("window.pageCount=2")
    find('#preshow [data-find]').click()
    capture(page,'#preshow','relink')
    find('#preshow [data-match]').uncheck()
    assert find('#preshow [data-apply]').is_disabled()
    find('#preshow [data-match]').check()
    page.evaluate('window.available=[]')
    find('#preshow [data-apply]').click()
    find('#preshow').get_by_text('文件状态已变动，请返回自检').wait_for()
    items = lambda: page.evaluate("JSON.parse(localStorage.getItem('sp.program.events'))[0].items")
    old = page.evaluate("async()=> (await import('/js/program.js')).getCurrentProgramEvent().items")
    page.evaluate("window.available=window.picked")
    find('#preshow [data-apply]').click()
    find('#preshow').get_by_text('已更新 2 处',exact=False).wait_for()
    assert items()==[dict(it,path='D:/show.pptx') if it.get('path')=='X:/show.pptx' else it for it in old]
    assert output()==current
    find('#preshow [data-close]').click()
    find('#sp-undo-bar .undo-btn').click()
    assert items()==old and output()==current
    print('Relink validation, apply, undo and active output PASS',flush=True)
    find('#pg-preshow-check-quick').click()
    find('#preshow [data-rerun]').click()
    find('#preshow article').filter(has_text='歌词页已不存在').locator('button').click()
    find('.pg-item-jump-flash[data-id=song]').wait_for()
    assert find('#pg-items .pg-item.active').get_attribute('data-id') == 'first'
    assert current == output()
    find('#pg-preshow-check-quick').click()
    page.keyboard.press('Escape')
    find('#preshow').wait_for(state='detached')
    # Read an actual two-page PDF without importing it into the document library.
    doc = page.context.browser.new_page()
    doc.set_content('<div style="break-after:page">A</div><div>B</div>')
    pdf = doc.pdf()
    doc.close()
    page.route('http://stage.test/test.pdf',lambda route:route.fulfill(body=pdf,content_type='application/pdf'))
    assert page.evaluate("async()=> (await import('/js/pdf.js')).inspectPdfPages('http://stage.test/test.pdf')")==2
    check_pads(page, errors)
    check_video_controls(page)
    check_scripture(page)
    assert not errors, errors
    print('lyrics and pre-show UI PASS')

def check_scripture(page):
    page.evaluate("localStorage.clear();sessionStorage.scripture=1")
    page.reload()
    page.wait_for_function("window.__spMainReady")
    page.set_viewport_size({'width':1600,'height':930})
    find=page.locator
    find('.tab[data-module=lyrics]').click()
    page.evaluate("async()=>window.outputApi=await import('/js/output-main.js')")
    find('#lshow-lines .lshow-row[data-i="2"]').click()
    output=lambda:page.evaluate('outputApi.getCurrentOutput()')
    live=output()
    width=lambda:find('#lshow-lines').evaluate("e=>parseFloat(getComputedStyle(e).fontSize)")
    initial=width()
    find('#lyric-zoom [data-delta="10"]').click()
    assert width()>initial and output()==live
    find('#lyric-zoom input').fill('70')
    assert width()<initial and output()==live
    find('#lyric-zoom-reset').click()
    assert width()==initial
    find('#lyric-bible').click()
    page.wait_for_function("document.querySelector('#bible-quick-input').value")
    find('#bible-quick-input').fill('诗23:1-3')
    page.wait_for_function("document.querySelector('#bible-quick-preview').textContent.includes('23:')")
    pages=lambda:find('#reading-pages button').count()
    assert pages()==2
    find('#reading-size').fill('180')
    page.wait_for_function("document.querySelectorAll('#reading-pages button').length>2")
    assert output()==live
    find('#reading-reset').click()
    page.wait_for_function("document.querySelectorAll('#reading-pages button').length===2")
    capture(page,'.bible-quick-card','scripture-picker')
    find('#bible-lyrics-only').click()
    find('#bible-quick-modal').wait_for(state='hidden')
    assert output()==live
    count=find('#lshow-lines .t-bible').count()
    print('Scripture page count',count,flush=True)
    assert count==2
    find('#lshow-lines .t-bible .lshow-row').first.click()
    current=output()
    assert current['kind']=='lyricshow' and current['bg']==live['bg'] and current['style']==live['style']
    assert current['view']=='page'
    page.wait_for_timeout(700)
    capture(page,'#preview-stage','scripture-lyrics')
    capture(page,'#lyric-cue-bar','scripture-controls')
    capture(page,'#lshow-lines','scripture-cards')
    page.keyboard.press('ArrowDown')
    assert output()['active']>current['active']
    page.keyboard.press('ArrowDown')
    assert output()['lines'][output()['active']]=='第五句'
    find('#lyric-bible').click()
    page.wait_for_timeout(280)
    find('#bible-quick-input').fill('约3:16')
    find('#reading-size').fill('150')
    find('#bible-lyrics-live').click()
    find('#bible-quick-modal').wait_for(state='hidden')
    assert output()['kind']=='lyricshow' and output()['lines'][output()['active']].endswith('3:16')
    assert output()['style']['scale']==1.5
    page.keyboard.press('ArrowUp')
    assert output()['style']['scale']==live['style']['scale']
    find('.tab[data-module=ppt]').click()
    page.evaluate("outputApi.pushToOutput({kind:'ppt',slide:{text_boxes:[]},index:0,total:1})")
    find('#ppt-bible').click()
    page.wait_for_timeout(250)
    find('#bible-quick-input').fill('诗23:1-6')
    page.wait_for_function("document.querySelector('#bible-quick-preview').textContent.includes('23:')")
    page.wait_for_timeout(450)
    count=pages()
    capture(page,'.bible-quick-card','reading')
    w=find('#bible-quick-preview').bounding_box()['width']
    find('#reading-expand').click()
    assert find('#bible-quick-preview').bounding_box()['width']>w
    find('#reading-size').fill('160')
    page.wait_for_function("n=>document.querySelectorAll('#reading-pages button').length>n",arg=count)
    print('Reading reflow',count,pages(),flush=True)
    capture(page,'.bible-quick-card','reading-big')
    rendered=[]
    for i in range(pages()):
        if i: find('#reading-next').click()
        rendered.append(find('#bible-quick-preview .out-bible-body').inner_text())
        assert find('#bible-quick-preview .out-bible-body').evaluate('''e=>{
          const r=e.getBoundingClientRect();
          return e.firstElementChild.getBoundingClientRect().top>=r.top-1 &&
            e.lastElementChild.getBoundingClientRect().bottom<=r.bottom+1;
        }''')
    import re
    expected=page.evaluate("async()=> (await import('/js/bible-data.js')).getVerses(19,23,1,6).map(v=>v.text).join('')")
    assert re.sub(r'[0-9\s]','',''.join(rendered))==re.sub(r'\s','',expected)
    find('#reading-expand').click()
    find('#bible-quick-project').click()
    find('#bible-quick-modal').wait_for(state='hidden')
    assert output()['theme']=='gradient' and output()['pageTotal']==len(rendered) and output()['fontPercent']==160
    assert ''.join(output()['body'].split())==''.join(rendered[0].split())
    page.wait_for_timeout(450)
    capture(page,'#preview-stage','scripture-gradient')
    page.keyboard.press('ArrowRight')
    assert output()['pageIndex']==2
    for _ in range(output()['pageTotal']-1):
        find('#ppt-next').click()
    assert output()['kind']=='ppt'
    find('.tab[data-module=program]').click()
    assert find('#pg-bible-theme').input_value()=='gradient'
    find('#btn-bible-quick').click()
    page.wait_for_timeout(250)
    page.set_viewport_size({'width':960,'height':580})
    find('#bible-quick-pick-toggle').click()
    capture(page,'.bible-quick-card','reading-compact')
    assert find('#bible-pick-verse-nums button').first.is_visible()
    find('#bible-quick-pick-toggle').click()
    find('#bible-quick-input').fill('诗23:1-99')
    find('#bible-quick-add').click()
    assert find('#bible-quick-modal').is_visible()
    find('#bible-quick-input').fill('诗23:1-2')
    find('#reading-size').fill('130')
    page.wait_for_function("document.querySelector('#bible-quick-preview .out-bible-kicker')?.textContent.includes('23:1-2')")
    find('#bible-quick-add').click()
    find('#bible-quick-modal').wait_for(state='hidden', timeout=3000)
    items=page.evaluate("async()=> (await import('/js/program.js')).getCurrentProgramEvent().items")
    assert any(i['type']=='bible' and i.get('theme')=='gradient' and i.get('fontPercent')==130 for i in items)
    print('Lyric zoom, scripture insert, pagination, gradient and return PASS')

def check_pads(page, errors):
    page.wait_for_function("window.broadcast?.pad?.program?.eventId === 'show'")
    def open_pad(cid):
        pad = page.context.browser.new_page(viewport={'width': 1180, 'height': 820})
        pad.on("pageerror", lambda exc: errors.append(str(exc)))
        pad.set_default_timeout(3500)
        pad.route("**/*", lambda route: route.fulfill(path=SRC.parent/'src-tauri/src/remote.html',content_type="text/html") if route.request.url == 'http://pad.test/' else route.abort())
        pad.add_init_script("""
          sessionStorage.setItem('sp_code','123456');
          localStorage.setItem('sp_pad_1tap','0');
          window.WebSocket = class {
            constructor(){ window.socket=this; this.readyState=1; setTimeout(()=>this.onopen(),0); }
            send(data){ if (JSON.parse(data).type==='action') window.sent=JSON.parse(data); }
          };
        """)
        pad.goto('http://pad.test/')
        pad.wait_for_function("window.socket && !document.querySelector('#app').classList.contains('hidden')")
        pad.evaluate("id=>socket.onmessage({data:JSON.stringify({type:'hello',clientId:id})})",cid)
        return pad
    def sync(pad):
        pad.evaluate("msg=>socket.onmessage({data:JSON.stringify(msg)})",page.evaluate("window.broadcast"))
    def command(pad, cid, selector):
        pad.locator(selector).first.click()
        action = pad.evaluate("window.sent")
        action["clientId"] = cid
        return action
    def send(action):
        page.evaluate("payload=>handlers['remote:cmd']({payload})", action)
    a,b=open_pad(1),open_pad(2)
    sync(a)
    sync(b)
    assert '预计' in a.locator('#peer-time').inner_text()
    send(command(a,1,'[data-pg-id=song]'))
    page.wait_for_function("broadcast.collaboration.cue.id==='song'")
    sync(a)
    sync(b)
    assert 'Pad 1' in b.locator('#cue-by').inner_text()
    assert b.locator('#hud-remain').inner_text() == '--:--'
    assert b.locator('[data-pg-id=song].armed').count() == 1
    capture(b, '#app', 'pad-shared')
    delayed = command(a,1,'#cue-take')
    send(command(b,2,'[data-pg-id=first]'))
    page.wait_for_function("broadcast.collaboration.cue.id==='first'")
    send(delayed)
    assert page.evaluate("broadcast.collaboration.cue.id==='first' && !!broadcast.collaboration.feedback.message")
    sync(a)
    send(command(a,1,'#cue-cancel'))
    page.wait_for_function("!broadcast.collaboration.cue.id")
    sync(b)
    send(command(b,2,'[data-pg-id=song]'))
    page.wait_for_function("broadcast.collaboration.cue.id==='song'")
    sync(a)
    send(command(a,1,'#cue-take'))
    page.wait_for_function("broadcast.pad.program.transition?.phase==='failed'")
    sync(b)
    assert '未切换' in b.locator('#pg-transition').inner_text()
    assert page.evaluate("broadcast.pad.program.activeIndex===0 && broadcast.outKind==='blank'")
    assert '歌词页已不存在' in page.locator('#pg-transition').inner_text()
    assert page.locator('#sp-toast-box .sp-notice').count() <= 2
    capture(page, '#pg-transition', 'transition-failed')
    capture(page, '#panel-program', 'transition-panel')
    page.evaluate("""async()=>{
        const pg=await import('/js/program.js');
        window.show=pg.getCurrentProgramEvent();
        window.started=show.items[0]._startedAt;
        show.items[2].path='X:/slow.pptx';
        window.holdSlides=true;
        pg.programActivateById('p1');
    }""")
    page.wait_for_function("window.finishSlides && document.querySelector('#pg-transition.loading')")
    page.locator('#pg-transition [data-dismiss]').click()
    page.evaluate("finishSlides();window.holdSlides=false")
    page.wait_for_timeout(150)
    assert page.evaluate("broadcast.pad.program.activeIndex===0 && broadcast.outKind==='blank' && show.items[0]._startedAt===started")
    page.evaluate("""()=>{
        show.items[2].path='X:/show.pptx';
        show.items[1].sectionIndex=1;
        document.dispatchEvent(new CustomEvent('sp:program-changed',{detail:{source:'program'}}))
    }""")
    page.keyboard.press('Enter')
    page.wait_for_function("broadcast.pad.program.activeIndex===1 && !broadcast.pad.program.transition")
    assert page.locator('#pg-standby').is_hidden()
    page.keyboard.press('Enter')
    page.locator('#pg-transition [data-retry]').wait_for(state='visible')
    assert page.evaluate("broadcast.pad.program.activeIndex===1 && broadcast.outKind==='lyricshow'")
    sync(a)
    assert '缺失' in a.locator('[data-pg-id=p1]').first.inner_text()
    page.evaluate('window.holdSlides=true;window.finishSlides=null')
    page.locator('#pg-transition [data-retry]').click()
    page.wait_for_function('!!window.finishSlides')
    page.keyboard.press('Enter')
    page.evaluate('finishSlides();window.holdSlides=false')
    page.wait_for_function("broadcast.pad.program.activeIndex===3 && broadcast.outKind==='ppt'")
    assert page.evaluate("!broadcast.pad.program.transition && show.items[2]._startedAt==null")
    print('Failed lyrics, cancelled load, rapid retry and Pad state PASS',flush=True)
    check_preview(page, a, sync)
    a.close()
    b.close()
    print('two Pad clients and stale take rejection PASS')


def check_preview(page, pad, sync):
    page.bring_to_front()
    def push(payload):
        page.evaluate("async p => (await import('/js/output-main.js')).pushToOutput(p)", payload)
    def frame():
        page.wait_for_function("previewPacket?.revision === broadcast.previewRevision")
        return page.evaluate("previewPacket")
    def deliver(packet):
        pad.evaluate("x=>socket.onmessage({data:JSON.stringify(x)})",packet)
    def verify(name, color=None, text=False):
        packet = frame()
        if text:
            # Verify the settled frame after entrance animations.
            page.wait_for_timeout(900)
            packet = frame()
        sync(pad)
        deliver(packet)
        pad.wait_for_function("src=>document.querySelector('#pad-frame img')?.src === src",arg=packet['frame'])
        pixels = pad.evaluate("""()=>{
          const img=document.querySelector('#pad-frame img');
          const c=document.createElement('canvas');
          c.width=320;c.height=180;
          const ctx=c.getContext('2d');
          ctx.drawImage(img,0,0,320,180);
          let light=0;
          const d=ctx.getImageData(0,0,320,180).data;
          for(let i=0;i<d.length;i+=4)if(Math.min(d[i],d[i+1],d[i+2])>170)light++;
          return {width:img.clientWidth,height:img.clientHeight,light,rgb:[...ctx.getImageData(100,65,1,1).data]};
        }""")
        capture(pad,'#pad-monitor','preview-'+name)
        print(name,pixels,flush=True)
        if name=='lyrics':
            capture(page,'#preview-stage','pc-'+name)
        assert pixels['width']>240 and pixels['height']>120, pixels
        if color is not None:
            assert pixels['rgb'][color] > 130, (name,pixels)
        if text:
            assert pixels['light'] > 30, (name,pixels)
        return packet
    push({'kind':'blank','title':'现场画面测试','subtitle':'PAD / STAGE','bg':'#2247b5'})
    old = verify('blank',2,True)
    push({'kind':'ppt','slide':{'bg_color':'#a51d34','text_boxes':[
        {'x':10,'y':35,'w':80,'h':25,'lines':[{'text':'幻灯片预览','size':12,'color':'#ffffff','align':'ctr'}]}]},'index':0,'total':1})
    verify('ppt',0,True)
    deliver(old)
    assert pad.evaluate("document.querySelector('#pad-frame img').src") != old['frame']
    push({'kind':'lyricshow','songId':'test','title':'歌名','lines':['第一句歌词','第二句歌词'],
          'active':0,'view':'page','secOf':[0,0],'sections':[{'type':'verse','name':'主歌','start':0,'end':2}],
          'bg':{'mode':'chroma','color':'#00b140'},'style':{'scale':1,'chromaBottom':4.5}})
    verify('lyrics',1,True)
    push({'kind':'bible','ref':'经文测试','body':'测试正文','theme':'ink','pageIndex':1,'pageTotal':1})
    verify('bible',text=True)
    src=page.evaluate("""() => {
        const c=document.createElement('canvas');c.width=320;c.height=180;
        const ctx=c.getContext('2d');ctx.fillStyle='#194bee';ctx.fillRect(0,0,320,180);
        return c.toDataURL();
    }""")
    push({'kind':'image','src':src})
    verify('image',2)
    page.evaluate("document.getElementById('app').classList.add('preview-collapsed')")
    push({'kind':'pdf','dataUrl':src,'index':0,'total':1})
    verify('pdf',2)
    page.evaluate("document.getElementById('app').classList.remove('preview-collapsed')")
    video=page.evaluate("""async () => {
        const c=document.createElement('canvas'); c.width=320;c.height=180;
        const ctx=c.getContext('2d'),stream=c.captureStream(12);
        const parts=[], r=new MediaRecorder(stream,{mimeType:'video/webm;codecs=vp8'});
        r.ondataavailable=e=>parts.push(e.data);
        const done=new Promise(resolve=>r.onstop=resolve);
        r.start();
        for(let i=0;i<18;i++){
          ctx.fillStyle=i<9?'#cf1634':'#1b94ed';ctx.fillRect(0,0,320,180);
          await new Promise(resolve=>setTimeout(resolve,95));
        }
        r.stop();await done;stream.getTracks().forEach(t=>t.stop());
        return URL.createObjectURL(new Blob(parts,{type:'video/webm'}));
    }""")
    page.evaluate("document.documentElement.removeAttribute('data-low-spec')")
    push({'kind':'video','src':video,'path':'test.webm','autoplay':True,'loop':True})
    # Require a change of scene, not merely JPEG compression noise.
    first = verify('video',0)
    for _ in range(50):
        if page.evaluate("""async () => {
            const img = new Image(); img.src = previewPacket.frame; await img.decode();
            const ctx = document.createElement('canvas').getContext('2d');
            ctx.drawImage(img,0,0,320,180);
            return ctx.getImageData(100,65,1,1).data[2]>180;
        }"""):
            break
        page.wait_for_timeout(100)
    verify('motion',2)
    page.evaluate("async()=> (await import('/js/output-main.js')).setOutputBlack(true)")
    sync(pad)
    deliver(first)
    assert pad.locator('#pad-frame img').count()==0
    page.evaluate("async()=> (await import('/js/output-main.js')).setOutputBlack(false)")
    verify('restore')
    print('Pad monitor frames, stale packets, motion, blackout and restore PASS')


def check_video_controls(page):
    from base64 import b64encode
    from subprocess import check_output
    from shutil import which
    if not which('ffmpeg'):
        print('SKIP MP4 audio and seek test (ffmpeg unavailable)')
        return
    clip = check_output(['ffmpeg','-loglevel','error','-f','lavfi','-i','color=blue:s=160x90:r=12',
        '-f','lavfi','-i','sine=frequency=440','-t','20','-c:v','libx264','-c:a','aac',
        '-movflags','frag_keyframe+empty_moov','-f','mp4','pipe:1'])
    page.evaluate("""async data=>{
        window.testVideo=URL.createObjectURL(await (await fetch('data:video/mp4;base64,'+data)).blob());
        window.out=await import('/js/output-main.js');
        out.setOutputBlack(false);
        out.pushLowSpecMode(false);
        const items=JSON.parse(localStorage.getItem('sp.program.events')).find(ev=>ev.id==='show').items;
        items.push({id:'clip',type:'video',name:'test',path:'test.mp4'});
        items.push({id:'bad',type:'video',name:'bad',path:'bad.mp4'});
        localStorage.setItem('sp.program.events',JSON.stringify([{id:'show',name:'test',items}]));
        document.dispatchEvent(new CustomEvent('sp:program-changed',{detail:{source:'storage'}}));
        window.takes=0;
        document.addEventListener('sp:program-activated',()=>takes++);
    }""",b64encode(clip).decode())
    card=page.locator('.pg-item[data-id=clip]')
    card.click()
    page.wait_for_function("document.querySelector('.out-preview-video')?.dataset.path==='test.mp4'")
    page.evaluate("""async ()=>{
        window.v=document.querySelector('.out-preview-video');
        const ctx=new AudioContext(), source=ctx.createMediaElementSource(v);
        window.analyser=ctx.createAnalyser();
        source.connect(analyser);
        await ctx.resume();
        window.signal=()=>{const a=new Uint8Array(2048);analyser.getByteTimeDomainData(a);
            return a.some(x=>Math.abs(x-128)>3)};
    }""")
    page.wait_for_function("!v.muted && v.volume>0 && v.currentTime>0.2 && signal()")
    for selector,ratio in [('.pg-item-seek',0.68),('#pg-audio-seek',0.3)]:
        seek=page.locator(selector).first
        seek.wait_for(state='visible')
        box=seek.bounding_box()
        y=box['y']+box['height']/2
        page.mouse.move(box['x']+20,y)
        page.mouse.down()
        page.mouse.move(box['x']+box['width']*ratio,y,steps=10)
        page.mouse.up()
        page.wait_for_timeout(650)
        state=page.evaluate("[takes,v.currentTime,v.duration,v.paused,v.muted,signal(),out.getLiveVideoProgress().t]")
        print(selector,state,flush=True)
        assert state[0]==1 and abs(state[1]/state[2]-ratio)<0.1 and state[3:6]==[False,False,True], state
        assert abs(state[6]-state[1])<0.5
    page.keyboard.press('Enter')
    page.locator('#pg-transition [data-retry]').wait_for(state='visible')
    assert page.evaluate("v.isConnected && !v.paused && signal() && out.getCurrentOutput().path==='test.mp4' && takes===1")
    page.locator('#pg-transition [data-retry]').click()
    page.locator('#pg-transition [data-retry]').wait_for(state='visible')
    assert page.evaluate("v.isConnected && !v.paused && signal() && takes===1")
    page.locator('#pg-transition [data-dismiss]').click()
    assert page.locator('#monitor-route').inner_text()=='本机'
    capture(page,'#preview','monitor-controls')
    assert page.evaluate("""async()=>{
        const {paintVideoTime}=await import('/js/output-core.js');
        const stage=document.querySelector('#preview-stage');
        const sidebar=document.querySelector('#preview');
        const style=sidebar.style.cssText;
        try {
            for(const width of [240,280,320,480]) {
                sidebar.style.cssText='flex:none;width:'+width+'px;min-width:0';
                paintVideoTime(stage,{t:3665,d:7600,paused:true},{badgesOnly:true});
                const box=stage.querySelector('.out-video-status');
                const bar=document.querySelector('#monitor-video');
                if(!box.textContent.includes('01:01:05') || box.scrollWidth>box.clientWidth ||
                   bar.scrollWidth>bar.clientWidth || document.querySelector('#monitor-volume').clientWidth<30) return false;
            }
            return true;
        } finally {sidebar.style.cssText=style}
    }""")
    page.locator('#monitor-volume').focus()
    page.keyboard.press('ArrowLeft')
    page.wait_for_function("v.volume===0.89 && takes===1")
    page.locator('#monitor-volume').fill('37')
    page.wait_for_function("v.volume===0.37 && document.querySelector('#video-volume').value==='0.37'")
    page.locator('#monitor-mute').click()
    page.wait_for_function("v.volume===0 && !signal()")
    page.locator('#monitor-mute').click()
    page.wait_for_function("v.volume===0.37 && signal()")
    page.evaluate("out.sendVideoControl('pause');out.sendVideoControl('seek',8)")
    for step,t in [(-5,3),(5,8)]:
        page.locator(f'#monitor-video [data-skip="{step}"]').click()
        page.wait_for_function("t=>v.paused && Math.abs(v.currentTime-t)<0.2",arg=t)
    page.locator('#monitor-restart').click()
    page.wait_for_function("!v.paused && v.currentTime<1 && signal()")
    for paused in [False,True]:
        page.evaluate("out.sendVideoControl('seek', 9)")
        if paused:
            page.evaluate("out.sendVideoControl('pause')")
        page.wait_for_function("!v.seeking && v.currentTime>=8")
        page.keyboard.press('g')
        page.wait_for_timeout(110)
        page.keyboard.press('g')
        page.wait_for_function("v.currentTime>0 && v.currentTime<1 && !v.paused && signal()")
        print('GG video',paused,page.evaluate('[v.currentTime,out.getLiveVideoProgress().t]'),flush=True)
    page.evaluate("out.sendVideoControl('seek', 6)")
    page.wait_for_function("!v.seeking && v.currentTime>=5")
    page.evaluate("out.noteOutputWindowOpen(true);document.dispatchEvent(new Event('sp:output-open-change'))")
    assert page.locator('#monitor-route').inner_text()=='投屏'
    page.evaluate('out.setOutputFrozen(true)')
    assert page.locator('#monitor-restart').is_disabled()
    page.evaluate('out.setOutputFrozen(false)')
    page.wait_for_function("v.muted && !signal()")
    page.evaluate("out.noteOutputWindowOpen(false)")
    page.wait_for_function("!v.muted && signal()")
    page.evaluate("out.sendVideoControl('pause');out.pushLowSpecMode(true)")
    page.wait_for_function("v.paused && !v.muted && v.currentTime>4")
    page.evaluate("out.noteOutputWindowOpen(true)")
    assert not page.locator('.out-preview-video').count()
    page.evaluate("out.noteOutputWindowOpen(false)")
    page.wait_for_function("""()=>{const local=document.querySelector('.out-preview-video');
        return local && !local.muted && local.paused && local.currentTime>4}""")
    page.evaluate("out.pushToOutput({kind:'video',path:'second.mp4',src:testVideo,startAt:9,volume:0.37})")
    page.wait_for_function("document.querySelector('.out-preview-video').currentTime>8")
    page.locator('#monitor-restart').click()
    page.wait_for_function("out.getCurrentOutput().path==='second.mp4' && document.querySelector('.out-preview-video').currentTime<1")
    page.evaluate('out.clearOutput()')
    assert page.locator('#monitor-video').is_hidden()
    print('local MP4 audio, seek and projection handoff PASS')
    page.locator('.tab[data-module="audio"]').click()
    page.evaluate("""async()=>{
        localStorage.setItem('sp.audio.library',JSON.stringify([{path:'cue.mp3',startAt:12}]));
        window.audioMod=await import('/js/audio.js');
    }""")
    for path,start in [('normal.mp3',None),('cue.mp3',12)]:
        page.evaluate("path=>audioMod.playByPath(path,{stay:true})",path)
        page.wait_for_function("path=>window.plays?.at(-1)?.path===path",arg=path)
        page.evaluate("window.plays=[]")
        page.keyboard.press('g')
        page.wait_for_timeout(100)
        page.keyboard.press('g')
        page.wait_for_timeout(300)
        play=page.evaluate('plays.at(-1)')
        print('GG audio',play,flush=True)
        assert play and play['path']==path and play['startAt']==start and not play['paused']



with sync_playwright() as pw:
    browser = pw.chromium.launch(channel='msedge', headless=True)
    run(browser.new_page(viewport={'width':1366, 'height':768}))
    browser.close()
