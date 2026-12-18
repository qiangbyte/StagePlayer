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


def init_page(page):
    page.set_default_timeout(5000)
    errors = []
    page.on("pageerror", lambda exc: errors.append(str(exc)))
    page.route("**/*", serve)
    page.add_init_script("""
      window.handlers = {};
      window.__TAURI__ = {
        core: {
          invoke: async (cmd,args) => {
            if(cmd==='lan_sync_start_master') return {running:true,clients:0,ip:'127.0.0.1',port:19830};
            if(cmd==='lan_sync_broadcast' && args.isOutput) window.lanFrame=JSON.parse(args.msgJson);
            if(cmd==='ensure_pptx') return args.path;
            if(cmd==='parse_pptx' && args.path==='songs.pptx') return {slides:[
              {bg_color:'#162941',text_boxes:[{x:5,y:40,w:90,h:20,lines:[{text:'奇异恩典',color:'#fff',size:10,align:'ctr'}]}]},
              {bg_color:'#162941',text_boxes:[{x:5,y:25,w:90,h:65,lines:['奇异恩典何等甘甜','我罪已得赦免','前我失丧今被寻回','瞎眼今得看见'].map(text=>({text,color:'#fff',size:9,align:'ctr'}))}]}]};
            if(cmd==='service_file_digest') return args.path.replace('(1)','');
            if(cmd==='import_media') return args.path;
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
        if (sessionStorage.oldReading) {
          songs[0].text=sessionStorage.oldReading;
          songs[0].layout={pageLines:2,subtitle:true};
          songs[0].origBg=songs[0].bg;
          songs[0].bg={mode:'chroma',color:'#00b140'};
        }
        localStorage.setItem('sp.lyrics.songs',JSON.stringify(songs));
      }
      localStorage.setItem('sp.lyrics.current','"a"');
    """)
    page.goto("http://stage.test/")
    page.wait_for_function("window.__spMainReady")
    return errors

def run(page):
    errors=init_page(page)
    if getenv("STAGE_SLAVE_ONLY"):
        check_slave(page)
        assert not errors,errors
        return
    if getenv("STAGE_WORSHIP_FIXTURES"):
        check_worship_samples(page)
        assert not errors, errors
        return
    if getenv("STAGE_SERVICE_ONLY"):
        check_service(page)
        assert not errors,errors
        return
    if getenv("STAGE_REIMPORT_ONLY"):
        check_import_feedback(page)
        check_reimport(page)
        assert not errors, errors
        return
    if getenv("STAGE_READING_LAYOUT"):
        check_reading_layout(page)
        assert not errors,errors
        return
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
    find('#show-clock > button').click()
    find('#plan-editor [data-fill]').click()
    find('#plan-editor [data-time]').first.fill('1:30')
    assert '3:00' in find('#plan-editor [data-total]').inner_text()
    capture(page, '#plan-editor', 'plan-editor')
    find('#plan-editor [data-save]').click()
    find('#show-clock > button').click()
    assert find('#plan-editor [data-time]').first.input_value() == '1:30'
    find('#plan-editor [data-cancel]').click()
    assert '预计' in find('#show-clock span').inner_text()
    find('#pg-go').click()
    current = output()
    assert current['kind'] == 'blank'
    find('#pg-preshow-check-quick').click()
    find('#preshow [data-filter=err]').wait_for()
    assert find('#preshow').get_by_text('指定声卡未连接').count() == 1
    assert find('#preshow').get_by_text('离线诗歌库可用').count() == 1
    assert find('#preshow').get_by_text('节目素材缺失', exact=False).count() == 1
    assert find('#preshow').get_by_text('歌词背景缺失').count() == 1
    find('#preshow [data-filter=err]').click()
    assert find('#preshow article').count() == 2
    page.evaluate("window.available=window.picked=['D:/show.pptx'];window.pageCount=1")
    find('#preshow [data-find]').click()
    show_ppt = find('#preshow .check-match').filter(has_text='show.pptx').locator('[data-match]')
    assert show_ppt.is_disabled()
    assert find('#preshow [data-apply]').is_disabled()
    page.evaluate("window.pageCount=2")
    find('#preshow [data-find]').click()
    capture(page,'#preshow','relink')
    show_ppt.uncheck()
    assert find('#preshow [data-apply]').is_disabled()
    show_ppt.check()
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
    check_reading_layout(page)
    check_import_feedback(page)
    check_reimport(page)
    check_service(page)
    check_slave(page)
    assert not errors, errors
    print('lyrics and pre-show UI PASS')

def check_worship_samples(page):
    import json
    folder=Path(getenv('STAGE_WORSHIP_FIXTURES'))
    docs={p.stem.split('.')[0]:json.loads(p.read_text(encoding='utf8')) for p in (folder/'parsed').glob('*.slides.json')}
    page.evaluate(r"""docs => {
      const invoke=window.__TAURI__.core.invoke;
      window.__TAURI__.core.invoke=async(cmd, args)=>{
        if(cmd==='parse_pptx' && args.lyricsOnly) return {slides:docs[args.path.split('/').pop().match(/^\d+/)[0]]};
        return invoke(cmd,args);
      };
    }""",docs)
    page.click('.tab[data-module=lyrics]')
    page.evaluate('''() => {
      const set=Storage.prototype.setItem;
      window.failPpt=true;
      Storage.prototype.setItem=function(key,value){
        if(key==='sp.lyrics.songs' && window.failPpt) throw new DOMException('quota','QuotaExceededError');
        return set.call(this,key,value);
      };
      window.picked=['D:/1.pptx'];
    }''')
    page.click('#lyrics-import-chooser')
    page.click('[data-role=worship]')
    page.wait_for_function("document.querySelector('#sp-toast-box').textContent.includes('空间不足')")
    assert page.evaluate("JSON.parse(localStorage['sp.lyrics.songs']).length===2")
    page.evaluate("window.failPpt=false")
    for mode,ids,expected in [('worship',[1,4,5,7,8],11),('live',[2,3,6],7)]:
        files=['D:/'+str(i)+('.ppt' if i in [4,7] else '.pptx') for i in ids]
        files.append('D:/'+str(ids[-1])+'(1).pptx')
        page.evaluate('files=>window.picked=files',files)
        page.click('#lyrics-import-chooser')
        page.click('[data-role='+mode+']')
        page.wait_for_function("n=>JSON.parse(localStorage['sp.lyrics.songs']).length>=n",arg=2+(31 if mode=='worship' else 50))
        page.wait_for_timeout(200)
        library=page.evaluate("JSON.parse(localStorage['sp.lyrics.songs'])")
        rows=[s for s in library if s['category'].split(' · ')[-1] in list(map(str,ids))]
        assert len(rows)==4*len(ids)+expected,[(s['title'],s['category']) for s in rows]
        assert sum(s['source']=='ppt-bible' for s in rows)==expected
        assert all(s['title']!='未命名' and (s['bg']['mode']=='chroma')==(mode=='live') for s in rows)
        assert len(library)==(33 if mode=='worship' else 52),len(library)
        page.click('#lyrics-last-proof')
        page.wait_for_selector('#svc-proof .proof-left button')
        page.locator('#svc-proof input').uncheck()
        assert page.locator('#svc-proof .proof-left button').count()==sum(len(docs[str(i)]) for i in ids)
        page.click('#svc-proof header button')
        print(mode,len(rows),'entries PASS')
    capture(page,'#panel-lyrics','worship-import')
    page.evaluate('''async()=>{
      const lyrics=await import('/js/lyrics-show.js');
      const song=JSON.parse(localStorage['sp.lyrics.songs']).find(s=>s.category==='8');
      lyrics.playLyricsItem({songId:song.id,name:song.title,text:song.text});
      window.picked=['D:/8(1).pptx'];
    }''')
    read_out=lambda:page.evaluate("async()=> (await import('/js/output-main.js')).getCurrentOutput()")
    before=read_out()
    page.click('#lyrics-import-chooser')
    page.click('[data-role=worship]')
    page.wait_for_function("document.querySelector('#sp-toast-box').textContent.includes('沿用 8 项')")
    assert read_out()==before
    assert page.evaluate("JSON.parse(localStorage['sp.lyrics.songs'])")==library
    print('Quota, retry and reimport during live playback PASS')
    page.click('.tab[data-module=program]')
    page.click('#service-new')
    page.evaluate("window.picked=['D:/8.pptx','D:/8(1).pptx']")
    page.click('[data-import=worship]')
    page.wait_for_selector('#svc-warnings:visible')
    assert '28 页无可提取文字' in page.inner_text('#svc-warnings') and '重复' in page.inner_text('#svc-warnings')
    assert '8 项' in page.inner_text('[data-key=worship]')
    page.click('#service-modal [data-role=cancel]')
    check_slave(page, [s for s in library if s.get('source') in ['ppt','ppt-bible','ppt-live']])

def connect_slave(page):
    page.evaluate("localStorage.clear()")
    page.reload()
    page.wait_for_function("window.__spMainReady")
    page.evaluate("""async () => {
      window.WebSocket=class {
        static OPEN=1;
        constructor(){window.fakeSlave=this;this.readyState=1}
        close(){}
        send(text){if(text.startsWith('caption:'))window.captionReport=JSON.parse(text.slice(8))}
      };
      const {getCurrentOutput}=await import('/js/output-main.js');
      window.receive=(msg)=>{
        fakeSlave.onmessage({data:JSON.stringify(msg)});
        return getCurrentOutput();
      };
    }""")
    page.click('#btn-settings')
    page.click('[data-pop-tab=audio]')
    page.click('[data-lan-scene=lan]')
    page.select_option('#lan-role','slave')
    page.fill('#lan-slave-host','127.0.0.1')
    page.click('#btn-lan-slave-toggle')
    page.evaluate('fakeSlave.onopen()')

