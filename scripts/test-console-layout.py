"""用隔离的 Edge 检查主控窗口。仅加载本地前端，模拟 Tauri 和演出数据。"""

from pathlib import Path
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
    find('.pg-item[data-id="t2"] [data-op="del"]').click()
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


def run(page):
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
        browser = playwright.chromium.launch(channel="msedge", headless=True)
        run(browser.new_page(viewport={"width": 960, "height": 580}))
        browser.close()
