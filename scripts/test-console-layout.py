"""用隔离的 Edge 检查主控窗口。仅加载本地前端，模拟 Tauri 和演出数据。"""

from pathlib import Path
from os import getenv
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

SRC = Path(__file__).resolve().parents[1] / "src"
SIZES = [(960, 580), (1240, 680), (1366, 768), (1600, 900)]
MODULES = ("program", "audio", "video", "ppt", "lyrics", "talk", "spl", "transcribe")


def serve(route):
    url = urlsplit(route.request.url)
    path = (SRC / (url.path.lstrip("/") or "index.html")).resolve()
    if url.netloc != "stage.test" or not path.is_relative_to(SRC) or not path.is_file():
        return route.abort()
    if path.suffix in (".js", ".mjs"):
        return route.fulfill(path=path, content_type="application/javascript")
    route.fulfill(path=path)


def check_grid(page):
    cards = page.locator("#pg-items.view-grid .pg-item.card")
    cards.nth(5).wait_for()
    rects = cards.evaluate_all("cards => cards.map(el => el.getBoundingClientRect().toJSON())")
    assert rects[1]["top"] == rects[0]["top"], "自动排布未能容纳两列"
    for i, card in enumerate(rects):
        for prev in rects[:i]:
            assert card["left"] >= prev["right"] or card["top"] >= prev["bottom"], rects


def check_interactions(page):
    press = page.keyboard.press
    find = page.locator
    press("Control+f")
    assert find("#pg-search:focus").count()
    find("#pg-search").fill("合唱")
    assert find("#pg-items .pg-item:visible").count() == 3
    press("ArrowDown")
    press("ArrowDown")
    assert find(".search-current").get_attribute("data-id") == "t3"
    press("Enter")
    assert find("#pg-search").input_value() == ""
    assert find("#pg-items .pg-item.active").get_attribute("data-id") == "t0"
    assert not find("#pg-search:focus").count()
    page.evaluate("document.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',repeat:true,bubbles:true}))")
    assert find(".pg-item.active").get_attribute("data-id") == "t0"
    find("#pg-search").fill("经文正文")
    assert find("#pg-items .pg-item:visible").get_attribute("data-id") == "t2"
    find("#pg-filter-locate").click()
    assert find(".pg-item.active").get_attribute("data-id") == "t0"
    find("#pg-search").fill("＃５")
    assert find("#pg-items .pg-item:visible").get_attribute("data-id") == "t4"
    find("#pg-filter-preview").click()
    assert find(".pg-item.is-standby").get_attribute("data-id") == "t4"
    assert find(".pg-item.active").get_attribute("data-id") == "t0"
    press("Escape")
    find("#pg-search").fill("#5")
    find("#pg-now-locate").click()
    assert find(".pg-item.active.pg-item-jump-flash").get_attribute("data-id") == "t0"
    find("#pg-search").fill("#5")
    press("Escape")
    assert not find("#pg-filter-state").is_visible()

    find("#pg-search").fill("合唱")
    find("#pg-select-mode").click()
    assert find("#pg-del-sel").is_disabled()
    find('.pg-item[data-id="t1"]').click()
    find('.pg-item[data-id="t5"]').click(modifiers=["Shift"])
    assert find(".pg-item.is-selected").count() == 3
    assert find(".pg-item.is-selected .pg-check:visible").count() == 3
    find("#pg-select-all").click()
    assert not find(".pg-item.is-selected").count()
    press("Control+a")
    assert find(".pg-item.is-selected").count() == 3
    find("#pg-search").fill("无此节目")
    assert find("#pg-filter-preview").is_disabled() and find("#pg-filter-locate").is_disabled()
    assert find("#pg-select-all").is_disabled()
    assert find("#pg-del-sel").is_disabled()
    find("#pg-search").fill("合唱")
    find("#pg-select-all").click()
    find("#pg-view-list").click()
    assert find(".pg-item.is-selected").count() == 3
    find("#pg-move-sel").click()
    find("#sp-modal-input").fill("4")
    press("Enter")
    order = "rows => rows.map(r => r.dataset.id)"
    rows = find("#pg-items .pg-item")
    assert rows.evaluate_all(order) == ["t0", "t2", "t4", "t1", "t3", "t5"]
    press("Control+z")
    assert rows.evaluate_all(order) == [f"t{i}" for i in range(6)]
    find("#pg-del-sel").click()
    find('.sp-modal-mask [data-role="cancel"]:focus').wait_for()
    press("Enter")
    assert rows.count() == 6
    find("#pg-del-sel").click()
    find('.sp-modal-mask [data-role="ok"]').click()
    assert rows.evaluate_all(order) == ["t0", "t2", "t4"]
    press("Control+z")
    assert find("#pg-items .pg-item:visible").count() == 3
    find("#pg-filter-clear").click()
    find("#pg-sel-done").click()
    find("#pg-view-grid").click()
    assert find("#pg-items .pg-item:visible").count() == 6

    find('[data-pg-menu="add"]').focus()
    press("ArrowDown")
    assert find("#pg-add-audio:focus").count()
    press("ArrowDown")
    assert find("#pg-add-video:focus").count()
    press("Escape")
    assert not find("#pg-menu-add").is_visible()
    assert find("#pg-items .pg-item.active").get_attribute("data-id") == "t0"
    press("Control+l")
    press("Control+a")
    assert not find("#pg-sel-bar").is_visible()
    press("Control+l")
    find("#pg-search").fill("合唱")
    find("#pg-select-mode").click()
    find("#pg-select-all").click()
    find("#pg-del-sel").click()
    find('.sp-modal-mask [data-role="ok"]').click()
    find("#pg-sel-done").click()
    find('[data-pg-menu="add"]').click()
    find("#pg-add-blank").click()
    find("#pg-blank-title").fill("临时加演")
    find("#pg-blank-add").click()
    added = rows.last.get_attribute("data-id")
    press("Control+z")
    assert rows.evaluate_all(order) == [f"t{i}" for i in range(6)] + [added]
    print("Search, selection, undo and keyboard navigation OK")