def check_slave(page, samples=None):
    connect_slave(page)
    page.evaluate("""() => receive({type:'output',seq:12,payload:{
      kind:'lyricshow',view:'page',lines:['上段','甲','乙','丙','丁','下段'],active:1,
      secOf:[0,1,1,1,1,2],sections:[{start:0,end:1},{type:'verse',start:1,end:5},{start:5,end:6}]
    }})""")
    page.wait_for_function("window.captionReport?.seq===12 && captionReport.state==='live'")
    assert page.evaluate("captionReport.lines.map(l=>l.trim().split(/\\s+/))")==[['甲','乙'],['丙','丁']]
    page.click('#btn-lan-slave-pause')
    page.wait_for_function("captionReport.state==='paused' && !captionReport.lines.length")
    page.click('#btn-lan-slave-pause')
    page.wait_for_function("captionReport.state==='live'")
    page.evaluate("receive({type:'black',black:true})")
    page.wait_for_function("captionReport.state==='black' && !captionReport.lines.length")
    page.evaluate("receive({type:'black',black:false})")
    page.evaluate("""() => {
      const payload={kind:'bible',ref:'诗30:4',body:'4 字幕测试'};
      receive({type:'output',seq:13,payload,cleared:true});
      receive({type:'output',seq:12,payload});
    }""")
    page.wait_for_function("captionReport.seq===13 && captionReport.state==='clear' && !captionReport.lines.length")
    page.evaluate("receive({type:'output',seq:14,payload:{kind:'bible',ref:'诗30:5',body:'5 下一页'}})")
    page.wait_for_function("captionReport.seq===14 && captionReport.lines.includes('5 下一页')")
    # 同一连接已使用序号，迟到的旧版消息不能覆盖当前帧。后续模拟主机继续递增。
    page.evaluate("""() => {
      const stale = receive({type:'output',payload:{kind:'bible',ref:'诗30:4',body:'4 旧页'}});
      if (!stale.lines.includes('5 下一页')) throw Error('无序号消息覆盖了当前帧');
      let seq = 14;
      window.nextOutput = payload => receive({type:'output',seq:++seq,payload});
    }""")
    page.evaluate("""async () => {
      const out=await import('/js/output-main.js');
      out.pushToOutput({kind:'clear'},out.claimOutputSeq());
    }""")
    page.wait_for_function("captionReport.state==='local' && !captionReport.lines.length")
    print('Slave current frame, pause and blackout return PASS',flush=True)
    def output(payload):
        return page.evaluate("payload=>nextOutput(payload)",payload)
    def song(lines):
        return dict(kind='lyricshow',view='page',lines=['封面',*lines,'下一段'],active=1,
                    secOf=[0]+[1]*len(lines)+[2],sections=[dict(type='cover',start=0,end=1),
                    dict(type='verse',start=1,end=len(lines)+1),dict(type='verse',start=len(lines)+1,end=len(lines)+2)])
    for layout in ['pair','single','stack']:
        page.select_option('#lan-chroma-layout',layout)
        for n in [2,4,5,8]:
            lines=['第'+str(i)+'句' for i in range(n)]
            frame=output(song(lines))
            section=frame['sections'][frame['secOf'][frame['active']]]
            displayed=frame['lines'][section['start']:section['end']]
            assert ''.join(''.join(displayed).split())==''.join(lines),frame
        frame=output(dict(kind='bible',ref='诗30:4-6',refFull='诗篇 30:4-6 · 和合本',body='4 第一节\n5 第二节\n6 第三节'))
        assert frame['lines'][0]=='诗篇 30:4-6' and '第三节' in frame['lines'][-1],frame
        assert page.evaluate("receive({type:'black',black:true}).lines")==['']
        assert page.evaluate("receive({type:'black',black:false}).lines")==frame['lines']
    # 更改从机设置后，在歌词面板切换底框不能把排版和字号冲回初始值。
    page.select_option('#lan-chroma-layout','single')
    page.evaluate("""() => {
      const slider=document.querySelector('#lan-chroma-scale');
      slider.value='1.25';
      slider.dispatchEvent(new Event('input'));
      document.querySelector('#lshow-chroma-box').click();
    }""")
    saved=page.evaluate("JSON.parse(localStorage['sp.lyrics.style'])")
    assert saved.get('chromaLayout')=='single' and saved['scale']==1.25 and saved['chromaBox'],saved
    page.evaluate("""() => {
      document.querySelector('#lshow-chroma-box').click();
      const slider=document.querySelector('#lan-chroma-scale');
      slider.value='1';
      slider.dispatchEvent(new Event('input'));
    }""")
    # 点击歌词面板会关闭设置浮层。
    if not page.is_visible('#lan-chroma-layout'):
        page.click('#btn-settings')
        page.click('[data-pop-tab=audio]')
        page.click('[data-lan-scene=lan]')
    page.select_option('#lan-chroma-layout','pair')
    lines=['甲'*15,'乙'*15,'丙'*13,'丁'*13]
    frame=output(song(lines))
    assert [s.split() for s in frame['lines']]==[lines[:2],lines[2:]]
    page.evaluate(r"""async frame=>{
      const {renderLyricShowInto,updateLyricShowInPlace,rebuildLyricShowKeepChroma}=await import('/js/lyrics-show-render.js');
      const stage=document.createElement('div');
      stage.style.cssText='position:fixed;inset:0;width:1280px;height:720px;container-type:size';
      document.body.append(stage);
      try {
        renderLyricShowInto(stage,frame);
        await document.fonts.ready;
        for(const scale of [1,1.6,0.6,1.2]) {
          const changed={...frame,style:{...frame.style,scale,chromaBox:scale===1.6}};
          if(!updateLyricShowInPlace(stage,changed)) throw Error('style reset');
          const rows=[...stage.querySelectorAll('.lshow-stanza .lshow-sline')];
          if(rows.length!==2 || rows.some(el=>el.offsetHeight>parseFloat(getComputedStyle(el).lineHeight)+1 ||
             el.getBoundingClientRect().left<0 || el.getBoundingClientRect().right>1280)) throw Error('two-row fit '+scale);
          if(scale===0.6 && Math.abs(parseFloat(getComputedStyle(rows[0]).fontSize)-720*.056*.6)>.1) throw Error('scale floor');
        }
        // 4:3 画面超长句应换行，下一张短句恢复设定的字号，切页全程保留绿底。
        stage.style.width='960px';
        const bg=stage.querySelector('.lshow-bg');
        const next=(id,lines)=>{
          if(!rebuildLyricShowKeepChroma(stage,{...frame,songId:id,lines})) throw Error('green screen lost');
          if(stage.querySelector('.lshow-bg')!==bg) throw Error('background replaced');
          const box=stage.querySelector('.lshow-stanza');
          if(box.textContent!==lines.join('')) throw Error('text lost');
          return [...box.children];
        };
        const longRows=next('wide',['甲'.repeat(19)+'　　'+'乙'.repeat(19),'丙　　丁']);
        if(longRows[0].offsetHeight<1.5*parseFloat(getComputedStyle(longRows[0]).lineHeight) ||
           longRows.some(el=>el.getBoundingClientRect().left<0 || el.getBoundingClientRect().right>960)) throw Error('wrap fallback');
        const shortRows=next('short',['第一句　　第二句','第三句　　第四句']);
        if(Math.abs(parseFloat(getComputedStyle(shortRows[0]).fontSize)-720*.056)>.1) throw Error('size not restored');
      } finally { stage.remove(); }
    }""",frame)
    if samples:
        result=page.evaluate(r"""async samples=>{
          const {songSheet}=await import('/js/lyrics-layout.js');
          const {renderLyricShowInto}=await import('/js/lyrics-show-render.js');
          const stage=document.createElement('div');
          stage.style.cssText='position:fixed;inset:0;width:960px;height:540px;container-type:size;z-index:999999';
          document.body.append(stage);
          let count=0;const bad=[];
          const pairs={checked:0,wrapped:0,largeWrapped:0};
          const rowCount=box=>[...box.children].reduce((n,el)=>n+Math.round(el.offsetHeight/parseFloat(getComputedStyle(el).lineHeight)),0);
          for (const mode of ['single','pair','stack']) {
            const select=document.querySelector('#lan-chroma-layout');
            select.value=mode;
            select.dispatchEvent(new Event('change'));
            for(const song of samples){
              const sheet=songSheet(song);
              for(const sec of sheet.sections){
                if(sec.type==='cover')continue;
                const payload={...sheet,kind:'lyricshow',songId:song.id,view:'page',active:sec.start};
                const frame=nextOutput(payload);
                stage.replaceChildren();
                renderLyricShowInto(stage,frame);
                const box=stage.querySelector('.lshow-stanza');
                const actual=box.textContent.replace(/\s/g,'');
                const expected=sheet.lines.slice(sec.start,sec.end).join('').replace(/\s/g,'');
                const overflow=[...box.children].some(el=>{
                  const r=el.getBoundingClientRect();
                  return r.top<0||r.bottom>541||r.left<0||r.right>961||el.scrollWidth>962;
                });
                if(overflow||actual!==expected) bad.push([mode,song.title,sec.name,overflow,actual.length,expected.length]);
                if(mode==='pair' && sec.type!=='bible' && sec.end-sec.start===4){
                  pairs.checked++;
                  if(rowCount(box)!==2) pairs.wrapped++;
                  stage.replaceChildren();
                  renderLyricShowInto(stage,{...frame,style:{...frame.style,scale:1.6}});
                  if(rowCount(stage.querySelector('.lshow-stanza'))!==2) pairs.largeWrapped++;
                }
                count++;
              }
            }
          }
          stage.remove();
          return {count,bad,pairs};
        }""",samples)
        print('Four-line pages',result['pairs'],flush=True)
        assert result['pairs']['checked']>0 and not result['pairs']['wrapped'] and not result['pairs']['largeWrapped'],result['pairs']
        assert result['count']>0 and not result['bad'],result
        print(result['count'],'rendered slave pages PASS')
    print('Slave page coverage, scripture body and blackout PASS',flush=True)

def check_caption_round_trip(master):
    # 两个独立浏览器上下文，仅用测试端转交 IPC / WebSocket 数据。
    slave=master.context.browser.new_page(viewport={'width':1366,'height':768})
    try:
        errors=init_page(slave)
        connect_slave(slave)
        wire=master.evaluate('lanFrame')
        assert wire['payload']['view']=='page'
        slave.evaluate('msg=>receive(msg)',wire)
        slave.wait_for_function("n=>window.captionReport?.seq===n && captionReport.state==='live'",arg=wire['seq'])
        def relay():
            report=slave.evaluate('captionReport')
            master.evaluate("report=>handlers['lan-sync:caption']({payload:{client:1,report}})",report)
            return report
        first=relay()
        assert '未投屏' in master.inner_text('#lan-return-state')
        assert [s.split() for s in first['lines']]==[['奇异恩典何等甘甜','我罪已得赦免'],['前我失丧今被寻回','瞎眼今得看见']],first
        slave.evaluate("""async()=>{
          (await import('/js/output-main.js')).noteOutputWindowOpen(true);
          document.dispatchEvent(new Event('sp:output-open-change'));
        }""")
        slave.wait_for_function('captionReport.open')
        relay()
        assert master.locator('#lan-return-stage .lshow-sline').all_text_contents()==first['lines']
        assert '未投屏' not in master.inner_text('#lan-return-state')
        master.wait_for_timeout(480)
        capture(master,'#preview','lan-return')
        master.click('.lan-zoom-open')
        master.wait_for_selector('#lan-return-full .lshow-sline')
        assert master.locator('#lan-return-full .lshow-sline').all_text_contents()==first['lines']
        capture(master,'#lan-return-zoom','lan-expanded')
        slave.select_option('#lan-chroma-layout','stack')
        slave.wait_for_function("captionReport.layout==='stack' && captionReport.lines.length===4")
        relay()
        assert master.locator('#lan-return-stage .lshow-sline').count()==4
        assert master.locator('#lan-return-full .lshow-sline').count()==4
        master.keyboard.press('Escape')
        master.wait_for_selector('#lan-return-zoom',state='hidden')
        assert master.evaluate('lanFrame')==wire
        master.click('.lan-zoom-open')
        master.wait_for_selector('#lan-return-full .lshow-sline')
        slave.click('#btn-lan-slave-pause')
        slave.wait_for_function("captionReport.state==='paused'")
        relay()
        master.wait_for_selector('#lan-return-zoom',state='hidden')
        slave.click('#btn-lan-slave-pause')
        slave.wait_for_function("captionReport.state==='live'")
        relay()
        assert not errors,errors
        print('Two isolated clients: four lyrics, pair/stack feedback and output open PASS',flush=True)
    finally:
        slave.close()

