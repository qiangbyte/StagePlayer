"""运行前端和 UI 测试。recent 脚本会改页面缓存，每个脚本独占临时浏览器。"""
import json
import os
from pathlib import Path
import runpy
import socket
import subprocess
import sys
from urllib.request import urlopen

from playwright.sync_api import sync_playwright


def run_recent(script):
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 9223))
    init_console = runpy.run_path("scripts/test-console-layout.py")["init_console"]
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel=os.environ["SP_BROWSER"], args=[
            "--remote-debugging-port=9223", "--remote-debugging-address=127.0.0.1",
        ])
        try:
            init_console(browser.new_page())
            with urlopen("http://127.0.0.1:9223/json/list", timeout=5) as response:
                pages = [p["url"] for p in json.load(response) if p["type"] == "page"]
            if pages != ["http://stage.test/"]:
                raise RuntimeError("CDP 目标不是独占的测试页面")
            subprocess.run(["node", script], check=True, timeout=180)
        finally:
            browser.close()


if __name__ == "__main__":
    os.chdir(Path(__file__).resolve().parents[1])
    os.environ.setdefault("SP_BROWSER", "chrome")
    for pattern in ("test-*.mjs", "test-*.py"):
        for script in sorted(Path("scripts").glob(pattern)):
            print("Running", script, flush=True)
            if script.name.startswith("test-recent-"):
                run_recent(script)
            else:
                cmd = "node" if script.suffix == ".mjs" else sys.executable
                subprocess.run([cmd, script], check=True, timeout=180)