def check_card_controls(page):
    find=page.locator
    rows=find('#pg-items > .pg-item')
    ids=lambda: rows.evaluate_all('els=>els.map(n=>n.dataset.id)')
    original=ids()
    target=find('.pg-item[data-id="t1"]')
    more=target.locator('[data-op="more"]')
    panel=find('#pg-card-actions')
    press=page.keyboard.press
    assert not find('#pg-items :is([data-op=up],[data-op=down],[data-op=del])').count()
    for view in ['grid','list']:
        find('#pg-view-'+view).click()
        more.click()
        assert panel.is_visible()
        if getenv('STAGE_TEST_CAPTURE'):
            (SRC.parent/'.tmp-test').mkdir(exist_ok=True)
            page.screenshot(path=SRC.parent/'.tmp-test'/('actions-'+view+'.png'))
        press('Escape')
        panel.wait_for(state='detached')
        more.dblclick()
        if panel.is_visible():
            press('Escape')
        assert ids()==original
        more.click()
        find('#pg-card-actions [data-op=up]').dblclick()
        assert ids()[:2]==['t1','t0']
        assert target.evaluate("el=>el.classList.contains('pg-moved')")
        more.click()
        assert find('#pg-card-actions [data-op=up]').is_disabled()
        press('Escape')
        press('Control+z')
        assert ids()==original
        more.click()
        find('#pg-card-actions [data-op=down]').click()
        assert ids()[2]=='t1'
        find('#sp-undo-bar .undo-btn').click()
        assert ids()==original
        assert find('#pg-items .pg-item.active').get_attribute('data-id')=='t0'
    press('Control+l')
    more.click()
    assert '已锁定' in panel.inner_text()
    assert not panel.locator('[data-op=up],[data-op=down],[data-op=del]').count()
    press('Escape')
    press('Control+l')
    def drag(selector, cancel=False):
        start = target.locator(selector).bounding_box()
        end = rows.nth(2).bounding_box()
        page.mouse.move(start['x']+10,start['y']+10)
        page.mouse.down()
        page.mouse.move(end['x']+50,end['y']+end['height']*.8,steps=10)
        if cancel:
            page.evaluate("window.dispatchEvent(new Event('blur'))")
        page.mouse.up()
    drag('.pg-name')
    assert ids()==original
    drag('.pg-num',True)
    assert ids()==original
    drag('.pg-num')
    assert ids()[2]=='t1'
    press('Control+z')
    assert ids()==original
    assert find('#pg-items .pg-item.active').get_attribute('data-id')=='t0'
    find('#pg-view-grid').click()
    more.click()
    press('Control+l')
    assert not panel.is_visible()
    assert page.locator('body.live-locked').count()
    press('Control+l')
    more.click()
    panel.locator('[data-op=position]').click()
    find('.sp-modal-mask:visible input:visible').fill('3')
    find('.sp-modal-mask [data-role=ok]').click()
    assert ids()[2]=='t1'
    press('Control+z')
    assert ids()==original
    target.locator('[data-op=play]').click()
    assert target.evaluate("el=>el.matches('.active.pg-taken')")
    rows.first.locator('[data-op=play]').click()
    print('Card menu, double click, lock, controlled dragging and undo OK',flush=True)