def check_temporary_song(page):
    find = page.locator
    page.evaluate("""() => {
      const core=window.__TAURI__.core;
      window.preSongInvoke=core.invoke;
      window.dbQueries=[];
      core.invoke=async(cmd,args)=>{
        if (cmd==='songdb_search') {
          dbQueries.push(args);
          if(args.query==='超时') throw Error('读库失败');
          if(args.query==='慢查询') return new Promise(resolve=>window.oldHits=()=>resolve([{id:9,name:'过时结果'}]));
          if(args.query==='同名') return [{id:21,name:'同名',authorName:'甲'},{id:22,name:'同名',authorName:'乙'}];
          return [];
        }
        if (cmd==='songdb_get' && args.songId===21) return new Promise(resolve=>window.oldDetail=()=>resolve({id:21,name:'同名',content:'过时歌词'}));
        if (cmd==='songdb_get' && args.songId===22) return {id:22,name:'同名',content:'第二个版本的正文'};
        return preSongInvoke(cmd,args);
      };
    }""")
    original = page.evaluate("localStorage['sp.lyrics.songs']")
    find('#room-song-open').click()
    query = find('#room-song input[type=search]')
    take = find('#room-song-play')
    query.fill('保留这首')
    find('#room-song [data-local] button').first.wait_for()
    query.press('Enter')
    assert '保留这首' in find('.room-song-lyrics').inner_text()
    assert page.evaluate("JSON.stringify(lanFrame.payload)===originalLyric")
    query.fill('慢查询')
    assert take.is_disabled()
    page.wait_for_function('!!window.oldHits')
    query.fill('同名')
    hits = find('#room-song [data-db] button')
    hits.nth(1).wait_for()
    page.evaluate('oldHits()')
    assert '过时结果' not in find('#room-song').inner_text()
    assert page.evaluate('dbQueries.at(-1).searchLyrics')
    hits.first.click()
    page.wait_for_function('!!window.oldDetail')
    assert take.is_disabled()
    hits.nth(1).click()
    page.wait_for_function("!document.querySelector('#room-song-play').disabled")
    page.evaluate('oldDetail()')
    assert '第二个版本的正文' in find('.room-song-lyrics').inner_text()
    assert '过时歌词' not in find('#room-song').inner_text()
    assert page.evaluate("JSON.stringify(lanFrame.payload)===originalLyric")
    find('#room-song-keep').uncheck()
    page.keyboard.press('Control+Enter')
    page.wait_for_function("lanFrame.payload.songId==='tmp-22'")
    assert page.evaluate("localStorage['sp.lyrics.songs']")==original
    find('#room-return').click()
    page.wait_for_function("JSON.stringify(lanFrame.payload)===originalLyric")
    find('#room-song-open').click()
    query.fill('超时')
    retry = find('#room-song [data-db] button').filter(has_text='重新搜索')
    retry.wait_for()
    assert take.is_disabled()
    retry.click()
    retry.wait_for()
    assert page.evaluate("dbQueries.filter(q=>q.query==='超时').length===2")
    query.fill('同名')
    hits.nth(1).wait_for()
    page.evaluate('window.oldDetail=null')
    hits.first.click()
    page.wait_for_function('!!window.oldDetail')
    page.keyboard.press('Escape')
    find('#room-song').wait_for(state='detached')
    page.evaluate('oldDetail()')
    assert page.evaluate("JSON.stringify(lanFrame.payload)===originalLyric")
    assert page.evaluate("localStorage['sp.lyrics.songs']")==original
    for attempt in range(2):
        find('#room-song-open').click()
        query.fill('同名')
        hits.nth(1).click()
        assert find('#room-song-keep').is_checked()
        if not attempt:
            page.evaluate("window.failKey='sp.lyrics.songs'")
            take.click()
            assert '空间不足' in find('#room-song [role=status]').inner_text()
            assert page.evaluate("localStorage['sp.lyrics.songs']")==original
            assert page.evaluate("JSON.stringify(lanFrame.payload)===originalLyric")
            page.evaluate("window.failKey=null")
        take.click()
        page.wait_for_function("lanFrame.payload.title==='同名'")
        assert page.evaluate("JSON.parse(localStorage['sp.lyrics.songs']).filter(s=>s.title==='同名').length===1")
        find('#room-return').click()
        page.wait_for_function("JSON.stringify(lanFrame.payload)===originalLyric")
    page.evaluate('window.__TAURI__.core.invoke=preSongInvoke')
    print('Song preview, body search, stale results, cancelled load, retry, no-save, reuse and restore PASS',flush=True)


