"""Run with Python Playwright against npm run dev. Only the launcher IPC is simulated."""
import json
from pathlib import Path

from playwright.sync_api import expect, sync_playwright
from smoke_browser import chromium_executable


def main():
    info = Path(__file__).resolve().parents[1] / ".vigil-dev-server.json"
    port = json.loads(info.read_text(encoding="utf-8"))["port"]
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=chromium_executable())
        page = browser.new_page(viewport={"width": 320, "height": 480})
        page.add_init_script("""
          window.vigilLauncher = {
            subscribe(listener) {
              window.publish = (seconds, open = false) => listener({
                status: '守护中', tone: 'normal', timer: {mode: 'focus', seconds, endsAt: 0}
              }, open);
              return () => {};
            },
            send(action) {
              if (action === 'expand') {
                document.body.dataset.attempted = 'yes';
                if (window.ready) window.publish(0, true);
              }
            }
          };
        """)
        page.goto(f"http://127.0.0.1:{port}/#/launcher")
        ball = page.locator(".desktop-launcher")
        tag = page.get_by_role("button", name="快捷操作", exact=True)
        ball.hover()
        expect(page.locator("body")).to_have_attribute("data-attempted", "yes")
        page.evaluate("window.ready = true; window.publish(0)")
        expect(tag).to_have_text("已结束")
        expect(tag).to_have_attribute("aria-expanded", "true")
        page.evaluate("window.publish(0, false)")
        page.wait_for_timeout(600)
        expect(tag).to_have_attribute("aria-expanded", "false")
        page.evaluate("window.publish(1)")
        expect(tag).to_have_text("已暂停")
        page.evaluate("window.publish(0)")
        expect(tag).to_have_attribute("aria-expanded", "true")
        browser.close()


if __name__ == "__main__":
    main()
