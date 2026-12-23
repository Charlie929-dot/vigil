"""Run after npm run build:web with Python Playwright. Uses only a temporary browser profile."""
import functools
import http.server
import os
from pathlib import Path
import shutil
import threading

from playwright.sync_api import expect, sync_playwright


class Static(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


dist = Path(__file__).resolve().parents[1] / 'dist'
handler = functools.partial(Static, directory=str(dist))
with http.server.ThreadingHTTPServer(('127.0.0.1', 0), handler) as server, sync_playwright() as pl:
    threading.Thread(target=server.serve_forever, daemon=True).start()
    origin = f'http://127.0.0.1:{server.server_port}'
    browser = pl.chromium.launch(executable_path=os.getenv('VIGIL_CHROMIUM') or shutil.which('chromium'))
    page = browser.new_page(viewport={'width': 640, 'height': 620})
    page.set_default_timeout(7000)
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.expose_function('forbidden', lambda action: errors.append(action))
    page.add_init_script("""if (window.parent !== window) {
        for (const [api, key] of [[Storage.prototype, 'setItem'], [Storage.prototype, 'removeItem'],
                [Storage.prototype, 'clear'], [Storage.prototype, 'getItem'], [IDBFactory.prototype, 'open'],
                [navigator.clipboard, 'writeText'], [window, 'fetch'], [window, 'WebSocket']]) {
            api[key] = function () { window.forbidden(key); throw Error(key); };
        }
    }""")
    page.goto(origin)
    page.locator('.explore-launch').click()
    all_features = page.locator('.explore-tabs button').filter(has_text='全部')
    all_features.click()
    expect(page.locator('.explore-card-main')).to_have_count(int(all_features.locator('span').inner_text()))
    frame = page.frame_locator('.tour-window iframe')

    def demo(label):
        all_features.click()
        page.locator('.explore-card-main').filter(has_text=label).first.click()
        expect(frame.locator('.tour-card')).to_be_visible()

    def click(target):
        frame.locator(f'[data-tour="{target}"]').click()

    def leave():
        page.get_by_role('button', name='退出演示', exact=True).click()
        expect(page.locator('.tour-window')).to_have_count(0)

    for width in (960, 440):
        page.set_viewport_size({'width': width, 'height': 740})
        if not page.locator('dialog.explore').is_visible():
            page.keyboard.press('F1')
        demo('夜间宵禁与宽限')
        click('orbit-action-2')
        click('rules-tab-0')
        frame.get_by_text('收起指引', exact=True).click()
        weekend = frame.get_by_label('周末宵禁开始时间')
        weekend.fill('23:30')
        weekend.focus()
        expect(weekend).to_have_value('23:30')
        assert weekend.evaluate('el => el.scrollWidth <= el.clientWidth')
        leave()
        page.keyboard.press('F1')
        demo('同步今日目标')
        click('orbit-action-5')
        frame.get_by_text('收起指引', exact=True).click()
        card = frame.locator('.companion-agent-card.is-active').first
        expect(card).to_be_visible()
        assert card.evaluate('''el => el.scrollWidth <= el.clientWidth &&
            el.querySelector('.chip').getBoundingClientRect().bottom <=
            el.querySelector('.companion-agent-actions').getBoundingClientRect().top''')
        frame.locator('.companion-stack').get_by_text('复制目标同步提示词', exact=True).click()
        notice = frame.locator('.tour-clipboard')
        expect(notice).to_be_visible()
        assert notice.evaluate('''el => el.scrollWidth <= el.clientWidth &&
            el.querySelector('strong').getBoundingClientRect().bottom <=
            el.querySelector('span').getBoundingClientRect().top''')
        leave()
    page.set_viewport_size({'width': 640, 'height': 620})
    page.keyboard.press('F1')
    demo('小悬浮球更新提醒')
    click('orbit-action-0')
    click('minimize-btn')
    expect(frame.locator('.launcher-update')).to_be_visible()
    frame.locator('.desktop-launcher').hover()
    frame.get_by_role('button', name='有更新', exact=True).click()
    update = frame.locator('[data-tour="settings-update-backup"]')
    expect(update).to_be_in_viewport()
    update.get_by_text('下载 v').click()
    update.get_by_text('模拟安装并重启').click()
    expect(update).to_contain_text('已是最新')
    leave()
    page.keyboard.press('F1')
    demo('自由心流与弹性休息')
    click('orbit-action-0')
    click('timer-flow')
    click('timer-primary-btn')
    click('timer-demo-advance')
    click('timer-finish')
    expect(frame.locator('.ag-time')).to_have_text('05:00')
    expect(frame.locator('.afterglow-stats-pill')).to_contain_text('75 分钟')
    frame.get_by_role('button', name='跳过休息', exact=True).click()
    expect(frame.locator('.ag-time')).to_have_text('00:00')
    leave()
    page.keyboard.press('F1')
    demo('按时结束与截止时刻')
    click('orbit-action-0')
    click('timer-deadline')
    click('timer-primary-btn')
    click('timer-demo-advance')
    click('timer-primary-btn')
    expect(frame.locator('.ag-cycle-hint')).to_contain_text('已暂停记录')
    expect(frame.locator('.ag-time')).to_have_text('25:00', timeout=6500)
    leave()
    page.keyboard.press('F1')
    demo('番茄计时与节律')
    click('orbit-action-0')
    click('timer-edit')
    minutes = frame.get_by_role('spinbutton', name='分钟')
    seconds = frame.get_by_role('spinbutton', name='秒', exact=True)
    minutes.press_sequentially('17')
    seconds.press_sequentially('35')
    seconds.press('Enter')
    expect(frame.locator('.ag-time')).to_have_text('17:35')
    click('timer-edit')
    minutes.press('End')
    expect(seconds).to_have_attribute('aria-valuemax', '0')
    minutes.press('Escape')
    expect(frame.locator('.ag-time')).to_have_text('17:35')
    click('timer-duration-btn')
    frame.get_by_text('深度 45/10', exact=True).click()
    click('timer-duration-close')
    click('timer-primary-btn')
    expect(frame.locator('[data-tour="timer-primary-btn"]')).to_have_text('暂停')
    expect(frame.locator('.ag-time-edit')).to_have_count(0)
    leave()
    page.get_by_text('稍后配置，直接开始', exact=True).click()
    page.locator('[data-tour="orbit-action-0"]').click()
    expect(page.locator('.ag-time')).to_have_text('25:00')
    page.locator('[data-tour="goals-input"] textarea').fill('已有目标')
    page.locator('[data-tour="goal-submit-btn"]').click()
    expect(page.locator('.gt-item')).to_contain_text('已有目标')
    page.locator('[data-tour="timer-primary-btn"]').click()
    expect(page.locator('[data-tour="timer-primary-btn"]')).to_have_text('暂停')
    page.keyboard.press('Control+k')
    page.locator('.finder input').fill('微步骤')
    page.get_by_text('演示 · 今日目标与微步骤', exact=True).click()
    before = page.evaluate('JSON.stringify(localStorage)')
    click('orbit-action-0')
    expect(frame.locator('.gt-item')).to_have_count(0)
    click('goal-submit-btn')
    click('goal-real-split')
    click('goal-real-subsubmit')
    expect(frame.locator('.gt-item')).to_have_count(2)
    page.get_by_role('button', name='重新体验', exact=True).click()
    click('orbit-action-0')
    expect(frame.locator('.gt-item')).to_have_count(0)
    leave()
    page.keyboard.press('F1')
    demo('浏览器扩展连接')
    click('orbit-action-5')
    click('settings-tab-extension')
    frame.get_by_text('收起指引', exact=True).click()
    extension = frame.locator('[data-tour="settings-extension"]')
    extension.get_by_role('button', name='Firefox', exact=True).click()
    launch = extension.get_by_text('模拟打开 Firefox 扩展管理页', exact=True)
    launch.click()
    expect(extension).to_contain_text('已模拟打开 about:addons')
    expect(extension).to_contain_text('未连接')
    extension.get_by_role('checkbox').check()
    launch.click()
    expect(extension).to_contain_text('未找到浏览器')
    extension.get_by_role('checkbox').uncheck()
    extension.get_by_text('模拟加载扩展并连接', exact=True).click()
    expect(extension).to_contain_text('已连接 ✓')
    frame.get_by_text('复制令牌', exact=True).click()
    expect(frame.locator('.tour-clipboard')).to_be_visible()
    leave()
    expect(page.locator('[data-tour="timer-primary-btn"]')).to_have_text('暂停')
    expect(page.locator('.gt-item')).to_contain_text('已有目标')
    assert before == page.evaluate('JSON.stringify(localStorage)')
    assert not errors, errors
    browser.close()
    server.shutdown()
    print('Exploration isolation passed')