def check_service(page):
    # 旧版主日把欢迎放在同一文稿，旧版安息日分开登记。检查读取和下一周复用。
    for kind,split in [('sunday',False),('sabbath',True)]:
        page.evaluate("""([kind,split])=>{
          localStorage.clear();
          const items=Array.from({length:17},(_,i)=>({
            id:'p'+i,type:'ppt',name:'使徒信经与欢迎新人',path:'D:/show.pptx',page:i,pages:17,
            servicePart:split && i>=15?'welcome':'creed'
          }));
          const service={kind,date:split?'2026-12-12':'2026-12-13'};
          localStorage['sp.program.events']=JSON.stringify([{id:'old',name:'聚会',service,items}]);
          localStorage['sp.program.current']=JSON.stringify('old');
        }""",[kind,split])
        page.reload()
        page.wait_for_function("window.__spMainReady")
        page.evaluate("window.pageCount=17;window.available=['D:/show.pptx']")
        page.click('.tab[data-module=program]')
        page.wait_for_selector('[data-part=creed]')
        assert page.locator('[data-part=welcome]').count()==0
        assert page.text_content('[data-part=creed] small')=='17'
        assert '欢迎新人' in page.get_attribute('[data-part=creed]','aria-label')
        assert page.text_content('[data-part=prayer] small')=='1'
        if not split:
            capture(page,'#service-strip','weekly-combined')
        page.click('[data-part=creed]')
        page.wait_for_selector('[data-part=creed].current')
        page.select_option('#room-mode','live')
        assert page.locator('#room-board button').count()==17
        page.locator('#room-board button').nth(14).click()
        page.wait_for_function("document.querySelector('#service-progress').textContent.includes('15/17')")
        page.click('#room-next')
        page.wait_for_function("document.querySelector('#service-progress').textContent.includes('16/17')")
        page.click('[data-part=prayer]')
        page.wait_for_function("document.querySelector('#preview-stage .out-prayer')?.naturalWidth>0")
        page.wait_for_function("document.querySelector('#room-board .out-prayer')?.naturalWidth>0")
        page.locator('#preview-stage').evaluate('e=>Promise.all(e.getAnimations().map(a=>a.finished))')
        capture(page,'#preview-stage','prayer-output')
        page.select_option('#room-mode','manage')
        page.click('#service-new')
        page.fill('#svc-date','2026-12-19' if split else '2026-12-20')
        page.locator('#svc-date').blur()
        assert '17 页' in page.inner_text('[data-key=creed]')
        assert page.locator('[data-key=welcome]').count()==0
        page.click('#svc-prayer-view')
        page.wait_for_function("document.querySelector('#svc-prayer-preview img')?.naturalWidth>0")
        capture(page,'#svc-prayer-preview section','prayer-slide')
        page.click('#svc-prayer-preview button')
        page.click('#service-modal [data-role=cancel]')
    print('17-page creed and welcome, old split pages, navigation and next week reuse PASS',flush=True)
    page.evaluate("localStorage.clear()")
    page.reload()
    page.wait_for_function("window.__spMainReady")
    page.click('.tab[data-module=program]')
    page.click('[data-scene=service]')
    page.fill('#svc-date','2026-12-13')
    assert page.is_visible('#svc-prayer-view')
    capture(page,'.svc-card','prayer-default')
    page.evaluate("window.pageCount=2;window.available=['D:/show.pptx']")
    page.evaluate("""handlers['tauri://drag-drop']({payload:{paths:[
      'D:/20261213敬拜现场final.pptx','D:/20261213敬拜现场final(1).pptx','D:/20261213敬拜字幕.pptx',
      'D:/261213家事报告主日.pdf','D:/261212安息日敬拜.ppt','D:/证道.pptx','D:/证道新版.pptx','D:/使徒信经和欢迎新人.pptx'
    ]}})""")
    page.wait_for_selector('#svc-batch')
    assert page.locator('#svc-batch select').evaluate_all('els=>els.map(e=>e.value)')==['worship','','','notice','','','','creed']
    capture(page,'#svc-batch','weekly-batch')
    page.click('#svc-batch [data-close]')
    page.evaluate("window.picked=['songs.pptx','D:/show.pptx']")
    page.click('#svc-smart')
    page.locator('#svc-batch select').nth(0).select_option('worship')
    page.locator('#svc-batch select').nth(1).select_option('sermon')
    page.click('#svc-batch [data-apply]')
    page.wait_for_selector('[data-clear=sermon]:enabled')
    assert page.locator('#svc-list [data-clear]:enabled').count()==2
    page.click('#svc-proof-open')
    page.wait_for_selector('#svc-proof .proof-slide > div > *')
    page.locator('#svc-proof .proof-left button').last.click()
    assert '奇异恩典何等甘甜' in page.inner_text('#svc-proof pre')
    page.click('#svc-proof summary')
    assert '奇异恩典何等甘甜' in page.inner_text('#svc-proof details div')
    capture(page,'#svc-proof','weekly-proof')
    page.click('#svc-proof header button')
    page.reload()
    page.wait_for_function("window.__spMainReady")
    page.evaluate("window.pageCount=2;window.available=['D:/show.pptx']")
    page.click('.tab[data-module=program]')
    page.click('#service-new')
    page.click('#svc-restore')
    assert page.locator('#svc-list [data-clear]:enabled').count()==2
    assert page.is_visible('#svc-proof-open')
    assert page.input_value('#svc-date')=='2026-12-13'
    assert page.locator('[data-import=welcome]').count()==0
    for key in ['worship','creed','sermon','offering','notice','prayer']:
        page.evaluate("p=>window.picked=[p]",'songs.pptx' if key=='worship' else 'D:/show.pptx')
        page.click('[data-import='+key+']')
        page.wait_for_selector('[data-key='+key+'] [data-clear]:enabled')
    page.wait_for_function("document.querySelector('#svc-info').textContent.includes('文件检查通过')")
    assert '5 / 5' in page.inner_text('#svc-progress')
    assert page.is_disabled('#svc-filter')
    page.click('#service-modal [data-role=cancel]')
    page.click('#service-new')
    assert page.is_visible('#svc-restore')
    capture(page,'.svc-card','service-resume')
    assert page.locator('#svc-list [data-clear]:enabled').count()==0
    page.click('#svc-restore')
    assert page.input_value('#svc-date')=='2026-12-13'
    assert page.locator('#svc-list [data-clear]:enabled').count()==6
    page.select_option('#svc-kind','sabbath')
    assert page.locator('#svc-list [data-clear]:enabled').count()==0,'主日文件串到安息日'
    page.fill('#svc-date','2026-12-13')
    page.locator('#svc-date').blur()
    assert '星期六' in page.inner_text('#svc-date-warning')
    page.evaluate("window.picked=['D:/show.pptx']")
    page.click('[data-import=sermon]')
    page.wait_for_selector('[data-clear=sermon]:enabled')
    page.select_option('#svc-kind','sunday')
    assert page.input_value('#svc-date')=='2026-12-13'
    assert page.locator('#svc-list [data-clear]:enabled').count()==6
    page.wait_for_function("document.querySelector('#svc-info').textContent.includes('文件检查通过')")
    capture(page,'.svc-card','service')
    size=page.viewport_size
    page.set_viewport_size({'width':960,'height':580})
    page.locator('.svc-body').evaluate('el=>el.scrollTop=el.scrollHeight')
    assert page.evaluate("""() => ['.svc-card header','#svc-save'].every(s=>{
        const r=document.querySelector(s).getBoundingClientRect();
        return r.top>=0 && r.bottom<=innerHeight;
    })""")
    capture(page,'.svc-card','service-small-edit')
    page.set_viewport_size(size)
    page.evaluate("""() => {
        window.originalSongs = localStorage['sp.lyrics.songs'];
        window.originalCurrent = localStorage['sp.lyrics.current'];
        const set = Storage.prototype.setItem;
        Storage.prototype.setItem = function(key,value) {
            if (key === window.failKey) {
                window.failedWriteKey = key;
                throw new DOMException('quota','QuotaExceededError');
            }
            return set.call(this,key,value);
        };
    }""")
    for key in ['sp.lyrics.songs','sp.program.events']:
        page.evaluate("k=>window.failKey=k",key)
        page.click('#svc-save')
        # 两轮错误提示都含“空间不足”，要等本轮写入失败并完成回滚才可撤销故障。
        page.wait_for_function("""key => window.failedWriteKey === key &&
            document.querySelector('#svc-save:enabled') &&
            document.querySelector('#svc-info').textContent.includes('空间不足')""", arg=key)
        assert page.evaluate("localStorage['sp.lyrics.songs']===originalSongs && localStorage['sp.lyrics.current']===originalCurrent")
        assert page.evaluate("JSON.parse(localStorage['sp.program.events']).length===1")
    page.evaluate("window.failKey=null")
    page.click('#svc-save')
    page.wait_for_selector('#service-edit')
    get_events=lambda: page.evaluate("JSON.parse(localStorage['sp.program.events'])")
    original=get_events()[-1]
    assert page.evaluate("JSON.parse(localStorage['sp.lyrics.songs']).length===JSON.parse(originalSongs).length+1")
    assert page.evaluate("localStorage['sp.lyrics.current']===originalCurrent")
    assert original['items'][0]['type']=='lyrics' and original['items'][0]['songId']
    page.click('#service-check')
    page.locator('#preshow article').filter(has_text='主控同步未启用').wait_for()
    assert '聚会流程齐全' in page.inner_text('#preshow') and '页序连续' in page.inner_text('#preshow')
    page.click('#preshow [data-warm]')
    page.locator('#preshow article').filter(has_text='素材预加载完成').wait_for()
    assert '文稿 2 页' in page.inner_text('#preshow')
    assert page.evaluate("async()=>!(await import('/js/program.js')).programActiveItem()")
    page.click('#preshow [data-close]')
    page.click('#service-sync')
    page.select_option('#lan-role','master')
    page.click('#btn-lan-master-toggle')
    page.click('#btn-settings-close')
    page.wait_for_function("document.querySelector('#service-sync').textContent.includes('等待从机')")
    page.evaluate("window.handlers['lan-sync:clients']({payload:1})")
    page.wait_for_selector('#service-sync.attention')
    assert '0/1' in page.inner_text('#service-sync')
    page.evaluate("""() => {
      const mode=document.querySelector('#lshow-mode');
      mode.value='page';
      mode.dispatchEvent(new Event('change'));
    }""")
    page.click('[data-part=worship]')
    page.wait_for_selector('[data-part=worship].current')
    page.wait_for_function("window.lanFrame?.payload?.kind==='lyricshow'")
    page.select_option('#room-mode','prepare')
    assert '必备环节' in page.inner_text('#room-prep-summary')
    assert page.is_disabled('#pg-standby-mode') and page.inner_text('#pg-standby-mode')=='单击预选'
    before_prepare=page.evaluate('JSON.stringify(lanFrame.payload)')
    page.locator('#pg-items .pg-item').nth(1).click()
    page.wait_for_selector('#pg-standby:visible')
    assert page.evaluate('JSON.stringify(lanFrame.payload)')==before_prepare
    page.click('#pg-standby-cancel')
    capture(page,'#panel-program','weekly-prepare')
    page.click('#room-check')
    page.locator('#preshow article').filter(has_text='素材预加载完成').wait_for()
    page.click('#preshow [data-close]')
    page.click('#room-go')
    assert not page.is_disabled('#pg-standby-mode')
    assert page.is_visible('#room-board') and not page.is_visible('#pg-toolbar')
    assert page.locator('body.live-locked').count()==1
    page.click('#room-board button:nth-child(2)')
    page.wait_for_function("lanFrame.payload.active>0")
    capture(page,'#panel-program','weekly-live')
    page.evaluate('window.originalLyric=JSON.stringify(lanFrame.payload)')
    page.click('[data-part=sermon]',modifiers=['Alt'])
    page.click('#pg-standby-locate')
    assert page.is_visible('#room-review')
    assert page.is_hidden('#pg-standby-mode')
    assert page.locator('#room-board[data-part=sermon] button').count()==2
    page.locator('#room-board button').nth(1).click()
    page.wait_for_selector('#room-board button:nth-child(2).queued')
    assert page.evaluate("JSON.stringify(lanFrame.payload)===originalLyric")
    capture(page,'#panel-program','room-review')
    page.click('#room-review button')
    assert page.is_visible('#pg-standby-mode')
    assert page.is_visible('#room-board[data-part=worship]')
    assert page.is_visible('#pg-standby')
    page.click('#pg-standby-cancel')
    # 模拟首次加载较慢，确保初始化不会把已输入的出处改回默认经文。
    pending_bible = []
    page.route('**/data/bible-cuv.json', pending_bible.append, times=1)
    page.click('#room-reading')
    page.fill('#bible-quick-input','创世记 4:8-26')
    assert pending_bible, '未拦截到首次译本加载'
    serve(pending_bible.pop())
    page.wait_for_function("document.querySelector('#bible-quick-preview .out-bible-heading')?.textContent==='创世记 4:8-26'")
    page.click('#bible-quick-project')
    page.wait_for_function("lanFrame.payload.kind==='bible'")
    assert page.is_hidden('#preview-next')
    assert '临时经文' in page.inner_text('#room-interrupt')
    page.click('#pg-next')
    page.wait_for_function("lanFrame.payload.pageIndex===2")
    assert '2/' in page.inner_text('#room-interrupt')
    page.evaluate("handlers['remote:cmd']({payload:{name:'prev'}})")
    page.wait_for_function("lanFrame.payload.pageIndex===1")
    page.click('#room-next')
    page.wait_for_function("lanFrame.payload.pageIndex===2")
    capture(page,'#panel-program','room-reading')
    page.keyboard.press('PageUp')
    page.wait_for_function("lanFrame.payload.pageIndex===1")
    page.keyboard.down('PageDown')
    page.keyboard.down('PageDown')
    page.keyboard.up('PageDown')
    assert page.evaluate("lanFrame.payload.pageIndex===2")
    page.locator('#room-return').dblclick()
    page.wait_for_function("JSON.stringify(lanFrame.payload)===originalLyric")
    check_temporary_song(page)
    page.click('#room-song-open')
    page.locator('#room-song section button').filter(has_text='奇异恩典').first.click()
    capture(page,'#room-song','stage-song')
    page.locator('#room-song section button').filter(has_text='测试').first.click()
    assert page.evaluate("JSON.stringify(lanFrame.payload)===originalLyric")
    assert page.is_enabled('#room-song-play')
    page.locator('#room-song-play').dblclick()
    page.wait_for_function("lanFrame.payload.songId==='a'")
    assert '临时诗歌' in page.inner_text('#room-interrupt')
    page.click('#room-return')
    page.wait_for_function("JSON.stringify(lanFrame.payload)===originalLyric")
    page.click('#room-bg')
    page.wait_for_function("lanFrame.payload.kind==='blank'")
    assert page.is_disabled('#pg-next') and page.is_disabled('#room-next')
    page.evaluate("handlers['remote:cmd']({payload:{name:'next'}})")
    page.keyboard.press('g')
    assert page.evaluate("lanFrame.payload.kind==='blank'")
    frame=page.evaluate('lanFrame.seq')
    page.click('#room-bg-cfg')
    page.fill('#room-bg-title','欢迎新人')
    page.click('#room-bg-dialog [data-act=save]')
    assert page.evaluate("JSON.parse(localStorage['sp.stage.emergencyBg']).title")== '欢迎新人'
    assert page.evaluate('lanFrame.seq')==frame
    page.click('#room-bg')
    page.wait_for_function("lanFrame.payload.title==='欢迎新人'")
    page.click('#room-return')
    page.wait_for_function("JSON.stringify(lanFrame.payload)===originalLyric")
    page.click('[data-part=sermon]')
    page.wait_for_selector('[data-part=sermon].current')
    page.click('#room-return')
    page.wait_for_selector('[data-part=worship].current')
    page.wait_for_function("JSON.stringify(lanFrame.payload)===originalLyric")
    oldseq=page.evaluate('lanFrame.seq')
    page.click('#room-resend')
    page.wait_for_function('n=>lanFrame.seq>n',arg=oldseq)
    page.evaluate("document.getElementById('btn-lan-clear-sub').click()")
    page.click('#room-resend')
    page.wait_for_function('lanFrame.cleared===true')
    assert page.evaluate('JSON.stringify(lanFrame.payload)===originalLyric')
    page.evaluate("document.getElementById('btn-lan-clear-sub').click()")
    page.click('#btn-black')
    page.click('#room-normal')
    page.wait_for_selector('#room-normal',state='hidden')
    assert page.evaluate("async()=>!(await import('/js/output-main.js')).isOutputBlack()")
    page.select_option('#room-mode','manage')
    assert not page.locator('body.live-locked').count()
    page.click('[data-part=worship]')
    page.wait_for_function('lanFrame.payload.active===0')
    print('Weekly import, persistent drafts, preloading, live room, interruption recovery and resend PASS',flush=True)
    page.evaluate("""() => {
      window.sendReport=(state,client=1,seq=lanFrame.seq)=>handlers['lan-sync:caption']({payload:{client,report:state && {
        seq,state,open:true,layout:'pair',section:'verse',lines:['第一句　　第二句','第三句　　第四句'],
        color:'#ffe45e',scale:1,font:'fzchs',spacing:0,bottom:4.5,boxed:false
      }}});
      sendReport('live');
    }""")
    page.wait_for_selector('#lan-return-stage .lshow-sline')
    assert page.locator('#lan-return-stage .lshow-sline').count()==2
    assert '跟随中' in page.inner_text('#lan-return-state')
    assert '1/1' in page.inner_text('#service-sync')
    page.evaluate("""() => {
      window.realNow=Date.now;
      Date.now=()=>realNow()+14000;
    }""")
    page.wait_for_function("document.querySelector('#lan-return-state').textContent.includes('回传超时')")
    assert '0/1' in page.inner_text('#service-sync')
    assert not page.is_visible('#lan-return-stage')
    page.evaluate("Date.now=realNow;sendReport('live')")
    page.wait_for_selector('#lan-return-stage .lshow-sline')
    page.click('#service-check')
    page.locator('#preshow article').filter(has_text='1 台已跟随并打开输出窗').wait_for()
    page.click('#preshow [data-close]')
    page.evaluate("handlers['lan-sync:clients']({payload:2});sendReport('paused',2)")
    page.select_option('#lan-return-peer','2')
    assert '1/2' in page.inner_text('#service-sync')
    assert '暂停跟随' in page.inner_text('#lan-return-state') and not page.is_visible('#lan-return-stage')
    page.evaluate("sendReport(null,2);handlers['lan-sync:clients']({payload:1})")
    page.wait_for_selector('#lan-return-stage .lshow-sline')
    seq=page.evaluate('lanFrame.seq')
    page.keyboard.press('PageDown')
    page.wait_for_function("window.lanFrame?.payload?.active>0")
    page.evaluate("old=>sendReport('live',1,old)",seq)
    assert '等待当前页' in page.inner_text('#lan-return-state') and not page.is_visible('#lan-return-stage')
    check_caption_round_trip(page)
    page.wait_for_selector('#lan-return-stage .lshow-sline')
    page.evaluate("window.handlers['lan-sync:clients']({payload:0})")
    assert not page.is_visible('#lan-return-stage')
    page.wait_for_function("document.querySelector('#service-sync').textContent.includes('等待从机')")
    page.fill('#pg-search','前我失丧 今被寻回')
    assert page.locator('#pg-items .pg-item:visible').count()==1
    page.fill('#pg-search','证 道')
    assert page.locator('#pg-items .pg-item:visible').count()==2
    capture(page,'#panel-program','service-search')
    page.keyboard.press('Alt+Enter')
    page.wait_for_selector('[data-part=sermon].is-standby')
    assert page.is_visible('[data-part=worship].current')
    assert page.evaluate("lanFrame.payload.kind==='lyricshow'")
    page.keyboard.press('Escape')
    assert not page.is_visible('#pg-standby')
    page.click('[data-part=sermon]',modifiers=['Alt'])
    page.wait_for_selector('[data-part=sermon].is-standby')
    assert page.is_visible('[data-part=worship].current')
    capture(page,'#panel-program','service-preselect')
    page.set_viewport_size({'width':960,'height':580})
    capture(page,'#panel-program','service-compact')
    assert page.locator('.svc-steps button').evaluate_all("""els=>
        new Set(els.map(e=>e.offsetTop)).size===1 && els.every(e=>e.scrollWidth<=e.clientWidth+1)""")
    page.set_viewport_size(size)
    page.keyboard.press('Escape')
    assert not page.is_visible('[data-part=sermon].is-standby')
    page.click('[data-part=sermon]')
    page.wait_for_selector('[data-part=sermon].current')
    page.wait_for_function("window.lanFrame?.payload?.kind==='ppt'")
    capture(page,'#panel-program','service-live')
    page.evaluate("document.activeElement.blur()")
    def check(index):
        page.wait_for_function("async i=> (await import('/js/program.js')).programActiveItem()?.page===i",arg=index)
        assert page.locator('[data-part=sermon].current').count()==1
    check(0)
    assert '证道 1/2' in page.inner_text('#service-progress')
    assert not page.is_visible('#service-continue')
    page.evaluate("handlers['output:key']({payload:{key:'PageDown',repeat:true}})")
    page.evaluate("document.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',repeat:true,bubbles:true}))")
    page.wait_for_timeout(120)
    check(0)
    page.keyboard.press('PageUp')
    page.wait_for_timeout(180)
    check(0)
    page.evaluate("""() => {
      for (const key of ['PageDown','PageUp']) {
        document.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true,cancelable:true}));
      }
    }""")
    check(1)
    page.keyboard.press('PageDown')
    page.wait_for_timeout(180)
    check(1)
    assert '证道末页' in page.inner_text('#pg-now')
    assert '末页锁定' in page.inner_text('#service-progress') and '乐意奉献' in page.inner_text('#service-progress')
    assert not page.is_visible('#preview-next')
    assert page.evaluate("async()=> (await import('/js/program.js')).programNeighbors().next===null")
    page.click('#service-edit')
    page.click('[data-clear=sermon]')
    page.click('#svc-save')
    page.wait_for_function("document.querySelector('#svc-info').textContent.includes('正在播放')")
    page.click('#service-modal [data-role=cancel]')
    page.click('#service-edit')
    assert page.is_visible('#svc-restore')
    assert '已添加' in page.inner_text('[data-key=sermon]')
    page.click('#svc-discard')
    page.keyboard.press('Escape')
    page.wait_for_selector('#service-modal',state='detached')
    page.click('#service-edit')
    assert not page.is_visible('#svc-restore')
    page.click('#service-modal [data-role=cancel]')
    page.click('#service-continue')
    page.wait_for_selector('[data-part=offering].current')
    page.click('#service-new')
    page.select_option('#svc-kind','sabbath')
    assert page.is_visible('#svc-restore')
    page.click('#svc-restore')
    assert page.locator('#svc-list [data-clear]:enabled').count()==1
    page.click('[data-clear=sermon]')
    page.fill('#svc-date','2026-12-19')
    page.locator('#svc-date').blur()
    assert page.locator('#svc-list [data-clear]:enabled').count()==0
    page.select_option('#svc-kind','sunday')
    page.evaluate("window.available=[]")
    page.fill('#svc-date','2026-12-20')
    page.locator('#svc-date').blur()
    page.wait_for_function("document.querySelector('#svc-info').textContent.includes('文件缺失')")
    assert '文件缺失' in page.inner_text('[data-key=creed]')
    assert '文件缺失' not in page.inner_text('[data-key=sermon]')
    assert page.locator('.svc-row.todo').count()==6
    assert '2026-12-13' in page.inner_text('#svc-notice')
    page.evaluate("window.available=['D:/show.pptx']")
    page.click('#svc-save')
    page.wait_for_selector('#service-modal',state='detached')
    second=get_events()[-1]
    assert second['service']['noticeReviewed'] is False
    assert [i['servicePart'] for i in second['items']]==[key for key in ['creed','offering','notice','prayer'] for _ in range(2)]
    page.click('#service-check')
    page.locator('#preshow article').filter(has_text='聚会流程待补充').locator('button').click()
    assert page.get_attribute('#svc-filter','aria-pressed')=='true'
    assert '3 / 5' in page.inner_text('#svc-progress')
    assert page.locator('.svc-row:visible').evaluate_all('els=>els.map(e=>e.dataset.key)')==['worship','sermon','notice']
    capture(page,'.svc-card','service-pending')
    page.click('#svc-review')
    assert page.locator('.svc-row:visible').count()==2
    page.click('#svc-filter')
    assert page.locator('.svc-row:visible').count()==6
    assert page.inner_text('#svc-review')=='撤销确认'
    page.click('#svc-review')
    page.click('#service-modal [data-role=cancel]')
    page.click('#service-check')
    page.locator('#preshow article').filter(has_text='上次通知待确认').locator('button').click()
    page.click('#svc-review')
    assert '已确认' in page.inner_text('#svc-notice')
    capture(page,'.svc-card','service-notice')
    assert page.locator('#svc-review:focus').count()==1
    page.keyboard.press('Control+Enter')
    page.wait_for_selector('#service-modal',state='detached')
    assert get_events()[-1]['service']['noticeReviewed'] is True
    page.click('#service-check')
    page.locator('#preshow article').filter(has_text='已确认沿用通知').wait_for()
    page.click('#preshow [data-close]')
    page.click('#service-new')
    page.fill('#svc-date','2026-12-27')
    page.locator('#svc-date').blur()
    assert page.locator('#svc-history option').count()>=3
    page.select_option('#svc-history',original['id'])
    assert original['name'] in page.inner_text('#svc-source')
    assert page.locator('[data-clear=worship]').is_disabled() and page.locator('[data-clear=sermon]').is_disabled()
    page.select_option('#svc-history','')
    assert '2026-12-13' in page.inner_text('#svc-notice') and '确认沿用'==page.inner_text('#svc-review')
    page.click('#service-modal [data-role=cancel]')
    page.click('#service-edit')
    page.click('[data-clear=notice]')
    page.keyboard.press('Escape')
    page.wait_for_selector('#service-modal',state='detached')
    assert len(get_events()[-1]['items'])==8
    page.click('#service-edit')
    page.click('#svc-restore')
    assert '本次跳过' in page.inner_text('[data-key=notice]')
    assert page.locator('.svc-card:focus').count()==1
    page.click('#svc-save')
    page.wait_for_selector('#service-modal',state='detached')
    old = get_events()[-2]
    assert 'noticeFrom' not in get_events()[-1]['service']
    assert len(get_events()[-1]['items'])==6
    for event in [old, original]:
        for item in event['items']:
            item.pop('_walkSec',None)
            item.pop('_startedAt',None)
    assert old==original
    assert all('_startedAt' not in i and '_walkSec' not in i for i in second['items'])
    page.click('[data-scene=activity]')
    assert not page.is_visible('#service-strip')
    page.click('[data-scene=service]')
    assert page.is_visible('#service-strip')
    page.reload()
    page.wait_for_selector('#service-edit')
    assert page.locator('#program-events .file-item').count()==2
    page.click('#service-edit')
    page.evaluate("window.picked=['songs.pptx']")
    page.click('[data-import=notice]')
    page.click('#svc-save')
    page.wait_for_selector('#service-modal',state='detached')
    updated=get_events()[-1]['items']
    assert [i['path'] for i in updated if i['servicePart']=='notice']==['songs.pptx']*2
    assert all(i['path']=='D:/show.pptx' for i in updated if i['servicePart']!='notice')
    page.click('#service-edit')
    page.click('#svc-prayer-reset')
    assert page.is_visible('#svc-prayer-view')
    page.click('#svc-save')
    page.wait_for_selector('#service-modal',state='detached')
    page.reload()
    page.wait_for_selector('#service-edit')
    prayer=[i for i in get_events()[-1]['items'] if i['servicePart']=='prayer']
    assert len(prayer)==1 and prayer[0]['blankKind']=='prayer'
    page.evaluate("window.pageCount=2;window.available=['D:/show.pptx','songs.pptx']")
    page.click('#service-new')
    page.fill('#svc-date','2026-12-20')
    page.locator('#svc-date').blur()
    page.fill('#svc-session','')
    page.click('#svc-save')
    page.wait_for_function("document.querySelector('#svc-info').textContent.includes('已有')")
    assert len(get_events())==3
    page.click('#service-modal [data-role=cancel]')
    page.evaluate("""async () => {
        window.pageCount=0;
        const {getPageCount}=await import('/js/ppt.js');
        try { await getPageCount('D:/show.pptx'); }
        catch (err) { if(err.message.includes('未读取到幻灯片')) return; throw err; }
        throw Error('empty preview was cached');
    }""")
    page.evaluate("window.pageCount=2;window.available=['D:/show.pptx','songs.pptx']")
    page.click('#program-events .file-item:first-child')
    page.wait_for_selector('#program-events .file-item:first-child.active')
    page.click('[data-part=sermon]')
    page.wait_for_selector('[data-part=sermon].current')
    page.keyboard.press('PageDown')
    check(1)
    for song_id in ['a','b']:
        page.evaluate("""async id=>{
            const lyrics=await import('/js/lyrics-show.js');
            lyrics.lyricsSelectSong(id);
            document.querySelector('#lshow-to-program').click();
        }""",song_id)
        page.click('.pg-pick-btn.is-cur')
    responses=[i for i in get_events()[1]['items'] if i.get('responseGroup')]
    assert list(dict.fromkeys(i['songId'] for i in responses))==['a','b'],responses
    assert '回应诗歌' in page.inner_text('#service-progress')
    page.keyboard.press('PageDown')
    check(1)
    page.click('#pg-standby-mode')
    assert '预选' in page.inner_text('#service-continue')
    page.click('#service-continue')
    check(1)
    page.click('#pg-standby-take')
    page.wait_for_function("async id=>(await import('/js/program.js')).programActiveItem()?.id===id",arg=responses[0]['id'])
    assert '回应诗歌' in page.inner_text('#service-progress')
    print('Separate drafts, notice review, sermon response order and standby transfer PASS',flush=True)
    print('service flow PASS')

