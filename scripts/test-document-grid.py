"""在隔离的 Edge 上测试文稿网格。真实 pdf.js，模拟 Tauri 和 PPT 解析结果。"""

import re
from os import getenv
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

SRC = Path(__file__).resolve().parents[1] / "src"


def run(browser):
    page = browser.new_page(viewport={"width": 1366, "height": 768})
    page.set_default_timeout(10000)
    errors = []
    page.on("pageerror", lambda exc: errors.append(str(exc)))
    page.set_content("".join(
        f'<div style="break-before: page">Demo page {i}</div>' for i in range(1, 241)
    ))
    pdf = page.pdf()
    requests = []

    def serve(route):
        url = urlsplit(route.request.url)
        if url.netloc != "stage.test":
            return route.abort()
        if url.path == "/":
            html = (SRC / "index.html").read_text(encoding="utf8")
            html = re.sub(r"<script\b.*?</script>", "", html, flags=re.S)
            return route.fulfill(content_type="text/html", body=html)
        if url.path == "/demo.pdf":
            requests.append(url.path)
            return route.fulfill(content_type="application/pdf", body=pdf)
        asset = (SRC / url.path.lstrip("/")).resolve()
        if not asset.is_relative_to(SRC) or not asset.is_file():
            return route.fulfill(status=404)
        if asset.suffix in (".mjs", ".js"):
            return route.fulfill(path=asset, content_type="application/javascript")
        return route.fulfill(path=asset)

    page.route("**/*", serve)
    page.goto("http://stage.test/")
    page.evaluate("""async () => {
        const library = Array.from({length:240}, (_, i) => ({path: 'extra'+i+'.pptx', name:'Extra '+i}));
        localStorage.setItem('sp.ppt.paths', JSON.stringify([
          {path:'demo.pdf',name:'Renamed'},'demo.pptx','slow.pptx','bad.pptx',...library,
        ]));
        localStorage.setItem('sp.pdf.paths', JSON.stringify([{path:'demo.pdf',name:'Old'}, 'legacy.pdf']));
        localStorage.setItem('sp.media.labels', JSON.stringify({'demo.pptx':'Existing'}));
        window.labelWrites = 0;
        const util = await import('/js/util.js');
        util.setLsWriteHook(key => { if (key === 'sp.media.labels') labelWrites++; });
        window.sent = [];
        window.__TAURI__ = {
          event: {listen: async () => {}, emit: async (event, data) => {
            if (event === 'output:set') sent.push([data.kind, data.index, data.overlay?.text]);
          }},
          core: {convertFileSrc: path => '/' + path, invoke: async (cmd, args) => {
            if (cmd === 'import_media') return args.path;
            if (cmd !== 'parse_pptx') return null;
            if (args.path === 'slow.pptx') await new Promise(resolve => window.resume = resolve);
            if (args.path === 'bad.pptx') throw Error('bad');
            const slides = Array.from({length:240}, (_,i) => ({
              text_boxes: [{x:5,y:10,w:90,h:80,lines:[{text:args.path+' '+(i+1)}]}],
            }));
            return {slide_width:1600,slide_height:900,slides};
          }},
        };
        const workspace = await import('/js/workspace.js');
        workspace.switchModule('ppt');
        window.ppt = await import('/js/ppt.js');
        window.grid = document.querySelector('#ppt-grid');
        ppt.initPpt();
        (await import('/js/pdf.js')).initPdf();
        ppt.pptSelectDoc(0);
    }""")

    def check_grid(selector):
        # 等到视口内每格有图，再检查屏外页没有常驻。
        page.wait_for_function("""selector => {
          const bounds = grid.getBoundingClientRect();
          return grid.children.length === 240 && [...grid.children].every(cell => {
            const rect = cell.getBoundingClientRect();
            return rect.bottom <= bounds.top || rect.top >= bounds.bottom || cell.querySelector(selector);
          });
        }""", arg=selector)
        assert page.locator("#ppt-grid .thumb-num").count() == 240
        count = page.locator("#ppt-grid " + selector).count()
        assert 0 < count < 80, count
        print(selector, "mounted:", count, "/ 240")

    check_grid("canvas")
    assert page.evaluate("labelWrites") == 1
    assert page.evaluate("JSON.parse(localStorage['sp.media.labels'])['demo.pdf']") == "Renamed"
    docs = page.evaluate("ppt.getPptRemoteState().docs")
    assert len(docs) == 245
    assert [docs[i]["name"] for i in (0, 1, -2, -1)] == ["Renamed", "Existing", "Extra 239", "legacy"]
    assert page.evaluate("ppt.getPptRemoteState().total") == 240
    page.evaluate("grid.scrollTop = grid.scrollHeight")
    page.wait_for_selector("#ppt-grid .thumb-cell:last-child canvas")
    check_grid("canvas")
    assert not page.locator("#ppt-grid .thumb-cell:first-child canvas").count()
    page.evaluate("ppt.pptJumpPage(50); ppt.pptJumpPage(0); ppt.pptNavigate(1)")
    page.wait_for_function("sent.at(-1)?.[1] === 1")
    assert page.locator("#ppt-grid .active .thumb-num").inner_text() == "2"
    page.locator("#ppt-edit-page").click()
    page.wait_for_selector("#pdf-correction, #page-edit-ta")
    if page.locator("#pdf-correction").count():
        page.locator("#pdf-correction [data-overlay]").click()
    editor = page.locator("#page-edit-ta")
    assert "Demo page 2" in editor.input_value()
    # 等待编辑器首帧初始化光标，避免它覆盖 Playwright 的全选。
    page.wait_for_function("document.activeElement === document.querySelector('#page-edit-ta')")
    editor.fill("Updated text")
    editor.press("Control+Enter")
    page.wait_for_function("sent.at(-1)?.[2] === 'Updated text'")
    assert page.locator("#ppt-grid .active .page-text-overlay").inner_text() == "Updated text"
    # 节目单生成小图时应保留角标和叠字，且共享同一本 PDF。
    assert page.evaluate("""async () => {
        const thumbs = await import('/js/program-thumbs.js');
        const workspace = await import('/js/workspace.js');
        workspace.switchModule('program');
        const box = document.querySelector('#pg-items');
        box.innerHTML = '<div class="pg-item" data-id="test"><div class="pg-thumb"><span class="pg-corner-num">2</span></div></div>';
        thumbs.bindThumbsHost({
          curEvent: () => ({items: [{id:'test',type:'pdf',path:'demo.pdf',page:1}]}),
          viewMode: () => 'grid', syncItemRemain() {}, syncCueCountdowns() {},
        });
        await thumbs.fillItemThumbs();
        const standby = document.createElement('div');
        standby.className = 'pg-thumb';
        document.body.append(standby);
        const before = sent.length;
        thumbs.bindThumbsHost({viewMode: () => 'list'});
        const rendered = await thumbs.mountStandbyThumb(standby, {type:'pdf', path:'demo.pdf', page:1});
        const overlay = standby.querySelector('.page-text-overlay')?.textContent;
        standby.remove();
        const ok = box.querySelector('img')?.src.startsWith('data:image/jpeg')
          && rendered && overlay === 'Updated text' && sent.length === before
          && box.querySelector('.pg-corner-num')?.textContent === '2'
          && box.querySelector('.page-text-overlay')?.textContent === 'Updated text';
        workspace.switchModule('ppt');
        return ok;
    }""")
    assert len(requests) == 1, "Editing reopened the PDF"

    page.evaluate("ppt.pptJumpPage(239)")
    page.wait_for_selector("#ppt-grid .thumb-cell:last-child canvas")
    page.evaluate("ppt.pptSelectDoc(2)")
    assert page.locator("#ppt-grid .thumb-cell").count() == 0
    page.evaluate("ppt.pptSelectDoc(1); resume()")
    check_grid(".slide-canvas")
    assert page.evaluate("grid.scrollTop") == 0
    assert page.locator("#ppt-grid .thumb-cell:first-child .slide-canvas").inner_text() == "demo.pptx 1"
    page.evaluate("ppt.pptJumpPage(239)")
    page.wait_for_selector("#ppt-grid .active .slide-canvas")
    assert page.evaluate("sent.at(-1).slice(0,2)") == ["ppt", 239]
    assert page.evaluate("""async () => {
        const {mountStandbyThumb} = await import('/js/program-thumbs.js');
        const standby = document.createElement('div');
        standby.className = 'pg-thumb';
        document.body.append(standby);
        const before = sent.length;
        const ok = await mountStandbyThumb(standby, {type:'ppt', path:'demo.pptx', page:3});
        const title = standby.querySelector('.slide-canvas')?.textContent;
        standby.remove();
        return ok && title.trim() === 'demo.pptx 4' && sent.length === before;
    }""")
    page.evaluate("ppt.pptSelectDoc(3)")
    page.wait_for_selector("#ppt-grid .empty-tip:has-text('无法打开')")
    # 模拟慢页，主动阻塞渲染，验证并发上限与滚动、销毁时的取消。
    page.evaluate("""async () => {
        const {observeDocumentThumbs} = await import('/js/document-thumbs.js');
        grid.replaceChildren(...Array.from({length:240}, (_,i) => {
          const cell = document.createElement('div');
          cell.className = 'thumb-cell';
          cell.dataset.i = i;
          return cell;
        }));
        window.started = [];
        window.cancelled = [];
        window.stopTest = observeDocumentThumbs(grid, (_,i,signal) => new Promise(resolve => {
          started.push(i);
          signal.addEventListener('abort', () => { cancelled.push(i); resolve(); });
        }));
    }""")
    page.wait_for_function("started.length >= 2")
    page.evaluate("grid.scrollTop = grid.scrollHeight")
    page.wait_for_function("started.some(i => i > 200)")
    assert page.evaluate("started.length === 4 && cancelled.length === 2")
    page.evaluate("stopTest()")
    assert page.evaluate("cancelled.length") == 4
    # 已打开并缓存的 PDF 从统一文稿库删除后，重新拖入应恢复且仅出现一次。
    page.locator('#ppt-docs [title="demo.pdf"] [data-act="del"]').dispatch_event('click')
    assert not page.locator('#ppt-docs [title="demo.pdf"]').count()
    page.evaluate("""() => document.dispatchEvent(new CustomEvent('sp:drop-files',
      {detail:{module:'ppt',paths:['demo.pdf','demo.pdf']}}))""")
    page.wait_for_function("""() => document.querySelector('#ppt-docs .active[title="demo.pdf"] .fi-badge')?.textContent==='240页'""")
    assert page.locator('#ppt-docs [title="demo.pdf"]').count()==1
    assert not errors, errors
    assert page.locator('#ppt-docs [title="demo.pptx"]').count()==1
    page.evaluate("""() => document.dispatchEvent(new CustomEvent('sp:drop-files',
      {detail:{module:'ppt',paths:['other/demo.pptx']}}))""")
    page.get_by_role("button",name="保留两份").click()
    assert page.locator('#ppt-docs [title="other/demo.pptx"]').count()==1
    assert page.locator('#ppt-docs [title="demo.pptx"]').count()==1
    assert not errors, errors
    print("PDF remove and reimport, same name across formats and keep both PASS")


if __name__ == "__main__":
    with sync_playwright() as pw:
        with pw.chromium.launch(channel=getenv("SP_BROWSER", "msedge"), headless=True) as edge:
            run(edge)