def check_standby(page):
    find = page.locator
    press = page.keyboard.press
    page.evaluate("""() => {
      window.testActivations = [];
      document.addEventListener('sp:program-activated', e => testActivations.push(e.detail.id));
    }""")
    mode = find("#pg-standby-mode")
    assert mode.get_attribute("aria-checked") == "false"
    assert mode.inner_text() == "单击播放"
    mode.click()
    assert mode.inner_text() == "单击预选"
    find('.pg-item[data-id="t1"] .pg-name').click()
    assert find("#pg-standby-note").inner_text() == "合唱"
    find("#pg-inspect .pg-blank-thumb").wait_for()
    find("#pg-inspect").click()
    press("ArrowRight")
    press("ArrowRight")
    press("ArrowLeft")
    find("#pg-inspect-frame .pg-blank-thumb").wait_for()
    assert "节目2" in find("#pg-inspect-frame").inner_text()
    press("Escape")
    find("#pg-inspect-dialog").wait_for(state="hidden")
    assert find("#pg-standby").is_visible()
    find("#pg-view-list").click()
    press("Alt+ArrowDown")
    press("Alt+ArrowDown")
    find("#pg-inspect .pg-blank-thumb").wait_for()
    assert "节目4" in find("#pg-inspect").inner_text()
    assert find(".pg-item.active").get_attribute("data-id") == "t0"
    assert page.evaluate("testActivations") == []
    press("Control+Enter")
    press("Control+Enter")
    assert page.evaluate("testActivations") == ["t4"]
    assert not find("#pg-standby").is_visible()
    find('.pg-item[data-id="t2"] .pg-name').click()
    find('.pg-item[data-id="t2"] [data-op="more"]').click()
    find('#pg-card-actions [data-op="del"]').click()
    press("Control+Enter")
    assert not find("#pg-standby").is_visible()
    assert page.evaluate("testActivations") == ["t4"]
    press("Control+z")
    mode.click()
    find('.pg-item[data-id="t2"] .pg-name').click(modifiers=["Alt"])
    assert find("#pg-standby").is_visible()
    press("Escape")
    assert not find("#pg-standby").is_visible()
    find("#pg-search").fill("合唱")
    press("Tab")
    press("Alt+ArrowDown")
    press("Alt+ArrowDown")
    assert find(".is-standby").get_attribute("data-id") == "t3"
    find("#pg-search").fill("#2")
    assert not find("#pg-standby").is_visible()
    press("Escape")
    find('.pg-item[data-id="t0"] .pg-name').click()
    assert page.evaluate("testActivations") == ["t4", "t0"]
    find("#pg-view-grid").click()
    print("Standby, static preview, cancellation and playback OK")