def check_import_feedback(page):
    page.evaluate("localStorage.clear()")
    page.reload()
    page.wait_for_function("window.__spMainReady")
    find=page.locator
    page.evaluate("""() => {
      const core=window.__TAURI__.core, invoke=core.invoke;
      window.copies=0;
      window.picked=['D:/show.pptx'];
      core.invoke=async (cmd,args)=>{
        if(cmd==='import_media'){
          window.copies++;
          if(args.path==='bad.mp3') throw Error('模拟复制失败');
          if(['first.mp3','E:/show.pptx'].includes(args.path)) return args.path;
          return new Promise(resolve=>window.finishCopy=()=>resolve(args.path));
        }
        if(cmd==='parse_pptx' && args.path==='E:/show.pptx')
          return new Promise(resolve=>window.finishReplacement=()=>resolve({slides:[{text_boxes:[]}]}));
        if(cmd==='parse_pptx' && args.path==='D:/show.pptx')
          return new Promise(resolve=>window.finishParse=()=>resolve({slides:[{text_boxes:[]}]}));
        if(cmd==='songdb_search' && !args.query)
          return new Promise(resolve=>window.finishInitial=()=>resolve([{id:1,name:'旧结果'}]));
        if(cmd==='songdb_search' && args.query==='慢查询')
          return new Promise(resolve=>window.finishSlow=()=>resolve([{id:3,name:'慢结果'}]));
        if(cmd==='search_song_scores' && args.keyword==='慢查询') return [{title:'先返回的歌谱'}];
        return invoke(cmd,args);
      };
    }""")
    find('.tab[data-module=ppt]').click()
    find('#btn-import').click()
    page.wait_for_function("typeof finishCopy==='function'")
    wait=find('#import-wait[open]')
    assert wait.is_visible() and 'show.pptx' in wait.inner_text()
    assert wait.evaluate("d=>d.getAnimations({subtree:true}).some(a=>a.playState==='running')")
    page.keyboard.press('Escape')
    page.evaluate("handlers['tauri://drag-drop']({payload:{paths:['repeat.pptx']}})")
    assert wait.is_visible() and page.evaluate('copies')==1
    page.evaluate("finishCopy()")
    page.wait_for_function("typeof finishParse==='function'")
    assert '解析' in wait.inner_text()
    capture(page,'#import-wait','import-progress')
    page.evaluate('finishParse()')
    wait.wait_for(state='detached')
    find('#ppt-docs .file-item.active').wait_for()
    find('.tab[data-module=audio]').click()
    page.evaluate("handlers['tauri://drag-drop']({payload:{paths:['bad.mp3']}})")
    page.wait_for_function('copies===2 && !document.querySelector("#import-wait")')
    page.evaluate("handlers['tauri://drag-drop']({payload:{paths:['first.mp3','second.mp3']}})")
    page.wait_for_function('copies===4')
    assert '2 / 2' in wait.inner_text() and 'second.mp3' in wait.inner_text()
    page.evaluate('finishCopy()')
    wait.wait_for(state='detached')
    find('.tab[data-module=ppt]').click()
    page.evaluate("window.picked=['E:/show.pptx']")
    find('#btn-import').click()
    confirm=page.get_by_role('button',name='覆盖替换',exact=True)
    confirm.wait_for()
    assert not wait.is_visible()
    page.evaluate("handlers['tauri://drag-drop']({payload:{paths:['repeat.pptx']}})")
    confirm.click()
    page.wait_for_function("typeof finishReplacement==='function'")
    assert wait.is_visible() and page.evaluate('copies')==5
    page.evaluate('finishReplacement()')
    wait.wait_for(state='detached')
    find('#ppt-docs [title="E:/show.pptx"]').wait_for()
    find('.tab[data-module=lyrics]').click()
    find('#lyrics-score').click()
    page.wait_for_function("typeof finishInitial==='function'")
    q=find('#score-q')
    assert q.is_enabled()
    q.fill('慢查询')
    q.press('Enter')
    find('#score-results').get_by_text('先返回的歌谱').wait_for()
    q.fill('测试')
    q.press('Enter')
    find('.score-hit.is-songdb').wait_for()
    page.evaluate("finishInitial();finishSlow()")
    assert '测试离线歌' in find('#score-results').inner_text()
    assert '旧结果' not in find('#score-results').inner_text() and '慢结果' not in find('#score-results').inner_text()
    q.press('Escape')
    q.wait_for(state='detached')
    print("Import progress, duplicate drop, copy retry, replacement and concurrent search PASS")
    check_lyrics_search_recovery(page)
    check_moved_folder(page)
    check_lyric_background(page)


