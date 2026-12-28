"""Exercise the real blocked page with isolated extension and bridge fixtures."""
from smoke_browser import chromium_executable
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

with sync_playwright() as playwright:
    browser = playwright.chromium.launch(executable_path=chromium_executable())
    page = browser.new_page(viewport={"width": 390, "height": 700})
    page.add_init_script("""
        window.removed = [];
        window.browser = {
          storage: { local: { get: async () => ({bridgeToken: 'fixture'}) } },
          tabs: { getCurrent: async () => ({id: 7}), remove: async id => removed.push(id) }
        };
    """)
    requests = []

    def focus(route):
        req = route.request
        requests.append((req.method, req.headers.get('x-vigil-bridge-token'), req.post_data))
        route.fulfill(status=403 if len(requests) == 1 else 200,
                      json={'ok': len(requests) > 1},
                      headers={'Access-Control-Allow-Origin': '*'})

    page.route('http://127.0.0.1:47821/v1/focus-app', focus)
    page.goto((Path(__file__).resolve().parents[1] / 'extension/blocked.html').as_uri())
    button = page.locator('#btn-back')
    button.click()
    expect(page.locator('#hint')).to_contain_text('Bridge Token')
    assert page.evaluate('removed') == []
    page.keyboard.press('Escape')
    page.wait_for_function('removed.length === 1', timeout=4000)
    assert page.evaluate('removed') == [7]
    assert requests == [('POST', 'fixture', None)] * 2
    page.reload()
    page.set_viewport_size({"width": 1100, "height": 740})
    button.click()
    page.wait_for_function('removed.length === 1', timeout=4000)
    assert len(requests) == 3
    browser.close()