def check_outline(page):
    errors = init_console(page)
    page.evaluate("""() => {
      const items = ['开始','敬拜诗歌','敬拜诗歌','敬拜诗歌','使徒信经与欢迎新人','证道','乐意奉献','家事报告','主祷文'].map((name,i) =>
        i > 0 && i < 4 ? {type:'lyrics',id:'o'+i,name,songId:'s1',text:'测试段落'+i}
          : {type:'blank',id:'o'+i,name,title:name,bgPreset:'auto'});
      localStorage.setItem('sp.program.events',JSON.stringify([{id:'test',name:'主日聚会',items}]));
      localStorage.setItem('sp.program.current',JSON.stringify('test'));
      document.dispatchEvent(new CustomEvent('sp:program-changed',{detail:{source:'storage'}}));
      window.played = [];
      document.addEventListener('sp:program-activated',e=>played.push(e.detail.id));
    }""")
    find = page.locator
    press = page.keyboard.press
    group = find('#pg-outline [data-id=o1]')
    jump = group.locator('.pg-outline-jump')
    more = group.locator('[data-op=more]')
    action = lambda op: find('#pg-card-actions [data-op='+op+']')
    order = lambda: find('#pg-items > .pg-item').evaluate_all('rows=>rows.map(r=>r.dataset.id)')
    before = order()
    assert find('#pg-outline-count').inner_text() == '7 组'
    find('#pg-go').click()
    for i in range(1, 4):
        find('#pg-next').click()
        assert group.locator('[aria-current=step]').count()
        assert f'当前 {i}/3' in group.inner_text()
    jump.click()
    assert find('#pg-items [data-id=o3].pg-item-jump-flash').count()
    assert page.evaluate('played') == before[:4]
    if getenv('STAGE_TEST_CAPTURE'):
        (SRC.parent/'.tmp-test').mkdir(exist_ok=True)
        page.wait_for_timeout(400)
        find('#sidebar').screenshot(path=SRC.parent/'.tmp-test'/'outline.png')
    find('#pg-standby-mode').click()
    jump.dblclick()
    assert group.locator('.pg-outline-badge').inner_text() == '当前 3/3 · 预选'
    assert find('#pg-items [data-id=o1].is-standby').count()
    press('Escape')
    find('#pg-standby-mode').click()
    def drag(selector, cancel=False):
        a = group.locator(selector).bounding_box()
        b = find('#pg-outline [data-id=o4]').bounding_box()
        page.mouse.move(a['x']+a['width']/2,a['y']+a['height']/2)
        page.mouse.down()
        page.mouse.move(b['x']+35,b['y']+b['height']*.8,steps=10)
        if cancel:
            page.evaluate("window.dispatchEvent(new Event('blur'))")
        page.mouse.up()
    drag('.pg-outline-name')
    drag('.pg-outline-grip', True)
    assert order() == before
    drag('.pg-outline-grip')
    assert order() == before[:1]+['o4']+before[1:4]+before[5:]
    press('Control+l')
    assert not group.locator('.pg-outline-grip').is_visible()
    press('Control+z')
    assert order() != before
    jump.dblclick()
    assert find('#pg-items [data-id=o1].is-standby').count()
    assert page.evaluate('played') == before[:4]
    press('Escape')
    jump.click(button='right')
    assert not action('del').count() and not action('up').count()
    press('Control+l')
    assert not find('#pg-card-actions').count()
    press('Control+z')
    assert order() == before
    more.click()
    action('bottom').dblclick()
    assert page.evaluate('played') == before[:4], page.evaluate('played')
    assert order() == before[:1]+before[4:]+before[1:4]
    press('Control+z')
    assert order() == before
    more.click()
    action('del').click()
    find('.sp-modal-mask [data-role=cancel]:focus').wait_for()
    press('Enter')
    assert order() == before
    more.click()
    action('move').click()
    find('.sp-modal-mask [data-role=new]').click()
    find('#sp-modal-input').fill('第二堂')
    press('Enter')
    assert order() == before[:1]+before[4:]
    press('Control+z')
    assert order() == before
    more.click()
    action('del').click()
    find('.sp-modal-mask [data-role=ok]').click()
    assert order() == before[:1]+before[4:]
    find('[data-pg-menu=add]').click()
    find('#pg-add-blank').click()
    find('#pg-blank-title').fill('临时加演')
    find('#pg-blank-add').click()
    extra = order()[-1]
    press('Control+z')
    assert order() == before+[extra]
    assert page.evaluate('played') == before[:4], page.evaluate('played')
    find('#pg-select-mode').click()
    assert not group.locator('.pg-outline-grip').is_visible()
    more.click()
    assert not action('up').count() and action('play').is_disabled()
    press('Escape')
    find('#pg-sel-done').click()
    for width,height in SIZES:
        page.set_viewport_size({'width':width,'height':height})
        more.click()
        panel = find('#pg-card-actions')
        assert panel.evaluate('el=>el.scrollWidth<=el.clientWidth+1 && el.getBoundingClientRect().bottom<=innerHeight')
        assert find('#pg-outline').evaluate('el=>el.scrollWidth<=el.clientWidth+1')
        if getenv('STAGE_TEST_CAPTURE') and width==1366:
            page.screenshot(path=SRC.parent/'.tmp-test'/'outline-menu.png',clip={'x':0,'y':0,'width':690,'height':768})
        press('Escape')
    jump.dblclick()
    assert page.evaluate('played') == before[:4]+['o1']
    assert not errors, errors
    print('Outline progress, preview, lock, grouped moves, transfer and safe undo OK', flush=True)