def check_lyric_background(page):
    page.evaluate("localStorage.clear(); sessionStorage.clear()")
    page.reload()
    page.wait_for_function("window.__spMainReady")
    find=page.locator
    find('.tab[data-module="program"]').click()
    page.evaluate("""() => {
      const items = [0,1].map(i=>({id:'l'+i,type:'lyrics',name:'诗歌',songId:'a',sectionIndex:i}));
      const events = ['first','other'].map(id=>({id,name:id,items}));
      localStorage.setItem('sp.program.events',JSON.stringify(events));
      localStorage.setItem('sp.program.current',JSON.stringify('first'));
      window.available=window.picked=['D:/test.jpg'];
      document.dispatchEvent(new CustomEvent('sp:program-changed',{detail:{source:'storage'}}));
    }""")
    # 正常选场后再比较保存结果，避免把条目补齐默认字段当作串场。
    page.evaluate("async()=> (await import('/js/program.js')).programSelectEvent('first')")
    state=lambda: page.evaluate("JSON.parse(localStorage.getItem('sp.program.events'))")
    output=lambda: page.evaluate("async()=> (await import('/js/output-main.js')).getCurrentOutput()")
    songs=page.evaluate("localStorage.getItem('sp.lyrics.songs')")
    before=state()
    def repair():
        find('#pg-preshow-check-quick').click()
        find('#preshow [data-find]').click()
        find('#preshow').get_by_text('含本场歌词背景',exact=False).wait_for()
        find('#preshow [data-apply]').click()
        find('#preshow').get_by_text('已更新 2 处',exact=False).wait_for()
        assert not find('#preshow [data-find]').is_visible()
        find('#preshow [data-close]').click()
    repair()
    assert state()[1]==before[1]
    assert all(it['bg']['image']=='D:/test.jpg' for it in state()[0]['items'])
    find('#sp-undo-bar .undo-btn').click()
    assert state()==before
    repair()
    page.reload()
    page.wait_for_function("window.__spMainReady")
    find('.tab[data-module="program"]').click()
    find('#pg-go').click()
    page.wait_for_function("async()=> (await import('/js/output-main.js')).getCurrentOutput()?.kind==='lyricshow'")
    assert output()['bg']['image']=='D:/test.jpg'
    page.evaluate("async()=> (await import('/js/lyrics-show.js')).lyricsJumpSection(1)")
    assert output()['bg']['image']=='D:/test.jpg'
    assert page.evaluate("localStorage.getItem('sp.lyrics.songs')")==songs
    assert 'relinkedFrom' not in output()['bg']
    result=page.evaluate("""async()=> {
      const {exportShowPackToPath,importShowPackFromPath}=await import('/js/program-io.js');
      const {getCurrentProgramEvent}=await import('/js/program.js');
      const {playLyricsItem}=await import('/js/lyrics-show.js');
      const {claimOutputSeq,getCurrentOutput}=await import('/js/output-main.js');
      const api=window.__TAURI__.core, invoke=api.invoke;
      let packed,checked;
      api.invoke=async(cmd,args)=>{
        if(cmd==='show_pack_export') {packed=structuredClone(args.event);return 'ok';}
        if(cmd==='show_pack_import') {
          const event=structuredClone(packed);
          for(const it of event.items) it.bg.image='E:/media/0001_test.jpg';
          return {event,importedFiles:1};
        }
        if(cmd==='existing_files'){checked=args.paths;return checked;}
        return invoke(cmd,args);
      };
      try {
        await exportShowPackToPath(getCurrentProgramEvent(),'demo.spshow');
        let id=0;
        const imported=await importShowPackFromPath('demo.spshow',()=>String(++id));
        playLyricsItem(imported.items[0],claimOutputSeq());
        return {packed:packed.items[0].bg,checked,image:getCurrentOutput().bg.image};
      } finally { api.invoke=invoke; }
    }""")
    assert result['packed']['image']=='D:/test.jpg' and 'relinkedFrom' not in result['packed']
    assert result['checked']==['E:/media/0001_test.jpg'] and result['image']==result['checked'][0]
    page.evaluate("""async()=> {
      const {playLyricsItem}=await import('/js/lyrics-show.js');
      const {claimOutputSeq}=await import('/js/output-main.js');
      playLyricsItem(JSON.parse(localStorage.getItem('sp.program.events'))[1].items[0],claimOutputSeq());
    }""")
    assert output()['bg']['image']=='test.jpg'
    page.evaluate("""async()=> {
      const {getCurrentProgramEvent}=await import('/js/program.js');
      const {playLyricsItem}=await import('/js/lyrics-show.js');
      const {claimOutputSeq}=await import('/js/output-main.js');
      playLyricsItem(getCurrentProgramEvent().items[0],claimOutputSeq());
    }""")
    find('.tab[data-module="lyrics"]').click()
    find('#lshow-chroma-toggle').click()
    page.wait_for_function("JSON.parse(localStorage.getItem('sp.program.events'))[0].items[0].bg.mode==='chroma'")
    assert output()['bg']['mode']=='chroma'
    find('#lshow-chroma-toggle').click()
    page.wait_for_function("JSON.parse(localStorage.getItem('sp.program.events'))[0].items[0].bg.mode==='image'")
    assert output()['bg']['image']=='D:/test.jpg'
    assert state()[1]['items'][0]['bg']['image']=='test.jpg'
    print('Per-show lyric background, undo, reload, navigation and isolation PASS',flush=True)
    await_imports = page.evaluate("""async()=> {
      const {importEvent}=await import('/js/program-io.js');
      const api=window.__TAURI__.core, invoke=api.invoke;
      const event={name:'换机',lobby:{bgImage:'X:/大厅.jpg'},items:[
        {type:'lyrics',songId:'a',text:'测试',bg:{mode:'image',image:'unused.jpg'}},
        {type:'lyrics',songId:'a',text:'另一段'},
        {type:'lyrics',text:'远程图',bg:{mode:'image',image:'https://example.invalid/art.png'}},
        {type:'audio',path:'D:/music.mp3'}
      ]};
      let checked,failed=false,id=0;
      api.invoke=async(cmd,args)=>{
        if(cmd==='pick_files') return ['demo.json'];
        if(cmd==='read_show_file') return JSON.stringify({format:'stageplayer-show',event});
        if(cmd==='existing_files'){
          checked=args.paths;
          if(failed) throw Error('模拟移动硬盘断开');
          return ['D:/music.mp3'];
        }
        return invoke(cmd,args);
      };
      try {
        const check=async()=>{
          const ev=await importEvent(()=>String(++id));
          return [ev.items.length, document.querySelector('#sp-toast-box .sp-notice:last-child').textContent];
        };
        const missing=await check();
        failed=true;
        const interrupted=await check();
        return {checked,missing,interrupted};
      } finally { api.invoke=invoke; }
    }""")
    assert sorted(await_imports['checked'])==sorted(['X:/大厅.jpg','test.jpg','D:/music.mp3'])
    assert await_imports['missing'][0]==4 and '缺少 2 个文件' in await_imports['missing'][1]
    assert await_imports['interrupted'][0]==4 and '素材检查未完成' in await_imports['interrupted'][1]
    print('JSON import, deduplicated media and interrupted checks PASS',flush=True)


