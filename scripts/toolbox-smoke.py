"""Exercise real DEV controls in a clean browser. Never connect to the desktop."""
import json
import os
from playwright.sync_api import expect, sync_playwright
from smoke_browser import chromium_executable


def exercise(page):
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.set_default_timeout(20000)
    expect.set_options(timeout=10000)
    page.goto(f"http://127.0.0.1:{int(os.environ['VIGIL_DEV_PORT'])}/", timeout=60000)
    covered = set()

    def button(name):
        return page.get_by_role("button", name=name, exact=True)

    def tool(name):
        target = button(name)
        if target.get_attribute("aria-pressed") != "true":
            target.click()
        expect(target).to_have_attribute("aria-pressed", "true")

    def round_trip(field, original, sample):
        field.fill(original)
        tool("滴管")
        field.click()
        expect(field).to_have_value(original + " " + sample)
        field.click()
        expect(field).to_have_value(original)
        tool("吸管")
        field.click()
        expect(field).to_have_value("")
        field.click()
        expect(field).to_have_value(original)
        covered.add(field.get_attribute("data-tool"))
        page.keyboard.press("Escape")

    button("开发者工具箱").click()
    button("场景").click()
    page.once("dialog", lambda dialog: dialog.accept())
    page.locator(".di-list button").filter(has_text="完整工作日").click()
    expect(page.locator(".dev-toolbox")).to_be_hidden()
    page.locator("[data-tour=orbit-action-0]").click()
    name = "完成英语听力练习"
    note = button("备注 " + name)
    badge = note.locator(".gt-badge")
    expect(badge).to_have_text("1")
    siblings = page.locator('[data-tool="notes"]:not([aria-label="备注 ' + name + '"])')
    expect(siblings.first).to_be_attached()
    initial = siblings.all_text_contents()
    tool("滴管")
    note.click()
    expect(badge).to_have_text("2")
    expect(page.locator('textarea[aria-label="备注"]')).to_have_count(0)
    assert siblings.all_text_contents() == initial
    tool("吸管")
    note.click()
    expect(badge).to_have_text("1")
    note.click()
    expect(badge).to_have_count(0)
    note.click()
    expect(badge).to_have_text("1")
    assert siblings.all_text_contents() == initial
    page.keyboard.press("Escape")
    note.click()
    note_dialog = page.get_by_role("dialog").filter(has=page.locator('textarea[aria-label="备注"]'))
    expect(note_dialog.get_by_text("先听第 3 段，标出漏听的关键词，再核对原文。", exact=True)).to_be_visible()
    covered.add(note.get_attribute("data-tool"))
    round_trip(page.locator('textarea[aria-label="备注"]'), "保留原文", "已核对原始记录，待补充访谈摘要。")
    expect(badge).to_have_text("1")
    page.keyboard.press("Escape")

    attachment = button("附件 " + name)
    for label in ["会议记录文件", "项目文件夹", "截图"]:
        tool("滴管")
        attachment.click()
        choices = page.locator(".dev-toolbox[data-choice=true] .di-list button")
        expect(choices).to_have_count(3)
        expect(attachment).to_have_text("附件")
        choices.filter(has_text=label).click()
        expect(attachment).to_have_text("附件 1")
        tool("吸管")
        attachment.click()
        expect(attachment).to_have_text("附件")
        expect(badge).to_have_text("1")
    covered.add(attachment.get_attribute("data-tool"))

    tool("滴管")
    button("重命名 " + name).click()
    changed = button("重命名 复核 · " + name)
    expect(changed).to_be_attached()
    tool("吸管")
    changed.click()
    expect(button("重命名 " + name)).to_be_attached()
    expect(badge).to_have_text("1")
    tool("滴管")
    split = button("拆解任务 " + name)
    split.click()
    child = button("备注 整理所需资料")
    expect(child).to_have_count(1)
    tool("吸管")
    split.click()
    expect(child).to_have_count(0)
    assert siblings.all_text_contents() == initial

    # Observe both ends of the time range, not just the button's presence.
    plan = button("计划时间 核对调研数据")
    other_plan = button("计划时间 " + name)
    expect(plan).to_contain_text("14:45")
    tool("滴管")
    plan.click()
    expect(plan).to_contain_text("15:00")
    expect(plan).to_contain_text("15:30")
    expect(other_plan).to_contain_text("09:30")
    tool("吸管")
    plan.click()
    expect(plan).to_contain_text("14:00")
    expect(plan).to_contain_text("14:45")
    expect(other_plan).to_contain_text("09:30")

    # A command with no independent data must not run its native click handler.
    settings = page.locator('[data-tour="orbit-settings-btn"]')
    for mode in ["滴管", "吸管"]:
        tool(mode)
        settings.click()
        expect(page.locator(".di-note")).to_have_text("操作控件，无独立数据")
        expect(page.locator("dialog:modal")).to_have_count(0)
        expect(note).to_be_visible()
    page.keyboard.press("Escape")
    page.keyboard.press("Control+k")
    search = page.locator("dialog.finder input[data-tool=search]")
    round_trip(search, "专注", "学习")
    expect(search).to_be_visible()
    page.keyboard.press("Escape")
    expect(search).to_be_hidden()
    expect(badge).to_have_text("1")
    assert not errors, errors
    print(json.dumps(sorted(covered)))


def check_warning_clock(page):
    page.add_init_script("""window.vigilDesktop = {
        onWarningData(fn) { window.sendWarning = secondsLeft =>
            fn({ kind: 'warning', targetName: 'Demo', detail: 'Test', secondsLeft }); }
    }""")
    page.goto(f"http://127.0.0.1:{int(os.environ['VIGIL_DEV_PORT'])}/#/warning")
    page.wait_for_function("typeof window.sendWarning === 'function'")
    page.clock.install(time=1700000000)
    page.clock.pause_at(1700000001)
    page.evaluate("sendWarning(3)")
    fill = page.locator(".native-warning-progress-fill")

    def scale():
        return fill.evaluate("el => new DOMMatrix(el.style.transform).a")

    page.clock.run_for(450)
    first = scale()
    page.evaluate("sendWarning(3)")
    page.clock.run_for(300)
    assert 0 < scale() < first < 1
    page.locator(".native-warning-pill").dispatch_event("click")
    page.clock.run_for(500)
    expect(page.locator(".native-warning-countdown-badge")).to_have_text("2s")
    page.clock.run_for(2000)
    assert scale() == 0
    page.evaluate("sendWarning(10)")
    assert scale() > 0.99


with sync_playwright() as playwright:
    browser = playwright.chromium.launch(executable_path=chromium_executable())
    try:
        check_warning_clock(browser.new_page())
        exercise(browser.new_page(viewport={"width": 1260, "height": 800}))
    finally:
        browser.close()