def check_pad_standby(page):
    find = page.locator
    page.evaluate("""async () => {
      const {sharedStandby,applyRemoteStandby} = await import('/js/program-standby.js');
      window.cued = sharedStandby;
      window.pad = (id,name='cueProgram',version=cued().version) =>
        applyRemoteStandby({eventId:'test',clientId:'A',version,name,id});
    }""")
    assert page.evaluate("pad('o6')")
    initial = page.evaluate('cued()')
    find('#pg-search').fill('主祷文')
    assert page.evaluate('cued()') == initial
    assert '筛选外' in find('#pg-standby-locate').inner_text()
    assert find('#pg-standby-prev').is_disabled() and find('#pg-standby-next').is_disabled()
    assert page.evaluate("pad('o7')")
    assert find('#pg-search').input_value() == '主祷文'
    assert not page.evaluate("v=>pad('o6','takeProgram',v)",initial['version'])
    assert find('#pg-standby-title').inner_text() == '家事报告'
    page.evaluate("""async()=>{(await import('/js/util.js')).toast('模拟主控提示', 4000)}""")
    for width,height in SIZES:
        page.set_viewport_size({'width':width,'height':height})
        page.wait_for_function("""() => {
          const bar = document.querySelector('#pg-standby').getBoundingClientRect();
          return [...document.querySelectorAll('#sp-toast-box .sp-toast,#sp-undo-bar.show')].every(n=>n.getBoundingClientRect().bottom<=bar.top)
        }""")
        assert find('#pg-standby').evaluate("el=>el.scrollWidth<=el.clientWidth+1")
        assert find('#pg-standby-title').evaluate('el=>el.clientWidth>20')
        if getenv('STAGE_TEST_CAPTURE') and width==1366:
            find('#pg-standby').screenshot(path=SRC.parent/'.tmp-test'/'pad-standby.png')
    find('#pg-standby-locate').click()
    assert find('#pg-search').input_value() == ''
    assert find('#pg-items [data-id=o7].pg-item-jump-flash.is-standby').count()
    before = page.evaluate('played')
    for selector,item in [('take','o8'),('cancel','o7')]:
        rect = find('#pg-standby-'+selector).bounding_box()
        page.mouse.move(rect['x']+10,rect['y']+10)
        page.mouse.down()
        assert page.evaluate('id=>pad(id)',item)
        page.mouse.up()
        assert page.evaluate('cued().id') == item
        assert page.evaluate('played') == before
    find('#pg-standby-take').click()
    assert page.evaluate('played') == before+['o7']
    assert not find('#pg-standby').is_visible()
    print('Pad cue, filtered locate, obsolete command and pointer race OK', flush=True)


def check_long_outline(page):
    errors = init_console(page)
    page.set_default_timeout(15000)
    page.evaluate("""() => {
      const items=Array.from({length:1200},(_,i)=>{
        const n=Math.floor(i/5)+1;
        return {type:'lyrics',id:'long'+i,songId:'song'+n,name:'第'+n+'首 · 敬拜诗歌长标题与副标题测试',
                text:'测试段落'+(1+i%5)};
      });
      localStorage.setItem('sp.program.events',JSON.stringify([{id:'long',name:'长节目单',items}]));
      localStorage.setItem('sp.program.current',JSON.stringify('long'));
      document.dispatchEvent(new CustomEvent('sp:program-changed',{detail:{source:'storage'}}));
    }""")
    find = page.locator
    assert find('#pg-outline .pg-outline-row').count()==240
    find('#pg-go').click()
    last = find('#pg-outline .pg-outline-row').last
    last.locator('[data-op=more]').click()
    find('#pg-card-actions [data-op=play]').click()
    assert last.locator('[aria-current=step]').count()
    for n in range(2,6):
        find('#pg-next').click()
        assert f'当前 {n}/5' in last.inner_text()
    find('#pg-outline').evaluate('el=>el.scrollTop=0')
    find('#pg-prev').click()
    assert find('#pg-outline').evaluate('el=>el.scrollTop') == 0, '同组翻页不应抢走目录滚动位置'
    for _ in range(4):
        find('#pg-prev').click()
    assert find('#pg-outline .is-active').get_attribute('data-id')=='long1190'
    assert find('#pg-outline').evaluate('el=>el.scrollTop')>0, '切换节目组后应跟随当前组'
    for theme in ['light','sepia','midnight','dark']:
        page.evaluate('theme=>document.documentElement.dataset.theme=theme',theme)
        assert find('#pg-outline').evaluate('el=>el.scrollWidth<=el.clientWidth+1')
    assert not errors, errors
    print('1200 pages, 240 groups, scroll follow and four themes OK',flush=True)


