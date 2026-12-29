"""Run with Python Playwright against a local npm run dev preview, using an isolated profile."""
import datetime
import json
import os
import re
from pathlib import Path

from playwright.sync_api import TimeoutError as PlaywrightTimeoutError, expect, sync_playwright

from smoke_browser import chromium_executable


def dev_url():
    port = os.getenv("VIGIL_DEV_PORT")
    if not port:
        port_file = Path(__file__).resolve().parents[1] / ".vigil-dev-server.json"
        try:
            data = json.loads(port_file.read_text(encoding="utf-8"))
            if isinstance(data.get("port"), int):
                port = str(data["port"])
        except (OSError, ValueError):
            pass
    return f"http://127.0.0.1:{int(port or 4173)}/"


def start_study(page, errors):
    page.goto(dev_url(), timeout=30000)
    try:
        page.get_by_text("专注学习", exact=True).last.click()
    except PlaywrightTimeoutError as exc:
        if errors:
            raise AssertionError(f"Onboarding failed to render: {errors}") from exc
        raise
    page.get_by_text("跳过摘要，直接开始", exact=True).click()


with sync_playwright() as playwright:
    browser = playwright.chromium.launch(executable_path=chromium_executable())
    page = browser.new_page(viewport={"width": 1250, "height": 720})
    page.set_default_timeout(5000)
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    start_study(page, errors)
    page.get_by_text("助手同步演示", exact=True).click()
    page.get_by_role("tab", name="目标同步", exact=True).click()
    trial = page.get_by_text("试运行单项修改", exact=True)
    page.get_by_text("模拟桌面离线", exact=True).click()
    expect(trial).to_be_disabled()
    expect(page.get_by_role("button", name="专注复盘", exact=True)).to_be_disabled()
    expect(page.get_by_text("查看本次调用随附的今日目标与备注", exact=True)).to_be_hidden()
    page.get_by_text("恢复在线", exact=True).click()
    expect(trial).to_be_enabled()
    trial.click()
    expect(page.get_by_text("桌面试运行通过", exact=False)).to_be_visible()
    expect(page.get_by_text("手写目标 · 英语学习", exact=False)).to_contain_text("先听第 3 段，再核对原文")
    page.keyboard.press("Escape")
    expect(trial).to_be_hidden()
    page.keyboard.press("Alt+1")
    card = page.locator(".afterglow-stage.card")
    card_box = card.bounding_box()
    assert card_box
    # Card blank-space click toggles pure / non-pure cleanly.
    page.mouse.click(card_box["x"] + 20, card_box["y"] + card_box["height"] / 2)
    expect(card).to_have_class(re.compile(r"\bis-pure\b"))
    page.mouse.click(card_box["x"] + 20, card_box["y"] + card_box["height"] / 2)
    expect(card).not_to_have_class(re.compile(r"\bis-pure\b"))
    # Open "更多" on card and directly enter fullscreen to verify popover state never blocks blank clicks in Zen.
    card.locator(".afterglow-footer [popoverTarget]").click()
    page.get_by_label("进入沉浸模式", exact=True).click()
    zen = page.locator(".zen-backdrop")
    zstage = zen.locator(".afterglow-stage.is-zen")
    expect(zen).to_be_visible()
    expect(zen.locator(".ag-window-tools > button:last-child")).to_have_attribute("data-tour", "zen-exit-btn")
    expect(zen.locator(".afterglow-top button")).to_have_count(2)
    expect(zen.locator(".afterglow-footer [data-tour=zen-pure-btn]")).to_be_visible()
    # Blank-space click in Zen toggles pure chrome hidden / visible even after card popover transition.
    page.mouse.click(36, 360)
    expect(zstage).to_have_class(re.compile(r"\bis-pure-chrome-hidden\b"))
    page.mouse.click(36, 360)
    expect(zstage).not_to_have_class(re.compile(r"\bis-pure-chrome-hidden\b"))
    more = zen.locator(".afterglow-footer [popoverTarget]")
    more.click()
    expect(zen.locator(".ag-more-panel")).to_be_visible()
    # Clicking blank space to dismiss "更多" must not immediately hide chrome.
    page.mouse.click(36, 360)
    expect(zen.locator(".ag-more-panel")).to_be_hidden()
    expect(zstage).not_to_have_class(re.compile(r"\bis-pure-chrome-hidden\b"))
    # Exit pure mode back to normal Zen before lock checks.
    zen.locator('[data-tour="zen-pure-btn"]').click()
    expect(zstage).not_to_have_class(re.compile(r"\bis-pure\b"))
    more.click()
    expect(zen.locator(".ag-more-panel")).to_be_visible()
    page.keyboard.press("Escape")
    expect(zen.locator(".ag-more-panel")).to_be_hidden()
    expect(zen).to_be_visible()
    lock = zen.locator('[data-tour="zen-lock-btn"]')
    lock.click()
    expect(lock).to_have_attribute("aria-pressed", "true")
    expect(lock).to_have_text("")
    expect(zstage).to_have_class(re.compile(r"\bis-locked\b"))
    # While locked, mouse blank-space clicks still toggle pure / controls; keyboard input is swallowed without waking pure mode.
    page.mouse.click(36, 360)
    expect(zstage).to_have_class(re.compile(r"\bis-pure-chrome-hidden\b"))
    page.keyboard.press("Escape")
    page.keyboard.press("Space")
    page.keyboard.press("a")
    expect(zstage).to_have_class(re.compile(r"\bis-pure-chrome-hidden\b"))
    page.mouse.click(36, 360)
    expect(zstage).not_to_have_class(re.compile(r"\bis-pure-chrome-hidden\b"))
    zen.locator('[data-tour="zen-pure-btn"]').click()
    expect(zstage).not_to_have_class(re.compile(r"\bis-pure\b"))
    zen.locator('[data-tour="zen-exit-btn"]').click(force=True)
    expect(zen).to_be_visible()
    expect(lock).to_have_attribute("aria-pressed", "true")
    page.keyboard.down("Escape")
    page.wait_for_timeout(300)
    page.keyboard.up("Escape")
    expect(lock).to_have_attribute("aria-pressed", "true")
    expect(zen).to_be_visible()
    # Short press on unlock icon does not unlock; long press (1.8s+) unlocks without triggering stage click.
    lock.click(delay=120)
    expect(lock).to_have_attribute("aria-pressed", "true")
    lock.click(delay=2100)
    expect(lock).to_have_attribute("aria-pressed", "false")
    expect(zen).to_be_visible()
    expect(zen.locator(".is-pure")).to_have_count(0)
    for width in (800, 1250):
        page.set_viewport_size({"width": width, "height": 720})
        assert zen.bounding_box() == {"x": 0, "y": 0, "width": width, "height": 720}
    page.keyboard.press("Escape")
    expect(zen).to_be_hidden()
    expect(page.locator("html")).to_have_css("scrollbar-gutter", "stable")
    minimize = page.locator('.orbit-tools [aria-label="最小化"]')
    expect(minimize).to_be_visible()
    for width in (1001, 640, 1250):
        page.set_viewport_size({"width": width, "height": 720})
        bounds = minimize.bounding_box()
        assert bounds and bounds["x"] + bounds["width"] <= width - 12
        minimize.click(trial=True)
    minimize.click()
    tag = page.locator(".dev-ball-host .desktop-launcher-tag")
    expect(tag).to_be_visible()
    page.locator(".dev-ball-host .desktop-launcher").click()
    page.get_by_role("button", name="快速查找", exact=True).click()
    finder = page.locator(".finder input")
    finder.fill("新增 目标")
    finder.press("Enter")
    board = page.locator(".gt-board")
    field = board.get_by_label("新增今日小目标")
    rows = board.locator(".gt-live .gt-label")

    expect(field).to_be_focused()
    field.fill("整理笔记\n复习章节")
    board.get_by_text("保留为一条", exact=True).click()
    field.fill("整理笔记\n复习第二章")
    expect(board.get_by_text("按行拆分", exact=True)).to_be_visible()
    field.fill("")
    field.fill("阅读\n记录")
    expect(board.get_by_text("保留为一条", exact=True)).to_be_visible()
    field.fill("")

    field.fill("跨页草稿")
    board.locator(".gt-views button").filter(has_text="以后").click()
    expect(board.locator("[data-tour=goal-submit-btn]")).to_contain_text("添加到今日")
    page.keyboard.press("Control+k")
    finder.fill("专注回顾")
    finder.press("Home")
    assert finder.evaluate("el => el.selectionStart") == 0
    finder.press("End")
    assert finder.evaluate("el => el.selectionStart") == 4
    finder.press("Enter")
    expect(page.locator("main.workspace")).to_have_attribute("data-view", "review")
    page.keyboard.press("Control+k")
    finder.fill("新增目标")
    finder.press("Enter")
    expect(field).to_have_value("跨页草稿")
    page.set_viewport_size({"width": 480, "height": 760})
    page.get_by_text("时间表", exact=True).filter(visible=True).first.click()
    expect(field).to_be_hidden()
    page.keyboard.press("Control+k")
    finder.fill("新增目标")
    finder.press("Enter")
    expect(field).to_be_focused()
    expect(field).to_have_value("跨页草稿")
    field.fill("")
    page.set_viewport_size({"width": 1250, "height": 720})

    def tab(label):
        board.locator(".gt-views button").filter(has_text=label).click()

    def button(label):
        return board.get_by_role("button", name=label, exact=True).first

    def add(name):
        field.fill(name)
        field.press("Control+Enter")
        expect(rows.filter(has_text=name)).to_have_count(1)
        expect(field).to_be_focused()

    page.locator(".dev-tb-event-btn").click()
    page.get_by_text("计划提醒（模拟）", exact=True).click()
    preview = page.locator(".dev-reminder-layer")
    preview.get_by_text("多条 + 子任务", exact=True).click()
    trigger = preview.locator(".reminder-expand")
    trigger.click()
    preview.get_by_label("标记完成 背诵英语单词").click()
    expect(preview.locator(".plan-reminder:not(.is-multi)")).to_be_visible()
    original_size = page.viewport_size
    for width in (1250, 421, 420, 410):
        page.set_viewport_size({"width": width, "height": original_size["height"]})
        clock = preview.locator(".plan-reminder-meta svg").bounding_box()
        children = preview.locator(".plan-reminder-group-children").bounding_box()
        assert abs(clock["x"] - children["x"]) < 1, (width, clock, children)
    page.set_viewport_size(original_size)
    expect(preview.locator(".reminder-collapse")).to_be_focused()
    preview.get_by_label("标记完成 整理本周数据").click()
    expect(preview.locator(".plan-reminder-child")).to_have_count(0)
    expect(preview.locator(".reminder-collapse")).to_be_focused()
    page.keyboard.press("Escape")
    expect(trigger).to_be_focused()
    trigger.click()
    preview.get_by_text("忽略", exact=True).click()
    expect(trigger).to_have_count(0)
    preview.locator(".dev-inject-close").click()
    print("PASS reminder focus")

    # A long multiline draft scrolls in place. Tomorrow is separate from today's work.
    field.fill("客户回访")
    initial = field.bounding_box()["height"]
    field.press("Shift+Enter")
    field.press_sequentially("notes")
    expect(field).to_have_value("客户回访\nnotes")
    assert field.bounding_box()["height"] > initial
    field.fill("跟进\n" * 16)
    assert field.evaluate("el => el.scrollHeight > el.clientHeight && el.clientHeight <= 138")
    long_title = "客户回访\n确认报价" * 8
    field.fill(long_title)
    button("保留为一条").click()
    button("明天").click()
    field.press("Control+Enter")
    expect(board.locator(".gt-day-heading")).to_contain_text("明天")
    expect(rows.first).to_have_text(long_title)
    assert rows.first.evaluate("""el => getComputedStyle(el).whiteSpace === 'nowrap'
        && getComputedStyle(el).textOverflow === 'ellipsis' && el.scrollWidth > el.clientWidth""")
    rows.first.hover()
    expect(board.locator(".gt-preview")).to_be_visible()
    expect(board.locator(".gt-preview")).to_contain_text(long_title)
    expect(button("明天")).to_have_attribute("aria-pressed", "true")
    tab("今日")
    expect(rows).to_have_count(0)
    tab("以后")
    board.locator(".gt-live .gt-more").first.click()
    button("安排日期").click()
    board.get_by_role("group", name="快捷改期").get_by_role("button", name="今天", exact=True).click()
    expect(board.locator(".gt-views button[aria-pressed=true]")).to_contain_text("今日")
    board.locator(".gt-live .gt-more").first.click()
    button("安排日期").click()
    board.get_by_role("group", name="快捷改期").get_by_role("button", name="明天", exact=True).click()
    expect(board.locator(".gt-toast")).to_contain_text("已延期 1 项到明天")
    tab("以后")
    expect(board.locator(".gt-day-heading")).to_contain_text("明天")
    tab("今日")
    print("PASS multiline / scroll / tomorrow / move")

    # Unfinished work from yesterday is carried into today, focusable, and quick to reschedule.
    yesterday = (datetime.date.today() - datetime.timedelta(days=1)).isoformat()
    field.fill("昨日遗留")
    board.get_by_label("目标日期").fill(yesterday)
    button("按日期添加").click()
    rollover = board.locator(".gt-rollover")
    expect(rollover).to_contain_text("昨日未完成 · 1 项已带入今日")
    expect(board.get_by_role("button", name=re.compile("(加入专注|取消专注选择) 昨日遗留"))).to_be_enabled()
    board.locator(".gt-daychip").first.click()
    custom = board.get_by_label("自定义日期")
    custom.click()
    assert custom.evaluate("el => el.matches(':open')")
    page.keyboard.press("Escape")
    board.get_by_role("group", name="快捷改期").get_by_role("button", name="明天", exact=True).click()
    expect(board.locator(".gt-toast")).to_contain_text("已延期 1 项到明天")
    board.locator(".gt-toast button").click()
    expect(rollover).to_contain_text("昨日未完成")
    button("整理").click()
    expect(board.locator(".gt-triage")).to_contain_text("已选 1 项")
    batch_date = board.get_by_label("批量自定义日期")
    batch_date.click()
    assert batch_date.evaluate("el => el.matches(':open')")
    page.keyboard.press("Escape")
    button("全部顺延").click()
    expect(rollover).to_have_count(0)
    expect(rows.filter(has_text="昨日遗留")).to_have_count(1)
    board.get_by_role("button", name="标记完成 昨日遗留").click()
    expect(rows).to_have_count(0)
    print("PASS rollover / quick reschedule / undo / batch")

    # Morning capture, splitting work, folding, and finding a nested task.
    add("写提案")
    board.locator(".gt-live .gt-att").first.click()
    expect(board.locator(".gt-library")).to_contain_text("网页模拟")
    button("添加文件").click()
    button("编辑副本").click()
    button("回存副本").click()
    button("历史版本").click()
    expect(board.locator(".gt-library")).to_contain_text("原件基线")
    button("对比").click()
    expect(board.locator(".gt-library pre")).to_contain_text("记录草稿")
    button("返回资料").click()
    button("移除").click()
    board.get_by_role("button", name="已移除 (1)").click()
    button("恢复关联").click()
    expect(button("恢复关联")).to_have_count(0)
    page.keyboard.press("Escape")
    print("PASS attachment preview / history / restore")
    button("拆解任务 写提案").click()
    step = page.get_by_label("子任务名称", exact=True)
    raw = "核对项目进度。" * 90
    step.fill(raw)
    step.press("Enter")
    page.reload(timeout=30000)
    page.get_by_role("button", name=re.compile("^今日专注")).first.click()
    button("拆解任务 写提案").click()
    expect(page.get_by_label("暂存项 1", exact=True)).to_have_value(raw)
    page.get_by_label("移除暂存项 1", exact=True).click()
    step.fill("查报价")
    step.press("Enter")
    step.fill("整理交付日期")
    step.evaluate("el => el.setSelectionRange(2, 4)")
    for label in ["放大编辑区", "还原编辑区"]:
        page.get_by_role("button", name=label, exact=True).click()
        expect(step).to_be_focused()
        expect(step).to_have_value("整理交付日期")
        assert step.evaluate("el => [el.selectionStart, el.selectionEnd]") == [2, 4]
    page.get_by_text("确认拆解", exact=False).filter(visible=True).last.click()
    expect(rows).to_have_count(3)
    button("全部收起").click()
    expect(rows).to_have_count(1)
    tab("本轮")
    board.get_by_label("搜索待办").fill("报价")
    board.locator(".gt-round-picker button").click()
    button("查报价").click()
    expect(board.locator(".gt-label:focus")).to_have_text("查报价")
    print("PASS capture / split / locate")

    field.fill("- 发货\n  - 核对地址\n  - 打印运单")
    expect(board.locator(".gt-lines li")).to_have_count(3)
    field.press("Enter")
    expect(rows.first).to_have_text("发货")
    expect(rows.filter(has_text="打印运单")).to_have_count(0)
    page.evaluate("""Object.defineProperty(navigator, 'clipboard', { configurable:true,
        value: {writeText:async text => {window.testCopy = text}} })""")
    button("复制 发货").click()
    button("复制文字").click()
    assert page.evaluate("window.testCopy") == "发货"
    button("复制 发货").click()
    button("复制子树").click()
    assert page.evaluate("window.testCopy") == "- [ ] 发货\n    - [ ] 核对地址\n    - [ ] 打印运单"
    page.evaluate("delete navigator.clipboard")
    tab("待安排")
    field.fill("任务\n" * 301)
    expect(board.locator(".gt-lines")).to_contain_text("300")
    expect(field).to_have_value("任务\n" * 301)
    field.fill("联系供应商\n下周复盘")
    button("加入待安排").click()
    expect(board.locator(".gt-pool .gt-label")).to_have_count(2)
    tab("今日")
    print("PASS paste / import / recover")

    # A time edit must never erase the old plan just by opening it.
    field.fill("客户会")
    button("安排时间").click()
    board.get_by_label("开始时间", exact=True).fill("15:00")
    board.get_by_label("结束时间", exact=True).fill("14:00")
    expect(button("添加到今日")).to_be_disabled()
    board.get_by_label("结束时间", exact=True).fill("15:45")
    button("添加到今日").click()
    clock = button("计划时间 客户会")
    expect(clock).to_contain_text("15:00")
    clock.click()
    expect(page.get_by_label("排期目标", exact=True)).to_be_visible()
    page.locator(".sc-switch").get_by_text("专注", exact=True).click()
    expect(clock).to_contain_text("15:00")
    print("PASS invalid time / schedule / cancel")

    # Keep each timestamp on one line without clipping it against the timeline.
    for width in (1250, 760, 390):
        page.set_viewport_size({"width": width, "height": 650})
        for selector in (".gt-rail-start", ".gt-rail-end"):
            stamp = board.locator(selector).first
            expect(stamp).to_be_visible()
            assert stamp.evaluate("""el => el.offsetHeight <= Math.ceil(parseFloat(getComputedStyle(el).lineHeight))
                && el.scrollWidth <= el.clientWidth && el.offsetWidth <= el.parentElement.clientWidth""")

    # Narrow window, switching tasks and recovering an archived goal.
    page.set_viewport_size({"width": 760, "height": 650})
    add("回邮件")
    tab("本轮")
    button("移出本轮").click()
    board.get_by_label("搜索待办").fill("回邮件")
    board.locator(".gt-round-picker button").click()
    # A pending IndexedDB write can leave the previous task's disabled button first.
    email = board.locator(".gt-round-list article").filter(has_text="回邮件")
    email.get_by_role("button", name="完成", exact=True).click()
    expect(email).to_have_count(0)
    tab("已归档")
    archived_email = board.locator(".gt-archive article").filter(has_text="回邮件")
    expect(archived_email).to_be_visible()
    archived_email.get_by_role("button", name="撤销完成", exact=True).click()
    tab("今日")
    expect(rows.filter(has_text="回邮件")).to_have_count(1)
    expect(button("安排时间")).to_be_in_viewport()
    expect(board.locator(".gt-views")).to_be_in_viewport()
    page.set_viewport_size({"width": 1250, "height": 720})
    add("准备例会")
    # Capturing another goal no longer replaces the round. Select it explicitly.
    tab("本轮")
    if board.get_by_role("button", name="移出本轮", exact=True).count():
        button("移出本轮").click()
        page.wait_for_timeout(150)
    board.get_by_label("搜索待办").fill("准备例会")
    board.locator(".gt-round-picker button").click()
    expect(board.locator(".gt-round-list article")).to_contain_text("准备例会")
    page.locator('[data-tour="timer-primary-btn"]').click()
    timer = page.locator('[data-tour="timer-primary-btn"]')
    expect(timer).to_have_text("暂停")
    tab("本轮")
    board.get_by_label("搜索待办").fill("客户会")
    board.locator(".gt-round-picker button").click()
    current = board.locator(".gt-round-list article")
    expect(current).to_have_count(2)
    current.filter(has_text="准备例会").get_by_text("完成", exact=True).click()
    expect(current).to_have_count(1)
    expect(current).to_have_text(re.compile("客户会"))
    expect(timer).to_have_text("暂停")
    tab("已归档")
    expect(board.locator(".gt-archive")).to_contain_text("准备例会")
    tab("本轮")
    current.get_by_text("完成", exact=True).click()
    expect(timer).to_be_enabled()
    expect(timer).to_have_text("继续")
    timer.click()
    expect(timer).to_have_text("暂停")
    expect(page.get_by_text("继续自由专注", exact=True)).to_have_count(0)
    page.get_by_label("添加其他目标", exact=True).select_option(index=1)
    expect(timer).to_have_text("暂停")
    button("移出本轮").click()
    expect(timer).to_have_text("继续")
    page.get_by_label("添加其他目标", exact=True).select_option(index=1)
    expect(timer).to_have_text("继续")
    timer.click()
    expect(timer).to_have_text("暂停")
    print("PASS live timer / finish or remove last goal / resume with or without goals")
    assert not errors, errors
    print("PASS switch / archive / reopen / narrow")
    def check_toolbar():
        for width in (1381, 1261, 1231, 1200, 1071, 1024, 961, 901, 820, 741):
            page.set_viewport_size({"width": width, "height": 800})
            page.wait_for_timeout(350)
            label = page.locator(".satellite strong").last
            assert label.evaluate("el => el.scrollWidth <= el.clientWidth")
            tools = page.locator(".orbit-tools").bounding_box()
            settings = page.locator(".satellite").last.bounding_box()
            assert (tools["y"] >= settings["y"] + settings["height"] or
                    tools["x"] >= settings["x"] + settings["width"] + 4), (width, settings, tools)

    check_toolbar()
    page.set_viewport_size({"width": 1250, "height": 800})
    page.get_by_text("桌面事件", exact=True).last.click()
    page.get_by_text("模拟发现新版本", exact=True).click()
    check_toolbar()
    page.set_viewport_size({"width": 390, "height": 680})
    for tool in page.locator(".orbit-tools button").all():
        tool.click(trial=True)
    page.get_by_role("button", name="查看应用更新", exact=True).click()
    expect(page.locator(".update-modal")).to_be_visible()
    assert not errors, errors
    print("PASS narrow update controls above simulated taskbar")
    page.close()
    page = browser.new_page(viewport={"width": 1280, "height": 1024})
    page.set_default_timeout(5000)
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    start_study(page, errors)
    page.get_by_text(re.compile("今日专注")).filter(visible=True).first.click()
    board = page.locator(".gt-board")
    field = board.get_by_label("新增今日小目标")
    rows = board.locator(".gt-live .gt-label")

    for i in range(26):
        add(f"滚动测试{i}")
    anchor = board.locator(".gt-live .gt-more").nth(12)
    anchor.evaluate("el => el.scrollIntoView({block: 'end', behavior: 'instant'})")
    anchor.click()
    board.locator('[data-tour="goal-expect-open"]').click()
    popup = board.locator(".gt-popup")
    expect(popup).to_contain_text("可修改助手")
    expect(popup.locator("input, select, textarea")).to_have_count(0)
    expect(popup.get_by_role("button")).to_have_count(0)
    assert popup.bounding_box()["width"] <= 254
    def settle():
        page.evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))")

    settle()
    start = anchor.bounding_box()["y"]
    box = popup.bounding_box()
    gap = box["y"] - start
    assert min(abs(gap + box["height"] + 6), abs(gap - anchor.bounding_box()["height"] - 6)) < 1
    scroller = anchor.evaluate_handle("""el => {
        for (let node = el.parentElement; node; node = node.parentElement) {
            if (/auto|scroll/.test(getComputedStyle(node).overflowY) && node.scrollHeight > node.clientHeight)
                return node
        }
    }""")
    scroller.evaluate("el => el.scrollBy({top: 120, behavior: 'instant'})")
    settle()
    assert abs(popup.bounding_box()["y"] - box["y"] + 120) < 1
    anchor.evaluate("el => el.scrollIntoView({block: 'start', behavior: 'instant'})")
    settle()
    assert start - anchor.bounding_box()["y"] > 400
    assert abs(popup.bounding_box()["y"] - max(8, anchor.bounding_box()["y"] + gap)) < 1
    scroller.evaluate("el => el.scrollBy({top: 160, behavior: 'instant'})")
    expect(popup).to_be_hidden()
    anchor.evaluate("el => el.scrollIntoView({block: 'end', behavior: 'instant'})")
    expect(popup).to_be_visible()
    expect(popup).to_contain_text("未设置")
    assert abs(popup.bounding_box()["y"] - box["y"]) < 1
    page.keyboard.press("Escape")
    expect(popup).to_have_count(0)
    print("PASS stable expectation editor during list scroll")
    assert not errors, errors
    page.close()

    # Freeze wall time so completion through a real reminder lands in the first countdown second.
    page = browser.new_page(viewport={"width": 1250, "height": 800})
    page.set_default_timeout(8000)
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.clock.set_fixed_time(datetime.datetime.now().replace(hour=12, minute=0, second=0, microsecond=0))
    start_study(page, errors)
    page.get_by_text(re.compile("今日专注")).filter(visible=True).first.click()
    board = page.locator(".gt-board")
    field = board.get_by_label("新增今日小目标")
    field.fill('阅读资料')
    button('安排时间').click()
    board.get_by_label('开始时间', exact=True).fill('09:00')
    board.get_by_label('结束时间', exact=True).fill('09:30')
    button('添加到今日').click()
    button('计划时间 阅读资料').click()
    page.get_by_title('设置提醒', exact=True).last.click()
    page.get_by_text('准时', exact=True).last.click()
    page.locator('.sc-pattern-actions').get_by_text('完成', exact=True).click()
    page.get_by_text('保存', exact=True).filter(visible=True).last.click()
    page.locator('.sc-switch').get_by_text('专注', exact=True).click()
    tab('本轮')
    # The quota shield must preserve both the reminder row and its expansion state.
    reminder = page.locator('.notice-stack .reminder-expand')
    expect(reminder).to_be_visible()
    shield = page.locator('[data-tour="orbit-quota-btn"]')
    quota = page.locator('.quota-dialog')
    for expanded in ('false', 'true'):
        if expanded == 'true':
            reminder.click()
        top = board.bounding_box()['y']
        page.locator('[data-tour="orbit-settings-btn"]').click()
        drawer = page.locator('.drawer-backdrop')
        expect(drawer).to_be_visible()
        expect(reminder).to_be_visible()
        expect(page.locator('.notice-stack')).to_have_attribute('inert', '')
        assert abs(board.bounding_box()['y'] - top) < 1
        page.keyboard.press('Escape')
        expect(drawer).to_be_hidden()
        expect(reminder).to_have_attribute('aria-expanded', expanded)
        assert abs(board.bounding_box()['y'] - top) < 1
        shield.click()
        expect(quota).to_be_visible()
        expect(reminder).to_be_visible()
        expect(reminder).to_have_attribute('aria-expanded', expanded)
        assert abs(board.bounding_box()['y'] - top) < 1
        page.keyboard.press('Escape')
        expect(quota).to_be_hidden()
        expect(reminder).to_have_attribute('aria-expanded', expanded)
    reminder.click()
    if not board.locator('.gt-round-list article').count():
        board.get_by_label('搜索待办').fill('阅读资料')
        board.locator('.gt-round-picker button').click()
    timer = page.locator('[data-tour="timer-primary-btn"]')
    timer.click()
    if page.locator('.reminder-expand').is_visible():
        page.locator('.reminder-expand').click()
    page.get_by_label('标记完成 阅读资料', exact=True).filter(visible=True).first.click()
    expect(timer).to_have_text('继续')
    expect(page.get_by_text('目标已清空 · 已暂停', exact=True)).to_be_visible()
    timer.click()
    expect(timer).to_have_text('暂停')
    assert not errors, errors
    print("PASS reminder completion / first-second pause / resume")
    future = (datetime.date.today() + datetime.timedelta(days=5)).isoformat()
    field.fill("连续录入")
    board.get_by_label("目标日期").fill(future)
    field.press("Enter")
    expect(field).to_have_value("")
    expect(board.get_by_label("目标日期")).to_have_value(future)
    print("PASS future date retained")
    raw = "核对项目进度并记录问题。" * 50
    field.fill(raw)
    field.press("Enter")
    title = board.locator(".gt-label").filter(has_text=raw[:12] + "…").first
    title.hover()
    more = board.get_by_role("button", name="在备注中查看更多", exact=True)
    more.hover()
    page.wait_for_timeout(350)
    more.click()
    editor = page.get_by_role("textbox", name="备注", exact=True)
    expect(page.get_by_text(raw, exact=True)).to_be_visible()
    expect(editor).to_have_value("")
    expect(editor).to_be_focused()
    editor.press("Escape")
    title.click()
    expect(board.locator(".gt-rename-note div")).to_have_text(raw)
    rename = board.get_by_label("目标名称", exact=True)
    rename.fill("核对进度")
    rename.press("Control+Enter")
    note = board.get_by_label("备注 核对进度", exact=True)
    note.hover()
    more.click()
    expect(page.get_by_text(raw, exact=True)).to_be_visible()
    expect(page.get_by_role("textbox", name="备注", exact=True)).to_have_value("")
    print("PASS automatic title / note preview / rename")
    browser.close()