def check_moved_folder(page):
    page.evaluate("localStorage.clear()")
    page.reload()
    page.wait_for_function("window.__spMainReady")
    find = page.locator
    find('.tab[data-module="program"]').click()
    page.evaluate("""() => {
      const items = [
        {id:'p',type:'ppt',name:'证道',path:'X:/old/show.pptx',page:0,pages:2},
        {id:'a',type:'audio',name:'奉献',path:'X:/old/music.mp3'},
        {id:'b',type:'image',name:'欢迎',path:'X:/old/0123456789abcdef_欢迎.png'},
        {id:'c',type:'image',name:'其他',path:'X:/other/结束.png'}
      ];
      localStorage.setItem('sp.program.events',JSON.stringify([{id:'m',name:'聚会',items}]));
      localStorage.setItem('sp.program.current',JSON.stringify('m'));
      window.available=['D:/show.pptx','D:/music.mp3','D:/欢迎.png','D:/结束.png'];
      window.pageCount=1;
      window.picked=['D:/music.mp3'];
      document.dispatchEvent(new CustomEvent('sp:program-changed',{detail:{source:'storage'}}));
    }""")
    paths = lambda: page.evaluate("JSON.parse(localStorage.getItem('sp.program.events'))[0].items.map(it=>it.path)")
    old = paths()
    find('#pg-preshow-check-quick').click()
    find('#preshow [data-find]').click()
    boxes = find('#preshow [data-match]')
    assert boxes.nth(0).is_disabled() and boxes.nth(1).is_checked()
    assert not boxes.nth(2).is_checked() and boxes.nth(3).is_disabled()
    page.evaluate("window.pageCount=2")
    find('#preshow [data-find]').click()
    find('#preshow').get_by_text('2 个候选待核对',exact=False).wait_for()
    assert not boxes.nth(0).is_checked()
    capture(page,'#preshow','relink-folder')
    boxes.nth(0).check()
    boxes.nth(2).check()
    find('#preshow [data-apply]').click()
    find('#preshow').get_by_text('已更新 3 处',exact=False).wait_for()
    assert paths()==['D:/show.pptx','D:/music.mp3','D:/欢迎.png',old[3]]
    find('#preshow [data-close]').click()
    find('#sp-undo-bar .undo-btn').click()
    assert paths()==old
    print('Moved folder suggestions, manual confirmation and undo PASS',flush=True)


def check_lyrics_search_recovery(page):
    find=page.locator
    field=find('#lyrics-search')
    first=find('#lyrics-songs .file-item').first
    find('#lyrics-collapse-all').click()
    assert not find('#lyrics-songs .file-item').count()
    field.fill('保留这首')
    assert first.get_attribute('data-id')=='b'
    assert first.locator('.fi-ord').inner_text()=='2'
    field.evaluate("""el=>{
      el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true}));
    }""")
    assert field.evaluate("el=>document.activeElement===el")
    field.fill('与新歌无关的筛选条件')
    page.evaluate("""() => {
      const core=window.__TAURI__.core, invoke=core.invoke;
      window.matches=0;
      core.invoke=async(cmd,args)=>{
        if(cmd==='songdb_search') return [{id:1,name:'旧歌'},{id:2,name:'测试离线歌'}];
        if(cmd==='songdb_get' && args.songId===1)
          return new Promise(resolve=>window.finishOldSong=()=>resolve({name:'旧歌',content:'旧歌词'}));
        if(cmd==='ai_recall_lyrics')
          return new Promise(resolve=>window.finishAI=()=>resolve({title:'迟到的结果',text:'错误歌词'}));
        if(cmd==='search_song_scores' && args.keyword==='测试离线歌'){
          window.matches++;
          return new Promise((_,reject)=>window.failSheets=()=>reject(Error('断网')));
        }
        return invoke(cmd,args);
      };
    }""")
    find('#lyrics-score').click()
    q=find('#score-q')
    q.fill('测试离线歌')
    q.press('Enter')
    page.wait_for_function("typeof failSheets==='function'")
    find('.score-hit').filter(has_text='旧歌').first.click()
    page.wait_for_function("typeof finishOldSong==='function'")
    find('[data-role=ai-find]').click()
    page.wait_for_function("typeof finishAI==='function'")
    find('.score-hit').filter(has_text='测试离线歌').first.click()
    page.wait_for_function("document.querySelector('#score-preview-text').value.includes('甲乙丙')")
    page.evaluate("finishOldSong();finishAI();failSheets()")
    page.wait_for_function("document.querySelector('#score-status').textContent.includes('简谱暂不可用')")
    assert q.is_enabled() and page.evaluate('matches')==1
    assert find('#score-meta-title').input_value()=='测试离线歌'
    assert '甲乙丙' in find('#score-preview-text').input_value()
    find('.score-search-card [data-role=ok]').click()
    assert field.input_value()==''
    assert find('#lyrics-songs .file-item.active').inner_text().endswith('测试离线歌')
    assert '甲乙丙' in page.evaluate("JSON.parse(localStorage['sp.lyrics.songs'])[0].text")
    print("IME, filtered ordinals, delayed lyrics and AI, offline score fallback and add PASS")
    page.evaluate("""()=>{
      const core=window.__TAURI__.core, invoke=core.invoke;
      core.invoke=(cmd,args)=>cmd==='songdb_status'?Promise.resolve({available:false}):invoke(cmd,args);
      localStorage.setItem('sp.program.events',JSON.stringify([{id:'check',name:'主日',items:[
        {id:'l1',type:'lyrics',songId:'a',name:'测试',sectionIndex:0,text:'第一句'}
      ]}]));
      localStorage.setItem('sp.program.current',JSON.stringify('check'));
      document.dispatchEvent(new CustomEvent('sp:program-changed',{detail:{source:'storage'}}));
    }""")
    find('.tab[data-module=program]').click()
    find('#pg-preshow-check-quick').click()
    find('#preshow').get_by_text('检查诗歌库',exact=True).click()
    find('.songdb-modal').get_by_text('未加载诗歌库').wait_for()
    print("Missing offline database and setup shortcut PASS")


def check_reimport(page):
    page.evaluate("""() => {
      localStorage.clear();
      localStorage.setItem('sp.pdf.paths',JSON.stringify(['old.pdf']));
      localStorage.setItem('sp.ppt.paths',JSON.stringify(['D:/show.pptx']));
    }""")
    def reload_app():
        page.reload()
        page.wait_for_function("window.__spMainReady")
        page.evaluate("window.pageCount=2")
    def drop(kind,path):
        page.evaluate("""([module,path])=>document.dispatchEvent(new CustomEvent('sp:drop-files',
            {detail:{module,paths:[path,path]}}))""",[kind,path])
    reload_app()
    find=page.locator
    find('.tab[data-module=ppt]').click()
    assert find('#ppt-docs .file-item').count()==2
    for path in ['old.pdf','D:/show.pptx']:
        find(f'#ppt-docs [title="{path}"] .fi-del').click()
    assert page.evaluate("""async()=>{
        const ppt=await import('/js/ppt.js');
        const path='D:/show.pptx';
        await ppt.getPageCount(path);
        await ppt.mountSlidePreview(document.createElement('div'),path);
        await ppt.playPage(path,1,{stay:true});
        return localStorage.getItem('sp.ppt.paths');
    }""")=='[]'
    reload_app()
    find('.tab[data-module=ppt]').click()
    assert not find('#ppt-docs .file-item').count()
    drop('ppt','D:/show.pptx')
    find('#ppt-docs .file-item.active').wait_for(timeout=4000)
    for kind,path in [('ppt','D:/show.pptx'),('video','sample.mp4'),('audio','sample.mp3')]:
        find(f'.tab[data-module={kind}]').click()
        selector='#ppt-docs .file-item' if kind=='ppt' else f'.audio-card[data-path="{path}"]'
        if kind!='ppt': drop(kind,path)
        row=find(selector)
        row.wait_for(timeout=4000)
        row.locator('[data-act=del]').click()
        assert not row.count()
        if kind=='video':
            page.evaluate("async path=>(await import('/js/video.js')).playByPath(path,{stay:true})",path)
            assert page.evaluate("localStorage.getItem('sp.video.list')")=='[]'
        page.evaluate("""async ([kind,path])=>{
          const lib=await import('/js/media-library.js');
          const folder=lib.addFolder(kind,'Original');
          lib.assignPath(kind,path,folder.id);
          lib.setSelectedFolder(kind,lib.FOLDER_UNCAT);
        }""",[kind,path])
        if kind!='ppt': find('#'+kind+'-search').fill('unmatched')
        drop(kind,path)
        row.wait_for(timeout=4000)
        assert row.count()==1
        if kind!='ppt': find('#'+kind+'-search').fill('unmatched')
        drop(kind,path)
        page.wait_for_timeout(240)
        assert row.count()==1
    print('Deleted PPT, PDF migration, playback, search, folders and reimport PASS',flush=True)