def check_split_order(page):
    page.locator('.tab[data-module="program"]').click()
    page.evaluate("""() => {
      const items = ['audio','blank','audio','audio','blank','audio','audio'].map((type, i) => ({
        type, id: 's' + i, name: '节目' + i, title: '节目' + i
      }));
      localStorage.setItem('sp.program.events', JSON.stringify([{id:'mixed', name:'混排', splitAv:true, items}]));
      localStorage.setItem('sp.program.current', JSON.stringify('mixed'));
      document.dispatchEvent(new CustomEvent('sp:program-changed', {detail:{source:'storage'}}));
    }""")
    for expected in (2, 5):
        assert f"#{expected} " in page.locator("#preview-next-text").inner_text()
        assert f"#{expected} " in page.locator("#pg-now-next").inner_text()
        page.locator("#pg-next").click()
        assert page.locator(".pg-item.active").get_attribute("data-id") == f"s{expected - 1}"
    assert not page.locator("#preview-next").is_visible()
    page.locator("#pg-prev").click()
    assert page.locator(".pg-item.active").get_attribute("data-id") == "s1"
    print("Split audio and next-item predictions OK")


def init_console(page):
    page.set_default_timeout(5000)
    errors = []
    page.on("pageerror", lambda exc: errors.append(str(exc)))
    page.route("**/*", serve)
    page.add_init_script("""
      window.__TAURI__ = {
        core: {
          invoke: async cmd => ['get_monitors','list_monitors','list_audio_devices'].includes(cmd) ? [] : null,
          convertFileSrc: path => path
        },
        event: {listen: async () => () => {}, emit: async () => {}},
        window: {getCurrentWindow: () => ({onDragDropEvent: async () => {}, onCloseRequested: async () => {}})}
      };
      localStorage.setItem('sp.ui.features.sundayPrompted', 'true');
    """)
    page.goto("http://stage.test/")
    page.wait_for_function("window.__spMainReady")
    return errors


def check_touch_controls(page):
    errors = init_console(page)
    find = page.locator
    page.evaluate("""() => {
      const items=['敬拜诗歌','使徒信经','欢迎新人','证道','乐意奉献','家事报告','主祷文'].map((title,i)=>({
        id:'c'+i, type:'blank', title, name:title, bgPreset:['blue-gold','church-dark','clean-dark'][i%3],
        note:i===3?'交给讲员翻页':''
      }));
      localStorage.setItem('sp.program.events',JSON.stringify([{id:'week',name:'主日聚会',items}]));
      localStorage.setItem('sp.program.current',JSON.stringify('week'));
      document.dispatchEvent(new CustomEvent('sp:program-changed',{detail:{source:'storage'}}));
    }""")
    find('#pg-view-grid').tap()
    find('#pg-zoom-bar [data-zoom="260"]').tap()
    rows = find('#pg-items > .pg-item')
    target = find('.pg-item[data-id="c3"]')
    before = rows.evaluate_all('els=>els.map(el=>el.dataset.id)')
    more = target.locator('[data-op=more]')
    more.tap()
    panel = find('#pg-card-actions')
    assert panel.is_visible()
    assert panel.evaluate("el=>el.scrollWidth<=el.clientWidth+1 && el.getBoundingClientRect().bottom<=innerHeight")
    if getenv('STAGE_TEST_CAPTURE'):
        page.screenshot(path=SRC.parent/'.tmp-test'/'actions-touch.png')
    page.touchscreen.tap(20, 100)
    assert not panel.is_visible()
    assert rows.evaluate_all('els=>els.map(el=>el.dataset.id)')==before
    assert not find('#pg-items .active').count()
    group = find('#pg-outline [data-id=c3]')
    group.locator('.pg-outline-jump').tap()
    assert not find('#pg-items .active').count()
    group.locator('[data-op=more]').tap()
    panel.locator('[data-op=preview]').tap()
    assert group.evaluate('el=>el.matches(".is-staged")')
    assert not find('#pg-items .active').count()
    find('#pg-standby-cancel').tap()
    group.locator('[data-op=more]').tap()
    panel.locator('[data-op=up]').tap()
    assert rows.nth(2).get_attribute('data-id')=='c3'
    find('#sp-undo-bar .undo-btn').tap()
    assert rows.evaluate_all('els=>els.map(el=>el.dataset.id)')==before
    more.tap()
    panel.locator('[data-op=up]').tap()
    assert rows.nth(2).get_attribute('data-id')=='c3'
    find('#sp-undo-bar .undo-btn').tap()
    assert rows.evaluate_all('els=>els.map(el=>el.dataset.id)')==before
    assert not find('#pg-items .active').count()
    assert not errors,errors
    print('Touch menu, outside tap, reorder and undo OK',flush=True)