def check_reading_layout(page):
    page.evaluate("localStorage.clear();sessionStorage.scripture=1")
    page.reload()
    page.wait_for_function("window.__spMainReady")
    page.set_viewport_size({'width':1600,'height':930})
    find=page.locator
    find('.tab[data-module=lyrics]').click()
    out=lambda:page.evaluate("async()=> (await import('/js/output-main.js')).getCurrentOutput()")
    text=lambda:page.evaluate("JSON.parse(localStorage.getItem('sp.lyrics.songs'))[0].text")
    cards=find('#lshow-lines .t-bible')
    def switch(mode, lines):
        find('#lshow-gen-sub').click()
        find('#subgen-style').select_option(mode)
        find('#subgen-lines').select_option(str(lines))
        find('#subgen-mode').select_option('inplace')
        find('#subgen-push').check()
        find('.sp-modal-mask [data-role=ok]').click()
    find('#lshow-lines .lshow-row').first.click()
    switch('chroma',2)
    find('#lyric-bible').click()
    page.wait_for_function("document.querySelector('#bible-quick-input').value")
    find('#bible-quick-input').fill('诗30:4-6')
    find('#bible-lyrics-live').click()
    find('#bible-quick-modal').wait_for(state='hidden')
    source=text()
    small=cards.count()
    print('Subtitle pages',small,flush=True)
    assert small>=4
    cards.nth(3).locator('.lshow-row').first.click()
    line=cards.nth(3).locator('.lshow-row').last.inner_text()
    find('#lshow-restore-normal').click()
    normal=cards.all_inner_texts()
    print('Normal pages',len(normal),flush=True)
    assert len(normal)==(small+2)//3
    assert text()==source and out()['bg']['mode']=='gradient'
    assert line in find('#lshow-lines .t-bible.is-active').inner_text()
    current=out()
    section=current['sections'][current['secOf'][current['active']]]
    assert line in current['lines'][section['start']:section['end']]
    page.wait_for_timeout(600)
    capture(page,'#preview-stage','reading-restored')
    page.keyboard.press('Control+z')
    page.wait_for_function("n=>document.querySelectorAll('#lshow-lines .t-bible').length===n",arg=small)
    assert line in find('#lshow-lines .t-bible.is-active').inner_text()
    assert out()['bg']['mode']=='chroma'
    find('#lshow-restore-normal').click()
    assert cards.all_inner_texts()==normal and out()['bg']['mode']=='gradient'
    for mode,size in [('black',1),('chroma',2)]:
        switch(mode,size)
        assert cards.count()==small and line in find('#lshow-lines .t-bible.is-active').inner_text()
        assert all(card.locator('.lshow-row').count()==size for card in cards.all())
        find('#lshow-restore-normal').click()
        assert cards.all_inner_texts()==normal and text()==source
    find('#lshow-chroma-toggle').click()
    assert cards.count()==small
    find('#lshow-chroma-toggle').click()
    assert cards.all_inner_texts()==normal and text()==source
    cards.last.locator('.lshow-row').last.click()
    page.keyboard.press('ArrowDown')
    assert out()['lines'][out()['active']]=='第一句'
    fragments=['耶和华的圣民哪，','你们要歌颂他，','要颂扬他神圣的名字。','因为，他的怒气不过是转眼',
        '之间，他的恩典乃是一生之','久。一宿虽然有哭泣，','早晨便必欢呼。','至于我，我凡事顺利，就说：','“我永不动摇。”']
    old='[封面]\n读经\n\n'+'\n\n'.join(f'[经文{i+1}]\n诗30:{4 if i<3 else 5 if i<7 else 6}\n{t}' for i,t in enumerate(fragments))+'\n\n[V1]\n继续唱'
    page.evaluate("raw=>sessionStorage.oldReading=raw",old)
    page.reload()
    page.wait_for_function("window.__spMainReady")
    find('.tab[data-module=lyrics]').click()
    assert cards.count()==9
    cards.nth(1).locator('.lshow-row').first.click()
    find('#lshow-restore-normal').click()
    assert cards.count()==3 and text()==old
    assert out()['lines'][out()['active']]==fragments[1]
    page.wait_for_timeout(700)
    capture(page,'#preview-stage','reading-legacy-normal')
    page.evaluate("sessionStorage.removeItem('oldReading')")
    print('Scripture normal, one-line, two-line and quick chroma round trips PASS',flush=True)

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
    find('#bible-quick-input').fill('创世记 4:8-26')
    page.wait_for_function("document.querySelector('#bible-quick-preview .out-bible-heading')?.textContent==='创世记 4:8-26'")
    capture(page,'.bible-quick-card','genesis')
    print('Genesis pages',pages(),flush=True)
    assert 1 < pages() < 10
    text=[]
    verse_numbers=[]
    for index in range(pages()):
        if index: find('#reading-next').click()
        if index==0: capture(page,'#bible-quick-preview','genesis-first')
        if index==1: capture(page,'#bible-quick-preview','genesis-next')
        verse_numbers.extend(find('#bible-quick-preview .out-bible-number').all_text_contents())
        assert find('#bible-quick-preview .out-bible-heading').inner_text()=='创世记 4:8-26'
        assert find('#bible-quick-preview .out-bible-number').count()
        text.extend(find('#bible-quick-preview .out-bible-vtext').all_text_contents())
    expected=page.evaluate("async()=> (await import('/js/bible-data.js')).getVerses(1,4,8,26).map(v=>v.text).join('')")
    assert verse_numbers==[str(i) for i in range(8,27)]
    assert ''.join(''.join(text).split())==''.join(expected.split())
    find('#reading-layout [data-layout=verse]').click()
    find('#bible-quick-input').fill('诗30:4-6')
    page.wait_for_function("document.querySelector('#bible-quick-preview .out-bible-ref')?.textContent==='诗篇 30:4'")
    capture(page,'#bible-quick-preview','reading-inline')
    refs=[]
    for n in range(pages()):
        if n: find('#reading-next').click()
        refs.extend(find('#bible-quick-preview .out-bible-ref').all_text_contents())
    assert refs==['诗篇 30:4','诗篇 30:5','诗篇 30:6'],refs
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
        assert find('#bible-quick-preview .out-bible-verse').first.evaluate('''e=>{
          const ref=e.firstElementChild;
          return ref.matches('.out-bible-ref') && ref.textContent.startsWith('诗篇 23:') &&
            getComputedStyle(ref).fontSize===getComputedStyle(e.lastElementChild).fontSize;
        }''')
        rendered.append(''.join(find('#bible-quick-preview .out-bible-vtext').all_text_contents()))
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
    assert re.sub(r'[0-9\s]','',output()['body'])==''.join(rendered[0].split())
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
    page.wait_for_function("document.querySelector('#bible-quick-preview .out-bible-ref')?.textContent==='诗篇 23:1' && document.querySelector('#reading-reset').textContent==='130%'")
    find('#bible-quick-add').click()
    find('#bible-quick-modal').wait_for(state='hidden', timeout=3000)
    items=page.evaluate("async()=> (await import('/js/program.js')).getCurrentProgramEvent().items")
    assert any(i['type']=='bible' and i.get('theme')=='gradient' and i.get('fontPercent')==130 for i in items)
    legacy=page.evaluate('''async()=>{
      const {renderBibleInto,updateBibleDom}=await import('/js/bible-page.js');
      const stage=document.createElement('div');
      stage.style.cssText='width:640px;height:360px;position:fixed;container-type:size';
      document.body.append(stage);
      const wrap=renderBibleInto(stage,{refFull:'诗篇 30:4-6',body:'4  正文',theme:'gradient'});
      updateBibleDom(wrap,{readingLayout:'verse',refFull:'诗篇 30:5-6 · 和合本',body:'   '+ '续页'.repeat(55)+'\\n6  后一节',theme:'gradient',fontPercent:150});
      const body=wrap.querySelector('.out-bible-body'),r=body.getBoundingClientRect();
      const result=[...wrap.querySelectorAll('.out-bible-ref')].map(e=>e.textContent);
      result.push(body.firstElementChild.getBoundingClientRect().top>=r.top-1 &&
        body.lastElementChild.getBoundingClientRect().bottom<=r.bottom+1);
      stage.remove();
      return result;
    }''')
    assert legacy==['诗篇 30:5','诗篇 30:6',True],legacy
    print('Lyric zoom, scripture insert, pagination, gradient and return PASS')

def check_pads(page, errors):
    page.wait_for_function("window.broadcast?.pad?.program?.eventId === 'show'")
    def open_pad(cid):
        pad = page.context.browser.new_page(viewport={'width': 1180, 'height': 820})
        pad.on("pageerror", lambda exc: errors.append(str(exc)))
        pad.set_default_timeout(3500)
        retries = []
        def serve_pad(route):
            if route.request.url == 'http://pad.test/':
                return route.fulfill(path=SRC.parent/'src-tauri/src/remote.html', content_type='text/html')
            if route.request.url == 'http://pad.test/remote-page.js':
                return route.fulfill(path=SRC/'js/remote-page.js', content_type='text/javascript')
            if route.request.url.startswith("http://pad.test/thumb/missing?"):
                retries.append(route.request.url)
            return route.abort()
        pad.route("**/*", serve_pad)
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
        # 缩略图首次失败后重试一次，第二次失败时显示文字。
        if cid == 1:
            pad.evaluate("""() => {
              const box = document.createElement('div');
              box.id = 'retry-test';
              box.innerHTML = '<img src="/thumb/missing?code=test" data-fb="预览文字">';
              document.body.append(box);
            }""")
            pad.wait_for_function("document.querySelector('#retry-test .vstage-text')?.textContent === '预览文字'")
            assert len(retries) == 2 and "&r=" in retries[1]
            pad.evaluate("document.querySelector('#retry-test').remove()")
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
    assert page.locator('.pg-item[data-id=p1][aria-busy=true]').count()==1
    page.locator('#pg-transition [data-dismiss]').click()
    assert not page.locator('.pg-item[aria-busy=true]').count()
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
    browser = pw.chromium.launch(channel=getenv("SP_BROWSER", "msedge"), headless=True)
    run(browser.new_page(viewport={'width':1366, 'height':768}))
    browser.close()