def run(page):
    errors = init_console(page)
    page.locator("#pg-empty-blank").click()
    assert page.locator("#pg-blank-title:focus").count()
    page.locator("#pg-blank-title").fill("欢迎")
    page.keyboard.press("Control+Enter")
    assert not page.locator("#pg-blank-panel").is_visible()
    page.locator("#pg-items .pg-item").first.wait_for()
    page.evaluate("""() => {
      const items = Array.from({length: 6}, (_, i) => ({
        id: 't' + i, type: 'blank', title: '节目' + i, name: '节目' + i, bgPreset: 'auto',
        note: i % 2 ? '合唱' : '', body: i === 2 ? '经文 正文' : ''
      }));
      localStorage.setItem('sp.program.events', JSON.stringify([{id:'show', name:'测试', items}]));
      localStorage.setItem('sp.program.current', JSON.stringify('show'));
      document.dispatchEvent(new CustomEvent('sp:program-changed', {detail:{source:'storage'}}));
    }""")
    page.locator("#pg-go").click()
    page.locator('#pg-zoom-bar [data-zoom="260"]').click()
    assert page.locator("#pg-items .pg-item").first.evaluate("el => el.offsetWidth") == 260
    page.locator('#pg-zoom-bar [data-zoom="0"]').click()
    check_card_controls(page)
    check_interactions(page)
    check_standby(page)
    for width, height in SIZES:
        page.set_viewport_size({"width": width, "height": height})
        for module in MODULES:
            page.locator(f'.tab[data-module="{module}"]').click()
            page.locator(f"#panel-{module}.active").wait_for()
            overflow = page.evaluate("""() => [...document.querySelectorAll(
              '#topbar,.panel.active,.panel.active .lib-toolbar,.pg-toolbar-clean,' +
              '.pg-showbar,#sidebar .side-head,.preview-head,#nav-rail .tabs,.panel.active .panel-toolbar'
            )].filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 1)
              .map(el => el.id || el.className)""")
            assert not overflow, (width, module, overflow)
            if module == "program":
                check_grid(page)
                page.keyboard.press("Alt+ArrowDown")
                assert page.locator("#pg-standby").is_visible()
                assert page.locator("#pg-standby").evaluate("el => el.scrollWidth <= el.clientWidth + 1")
                page.keyboard.press("Escape")
            if module in ("audio", "video", "lyrics", "talk"):
                page.keyboard.press("Control+f")
                assert page.locator(f"#{module}-search:focus").count(), module
                page.keyboard.press("Escape")
            if module == "transcribe":
                refine = page.locator("#tr-refine-go")
                refine.scroll_into_view_if_needed()
                refine.click(trial=True)
        print(f"{width}x{height} - {len(MODULES)} modules OK")
    check_split_order(page)
    assert not errors, errors


if __name__ == "__main__":
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(channel=getenv("SP_BROWSER", "msedge"), headless=True)
        outline = browser.new_page(viewport={"width": 1366, "height": 768})
        check_outline(outline)
        check_pad_standby(outline)
        outline.close()
        long_show = browser.new_page(viewport={"width": 1240, "height": 680})
        check_long_outline(long_show)
        long_show.close()
        run(browser.new_page(viewport={"width": 960, "height": 580}))
        check_touch_controls(browser.new_page(viewport={"width": 1440, "height": 880}, has_touch=True))
        browser.close()
