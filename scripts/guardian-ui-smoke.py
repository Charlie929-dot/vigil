"""Run after npm run build:web. Exercises the real renderer with simulated desktop IPC only."""
import functools
from contextlib import ExitStack
import http.server
import json
import re
import os
from pathlib import Path
import subprocess
import tempfile
import threading
from playwright.sync_api import sync_playwright, expect

from smoke_browser import chromium_executable

ROOT = Path(__file__).resolve().parents[1]
os.chdir(ROOT)
with tempfile.TemporaryDirectory() as tmp:
    snapshot = subprocess.check_output(['node', '--input-type=module', '-e', """
        import {VigilStore} from './server/store.mjs'
        const s = new VigilStore(process.argv[1],true).getClientSnapshot()
        s.onboardingDone = true
        s.agentBrain = {localGuardian:true}
        s.policy.blockedApps = ['steam','discord','bilibili']
        s.policy.blockedDomains = ['video.example.org']
        s.stats.todayFocusMinutes = 52
        console.log(JSON.stringify(s))
    """,tmp], text=True, encoding='utf-8')

class Static(http.server.SimpleHTTPRequestHandler):
    def log_message(self,*args):
        pass

with http.server.ThreadingHTTPServer(('127.0.0.1',0),functools.partial(Static,directory='dist')) as server,sync_playwright() as pl,ExitStack() as cleanup:
    threading.Thread(target=server.serve_forever,daemon=True).start()
    cleanup.callback(server.shutdown)
    url = 'http://127.0.0.1:'+str(server.server_port)
    browser=pl.chromium.launch(executable_path=chromium_executable())
    page=browser.new_page(viewport={'width':1180,'height':780})
    errors=[]
    page.on('pageerror',lambda e:errors.append(str(e)))
    page.set_default_timeout(5000)
    page.add_init_script("const snap="+json.dumps(json.loads(snapshot))+""";
    window.snapshotReads = 0;
    window.overviewReads = 0;
    window.deskRevision = 0;
    window.notifyDesk = () => { window.deskRevision++; window.wakeDesk?.() };
    localStorage.setItem('agent-alias:example','学习');
    const data={rulePartners:[{id:'example',name:'Muse'},{id:'example2',name:'Muse'}],ruleProposals:[{id:'demo-rule',peerId:'example',name:'Muse',from:'agent',revision:snap.signedPolicy.revision,
      reason:'给晚间阅读留一点时间。',changes:['共享额度（分钟） · 30 → 45'],status:'pending',expires:Date.now()+1800000}],remaining:18,daily:30,fresh:true,background:true,history:
    ['need_info','partial','denied','approved'].map((decision,i)=>({
      decision,id:'example-'+i,key:'row-'+i,app:['discord','steam','bilibili','discord'][i],
      minutes:[0,7,0,5][i],requested:[15,15,15,5][i],reason:['请补充这次讨论需要完成的具体任务。','可以留七分钟验证课程设计。','当前处于专注时段。','可以确认小组作业。'][i],
      own:i!==2,source:i===2?'外部助手 · Muse':'本设备',availableChars:179,createdAt:Date.now()-i*3600000-70000,
      decidedAt:Date.now()-i*3600000-68000,expires:Date.now()+230000-i*3600000,
    }))};
    const peer={active:[{id:'example',name:'Muse',rules:true},{id:'example2',name:'大肥鱼',rules:false}],pending:[],localUrl:'http://127.0.0.1:47829'};
    window.vigilDesktop=new Proxy({
      setFullScreen:async active=>window.fullscreenActive=active,
      onZenLeave:cb=>{window.leaveZen=cb;return ()=>{delete window.leaveZen}},
      setOrbState:async state=>{window.orb=state},
      onOrbControl:cb=>{window.control=cb;return ()=>{}},
      copyText:async text=>{window.copied=text},
      isDesktop:true,getUpdateState:async()=>({phase:'idle'}),getSnapshot:async()=>{
        window.snapshotReads++;
        return {...snap,onboardingDone:!sessionStorage.wizard,agentBrain:{localGuardian:!sessionStorage.legacy}};
      },
      onNavigate:cb=>{window.navigate=cb;return ()=>{}},
      getRuntimeStatus:async()=>({isDesktop:true,serverOnline:true,watcherReady:true,connectionMode:sessionStorage.mode||'local',paired:true,signatureValid:true}),
      connectLocalTrial:async()=>{ sessionStorage.mode='local'; return snap },
      saveLocalGuardianConfig:async cfg=>{
        if(sessionStorage.mode==='remote') throw Error('unexpected save to remote device')
        peer.remote=cfg.tailscaleServeUrl
        window.savedGuardian=cfg
        return cfg
      },
      getLocalGuardianConfig:async()=>({enabled:!sessionStorage.legacy,dailyMinutes:30,backgroundService:false,companionEnabled:true,companionPort:47829}),
      guardianRequest:async input=>{
        if(input.action==='overview') window.overviewReads++;
        if(input.action==='overview' && window.failOverview) throw new Error('overview unavailable');
        data.history[2].error=!!window.simulateApprovalError;
        if(input.action==='propose_rules'){
          window.proposed=input;
          data.ruleProposals.unshift({...data.ruleProposals[0],from:'device',status:'pending',id:'local',changes:['夜间宵禁 · 关 → 开'],reason:''});
        }else if(input.action==='approve_rules'||input.action==='dismiss_rules'){
          data.ruleProposals.find(r=>r.id===input.id).status=input.action==='approve_rules'?'applied':'withdrawn'
        }else if(input.action==='submit'){
          window.sent=input;
          data.remaining-=7
          data.history.unshift({...data.history[1],key:'latest',id:input.id,app:input.app||input.domain,kind:input.domain?'domain':'app',
            createdAt:Date.now(),decidedAt:Date.now(),issuedAt:Date.now(),grantUntil:Date.now()+420000,
            grantId:'synthetic',expires:Date.now()+300000})
        }else if(input.action==='supplement'){
          window.supplement=input
          const row=data.history.find(r=>r.id===input.id)
          Object.assign(row,{question:row.reason,supplementedAt:Date.now(),decision:'denied',reason:'测试时段限制'})
        }else if(input.action==='query'){
          window.queried=input.id
        }
        return data
      },
      manageCompanions:async input=>{
        if(input?.action==='list' && input.waitMs){
          if(input.since===window.deskRevision) await new Promise(resolve=>{
            const done=()=>{clearTimeout(timer);window.wakeDesk=undefined;resolve()};
            const timer=setTimeout(done,input.waitMs);
            window.wakeDesk=done;
          });
          return {...structuredClone(peer),revision:window.deskRevision,overviewVersion:String(window.deskRevision)};
        }
        if(input&&['enable_auto_rules','enable_rules','disable_rules'].includes(input.action)){
          const target=peer.active.find(p=>p.id===input.id);
          if(target){
            target.ruleScope=input.action==='enable_auto_rules'?'auto':input.action==='enable_rules'?'collab':'off';
            target.rules=target.ruleScope!=='off';
          }
        }
        return structuredClone(peer)
      }
    },{get:(o,k)=>o[k]??(k.startsWith('on')?()=>()=>{}:async()=>null)})
    """)
    def wait_for_state(expression):
        for _ in range(100):
            if page.evaluate(expression):
                return
            page.wait_for_timeout(50)
        raise AssertionError(expression)

    def shot(name):
        if os.getenv('VIGIL_UI_SHOTS'):
            page.wait_for_timeout(1000)
            page.screenshot(path=str(Path(os.environ['VIGIL_UI_SHOTS'])/(name+'.png')))
    page.goto(url)
    page.add_style_tag(content='html{background:radial-gradient(ellipse at 45% 48%,#506f65,#263d3b)!important}')
    expect(page.locator('.orbit.spread .satellite')).to_have_count(4)
    expect(page.locator('.orbit-hint')).to_contain_text('18')
    wait_for_state("window.orb?.status === '规则待确认' && window.orb.tone === 'attention'")
    wait_for_state("Array.from(document.querySelectorAll('.satellite')).every(e=>Number(getComputedStyle(e).opacity)===1)")
    def nav_colors(window):
        return window.locator('.node-globe').evaluate_all('els => els.slice(0,4).map(el => getComputedStyle(el).backgroundImage)')
    home_colors=nav_colors(page)
    assert len(set(home_colors)) == 4
    home_surface=page.locator('.base-switch').evaluate('el => getComputedStyle(el).backgroundColor')
    shot('home')
    home_size = page.viewport_size
    page.set_viewport_size({'width': 390, 'height': 780})
    hint = page.locator('.orbit-hint').bounding_box()
    tools = page.locator('.orbit-tools').bounding_box()
    assert hint and tools and 0 < hint['height'] <= 44, hint
    assert hint['y'] + hint['height'] < tools['y'], (hint, tools)
    page.set_viewport_size(home_size)
    initial_reads = page.evaluate('window.snapshotReads')
    shortcuts = page.locator('.satellite')
    for index, view in enumerate(('today', 'guardian', 'rules', 'review')):
        shortcuts.nth(index).click()
        expect(page.locator('.workspace')).to_have_attribute('data-view', view)
    for button, selector in (('[data-tour="orbit-emergency-btn"]', '.emergency-modal'), ('[data-tour="orbit-settings-btn"]', '.drawer-panel')):
        page.locator(button).click()
        expect(page.locator(selector)).to_be_visible()
        page.keyboard.press('Escape')
        expect(page.locator(selector)).to_be_hidden()
    shortcuts.nth(0).click()
    expect(page.locator('.focus-mist')).to_be_visible()
    assert page.evaluate('window.snapshotReads') == initial_reads
    page.locator('[data-tour="orbit-settings-btn"]').click()
    page.locator('[data-tour="settings-tab-general"]').click()
    general = page.locator('[data-tour="settings-general"]')
    assert general.locator(':scope > .drawer-section').first.get_attribute('data-tour') == 'settings-update'
    appearance = page.locator('.look-editor')
    for removed in ('修改区域', '统一为全局主题', '导出主题', '自定义 CSS'):
        expect(appearance.get_by_text(removed, exact=True)).to_have_count(0)
        expect(appearance.get_by_label(removed, exact=True)).to_have_count(0)
    appearance.get_by_text('雾蓝', exact=True).click()
    wait_for_state("window.orb?.palette === 'slate'")
    status = appearance.locator('[role=status]')
    def save_style(name):
        appearance.get_by_role('button', name='保存为主题样式').click()
        appearance.get_by_label('样式名称').fill(name)
        appearance.get_by_role('button', name='保存', exact=True).click()
    save_style('晨间阅读')
    expect(status.filter(has_text='已保存')).to_have_count(1)
    expect(appearance.get_by_label('样式名称')).to_have_count(0)
    save_style('晨间阅读')
    expect(appearance.get_by_role('alert')).to_contain_text('同名')
    appearance.get_by_role('button', name='取消', exact=True).click()
    page.get_by_text('夜间模式', exact=True).click()
    appearance.get_by_text('陶土', exact=True).click()
    wait_for_state("window.orb?.palette === 'clay'")
    save_style('夜间写作')
    expect(status.filter(has_text='夜间写作')).to_have_count(1)
    appearance.get_by_label('切换到晨间阅读').click()
    expect(status.filter(has_text='已切换')).to_have_count(1)
    wait_for_state("window.orb?.palette === 'slate'")
    expect(page.locator('html')).to_have_attribute('data-theme', 'day')
    appearance.get_by_label('删除样式夜间写作').click()
    appearance.get_by_role('button', name='删除', exact=True).click()
    expect(appearance.get_by_label('切换到夜间写作')).to_have_count(0)
    appearance.get_by_role('button', name='恢复默认', exact=True).click()
    appearance.get_by_role('button', name='确认恢复', exact=True).click()
    expect(page.locator('html')).to_have_attribute('data-palette', 'jade')
    expect(appearance.get_by_label('切换到晨间阅读')).to_have_count(1)
    page.keyboard.press('Escape')
    tools = page.locator('.afterglow-stage.card .afterglow-top-tools')
    expect(tools.locator('.ag-window-tools > button:last-child')).to_have_attribute('data-tour', 'zen-btn')
    if tools.locator('[data-tour="minimize-btn"]').count():
        expect(tools.locator('[data-tour="minimize-btn"] + [data-tour="zen-btn"]')).to_be_visible()
    start_button = page.locator('.ag-primary-btn')
    start_button.click(modifiers=['Alt', 'Shift'])
    studio = page.locator('.theme-studio')
    tab = lambda name: studio.get_by_role('tab', name=name)
    expect(studio.get_by_role('tablist', name='样式工具').get_by_role('tab')).to_have_count(4)
    box, anchor = studio.bounding_box(), start_button.bounding_box()
    assert box['x'] >= anchor['x'] + anchor['width'] or box['x'] + box['width'] <= anchor['x'] \
        or box['y'] >= anchor['y'] + anchor['height'] or box['y'] + box['height'] <= anchor['y'], (box, anchor)
    studio.get_by_label('背景', exact=True).fill('#224466')
    expect(start_button).to_have_css('background-color', 'rgb(34, 68, 102)')
    tab('大小').click()
    studio.get_by_label('宽度 (px)').fill('1201')
    expect(studio.get_by_role('button', name='保存样式')).to_be_disabled()
    studio.get_by_label('宽度 (px)').fill('224')
    studio.get_by_label('高度 (px)').fill('48')
    handle = studio.get_by_label('拖动调整宽度')
    handle.focus()
    page.keyboard.press('ArrowRight')
    expect(start_button).to_have_css('width', '225px')
    page.keyboard.press('ArrowLeft')
    studio.get_by_label('圆角').fill('13')
    tab('位置').click()
    studio.get_by_text('靠右', exact=True).click()
    expect(start_button).to_have_css('text-align', 'right')
    expect(start_button).to_have_css('width', '224px')
    expect(start_button).to_have_css('height', '48px')
    stick = studio.get_by_label('移动控件位置')
    stick.focus()
    page.keyboard.press('Shift+ArrowDown')
    expect(start_button).to_have_css('translate', '0px 8px')
    tab('背景图').click()
    studio.get_by_label('上传控件背景').set_input_files(dict(
        name='button.png', mimeType='image/png', buffer=tools.screenshot()))
    expect(studio.get_by_label('图片缩放')).to_be_visible()
    expect(start_button).to_have_css('background-repeat', 'no-repeat')
    studio.get_by_role('button', name='保存样式').click()
    expect(start_button).to_have_text('开始专注')
    expect(start_button).to_have_css('border-radius', '13px')
    page.keyboard.press('Alt+Shift+r')
    expect(start_button).not_to_have_css('border-radius', '13px')
    page.keyboard.press('Alt+Shift+r')
    expect(start_button).to_have_css('border-radius', '13px')
    start_button.click(modifiers=['Alt', 'Shift'])
    tab('大小').click()
    expect(studio.get_by_label('宽度 (px)')).to_have_value('224')
    expect(start_button).to_have_css('background-repeat', 'no-repeat')
    studio.get_by_role('button', name='恢复默认', exact=True).click()
    expect(start_button).not_to_have_css('border-radius', '13px')
    studio.get_by_role('button', name='保存样式').click()
    expect(start_button).not_to_have_css('background-repeat', 'no-repeat')
    expect(start_button).to_have_css('translate', 'none')
    enter_zen = page.get_by_role('button', name='进入沉浸模式', exact=True)
    enter_zen.click()
    wait_for_state('window.fullscreenActive === true')
    page.evaluate('window.leaveZen()')
    expect(enter_zen).to_be_visible()
    wait_for_state('window.fullscreenActive === false')
    shot('returned-from-zen')
    settings = page.get_by_role('dialog', name='专注设置', exact=True)
    skin = settings.get_by_role('button', name='背景皮肤', exact=True)
    panel = page.get_by_role('dialog', name='背景皮肤')
    def open_skin():
        if not settings.is_visible():
            page.get_by_role('button', name='专注设置', exact=True).click()
        skin.click()
    def choose_skin(name):
        open_skin()
        panel.get_by_role('button', name=name, exact=True).click()
        panel.get_by_role('button', name='应用', exact=True).click()
        expect(panel).to_be_hidden()
    choose_skin('青山月夜')
    expect(page.locator('.focus-mist')).to_have_count(0)
    expect(page.locator('.focus-landscape')).to_be_visible()
    choose_skin('静谧墨蓝')
    expect(page.locator('.focus-ink')).to_be_visible()
    choose_skin('雾灰')
    expect(page.locator('.focus-mist')).to_be_visible()
    sample = page.locator('.focus-mist').screenshot()
    open_skin()
    upload = panel.locator('input[type=file]')
    image = {'name':'test.png','mimeType':'image/png','buffer':sample}
    upload.set_input_files(dict(image, buffer=b'not a PNG'))
    expect(panel.get_by_role('alert')).to_contain_text('格式不支持')
    upload.set_input_files(image)
    panel.get_by_role('slider').press('ArrowRight')
    panel.get_by_role('button', name='应用', exact=True).click()
    expect(page.locator('.focus-photo')).to_have_css('opacity', '0.5')
    # Two-frame GIF. Pause shows its local still instead of flattening the original.
    open_skin()
    gif = bytes.fromhex('47494638396101000100800000354c58726c8a21ff0b4e45545343415045322e300301000000'
                        '21f904000f0000002c000000000100010000020244010021f904000f0000002c00000000010001000002024c01003b')
    upload.set_input_files({'name':'sky.gif','mimeType':'image/gif','buffer':gif})
    play = panel.get_by_label('播放动态背景')
    play.check()
    expect(panel.locator('.skin-preview img')).to_have_attribute('src', re.compile('^blob:'))
    play.uncheck()
    expect(panel.locator('.skin-preview img')).to_have_attribute('src', re.compile('^data:image/webp'))
    panel.get_by_role('button', name='应用', exact=True).click()
    choose_skin('雾灰')
    open_skin()
    panel.get_by_role('button', name='test.png').click()
    expect(panel.get_by_role('slider')).to_have_value('50')
    panel.get_by_role('button', name='sky.gif').click()
    expect(play).not_to_be_checked()
    panel.get_by_label('移除背景').click()
    panel.get_by_role('button', name='应用并移除背景').click()
    open_skin()
    panel.get_by_label('移除背景').click()
    page.keyboard.press('Escape')
    expect(page.locator('.focus-photo')).to_be_visible()
    open_skin()
    panel.get_by_label('移除背景').click()
    panel.get_by_role('button', name='应用并移除背景').click()
    expect(panel).to_be_hidden()
    expect(page.locator('.focus-mist')).to_be_visible()
    if settings.is_visible():
        settings.get_by_role('button', name='关闭', exact=True).click()
    task=page.get_by_label('新增今日小目标')
    task.fill('草拟大纲')
    task.press('Control+Enter')
    page.get_by_label('计划时间 草拟大纲').first.click()
    wait_for_state('window.orb.tasks === 1')
    toggle=page.get_by_label('标记完成 草拟大纲')
    toggle.click()
    expect(toggle).to_have_count(0)
    archive=page.locator('.gt-views button').filter(has_text='已归档')
    expect(archive).to_be_visible()
    page.reload()
    page.locator('.satellite').nth(0).click()
    expect(archive).to_be_in_viewport()
    archive.click()
    expect(page.locator('.gt-archive')).to_contain_text('草拟大纲')
    page.get_by_role('button',name='撤销完成',exact=True).click()
    page.locator('.gt-views button').filter(has_text='今日').click()
    expect(toggle).to_have_attribute('aria-pressed','false')
    assert '草拟大纲' not in page.evaluate('JSON.stringify(window.orb)')
    page.get_by_label('更多操作 草拟大纲').click()
    page.get_by_role('button',name='删除',exact=True).click()
    page.get_by_text('撤销',exact=True).click()
    expect(toggle).to_be_visible()
    if os.getenv('VIGIL_GOALS_ONLY'):
        assert not errors,errors
        browser.close()
        print('Goal archive smoke passed')
        raise SystemExit(0)
    page.evaluate("control('start')")
    primary=page.locator('.ag-primary-btn')
    expect(primary).to_have_text('暂停')
    flow=page.locator('.ag-switch button').filter(has_text='自由心流')
    flow.click()
    expect(page.locator('.ag-confirm-pill')).to_contain_text('放弃本段并切换到自由心流？')
    page.keyboard.press('Escape')
    expect(page.locator('.ag-confirm-pill')).to_have_count(0)
    expect(primary).to_have_text('暂停')
    flow.click()
    expect(page.locator('.ag-confirm-pill')).to_be_visible()
    page.locator('.ag-confirm-pill').get_by_label('取消',exact=True).click()
    expect(primary).to_have_text('暂停')
    flow.click()
    page.locator('.ag-confirm-pill').get_by_label('确认',exact=True).click()
    expect(flow).to_have_attribute('aria-pressed','true')
    expect(page.locator('.ag-time [role="timer"]')).to_have_text('00:00')
    def timer_positions():
        return page.locator('.ag-switch, .ag-time, .ag-cycle-row, .round-plan, .ag-primary-btn').evaluate_all(
            'els => els.map(el => el.getBoundingClientRect().top)')
    flow_positions = timer_positions()
    for index in (2, 0):
        mode = page.locator('.ag-switch button').nth(index)
        mode.click()
        expect(mode).to_have_attribute('aria-pressed', 'true')
        assert timer_positions() == flow_positions, (index, flow_positions, timer_positions())
    expect(page.locator('.ag-time [role="timer"]')).to_have_text('25:00')
    page.get_by_label('自定义时长与循环',exact=True).click()
    page.get_by_role('group',name='选择番茄阶段').get_by_role('button').filter(has_text='短休').click()
    expect(page.locator('.ag-time [role="timer"]')).to_have_text('05:00')
    page.locator('.satellite').nth(3).click()
    page.locator('.heat-cell').last.click()
    expect(page.locator('.heat-cell').last).to_have_attribute('aria-pressed','true')
    page.keyboard.press('ArrowUp')
    expect(page.locator('.heat-cell').nth(13)).to_be_focused()
    page.emulate_media(reduced_motion='reduce')
    assert page.locator('.cadence-bar').first.evaluate("e=>getComputedStyle(e).animationName==='none'")
    page.emulate_media(reduced_motion='no-preference')
    page.locator('.satellite').nth(1).click()
    detail=page.locator('.record-detail')
    expect(detail).to_contain_text('example-0')
    expect(page.locator('.desk form')).to_have_count(0)
    page.get_by_role('button',name='已批',exact=True).click()
    expect(detail).to_contain_text('获批 7 分钟')
    shot('records')
    page.set_viewport_size({'width':440,'height':740})
    assert detail.evaluate('e=>e.scrollWidth<=e.clientWidth')
    shot('records-narrow')
    page.set_viewport_size({'width':1180,'height':780})
    search=page.get_by_label('搜索审批记录')
    search.fill('不存在')
    expect(detail).to_contain_text('没有匹配记录')
    page.get_by_text('清除筛选',exact=True).click()
    expect(detail).to_contain_text('example-0')
    page.evaluate('window.simulateApprovalError=true')
    page.get_by_label('刷新记录').click()
    page.get_by_role('button',name='异常',exact=True).click()
    expect(detail).to_contain_text('审批异常')
    page.get_by_role('button',name='已拒',exact=True).click()
    expect(detail).to_contain_text('没有匹配记录')
    page.evaluate('window.simulateApprovalError=false')
    page.get_by_label('刷新记录').click()
    expect(detail).to_contain_text('已拒绝')
    page.get_by_role('button',name='已批',exact=True).click()
    page.evaluate('navigate({tab:"guardian",targetApp:"discord.exe",recordKey:"row-2"})')
    expect(detail).to_contain_text('example-2')
    expect(page.locator('.desk form')).to_have_count(0)
    page.evaluate('navigate({tab:"guardian",targetApp:"discord.exe"})')
    reason=page.get_by_label('申请理由')
    app=page.get_by_label('受限应用')
    app.select_option('steam')
    reason.fill('课程测试')
    page.evaluate('navigate({tab:"guardian",targetApp:"discord.exe"})')
    expect(app).to_have_value('discord')
    expect(reason).to_have_value('')
    page.evaluate('navigate({tab:"guardian",targetApp:"steam.exe"})')
    expect(reason).to_have_value('课程测试')
    page.locator('.satellite').nth(2).click()
    expect(page.locator('.rule-inbox')).to_contain_text('学习（Muse） 提出了修改')
    shot('rules')
    page.set_viewport_size({'width':920,'height':650})
    page.emulate_media(reduced_motion='reduce')
    page.keyboard.press('Control+k')
    page.locator('.finder input').fill('夜间模式')
    page.keyboard.press('Enter')
    expect(page.locator('html')).to_have_attribute('data-theme','night')
    night_icons = page.locator('.orbit.docked .satellite .node-globe')
    expect(night_icons).to_have_count(4)
    def icon_styles(icons):
        return icons.evaluate_all("""icons => icons.map(icon => {
          const {color, backgroundColor, backgroundImage, borderTopWidth} = getComputedStyle(icon)
          return [color, backgroundColor, backgroundImage, borderTopWidth]
        })""")
    dock_styles = icon_styles(night_icons)
    assert night_icons.evaluate_all("""icons => icons.every(icon => {
      const style = getComputedStyle(icon)
      return style.backgroundImage === 'none' && style.borderTopWidth === '0px'
    }) && new Set(icons.map(icon => getComputedStyle(icon).color)).size === 4""")
    assert page.locator('.orbit.docked .satellite[aria-current]').evaluate("""active => {
      const other = active.parentElement.querySelector('.satellite:not([aria-current])')
      return getComputedStyle(active).backgroundColor !== getComputedStyle(other).backgroundColor
        && getComputedStyle(active.querySelector('strong')).color === getComputedStyle(other.querySelector('strong')).color
    }""")
    assert page.locator('.rule-pages').evaluate('e=>e.scrollWidth<=e.clientWidth')
    shot('rules-night')
    page.keyboard.press('Control+k')
    page.locator('.finder input').fill('日间模式')
    page.keyboard.press('Enter')
    expect(page.locator('html')).to_have_attribute('data-theme','day')
    page.emulate_media(reduced_motion='no-preference')
    page.set_viewport_size({'width':1180,'height':780})
    page.get_by_role('button',name='同意并应用').click()
    expect(page.locator('.rule-inbox')).to_contain_text('已签名并应用')
    page.get_by_label('夜间宵禁',exact=True).click()
    page.get_by_role('button',name='核对变更',exact=True).click()
    signer=page.get_by_label('签署助手',exact=True)
    expect(signer.locator('option')).to_have_text(['选择签署助手','学习（Muse） · example','Muse · example2'])
    signer.select_option('example')
    page.get_by_role('button',name='交给 学习（Muse） 签署').click()
    expect(page.locator('.rule-inbox')).to_contain_text('等待 学习（Muse） 签署')
    assert page.evaluate("async()=>proposed.peerId==='example' && proposed.baseDigest===(await window.vigilDesktop.getSnapshot()).signedPolicy.digest && Object.keys(proposed.patch).join()==='curfew'")
    wait_for_state("window.copied?.includes('approve_rules')")
    expect(page.locator('.rule-inbox')).to_contain_text('签署提示词已复制')
    page.evaluate("window.copied=''")
    page.get_by_role('button',name='再次复制').click()
    wait_for_state("window.copied?.includes('approve_rules')")
    page.get_by_role('button',name='撤回提案').click()
    expect(page.locator('.rule-inbox')).to_contain_text('已撤回')
    page.keyboard.press('Control+k')
    page.locator('.finder input').fill('申请记录')
    page.keyboard.press('Enter')
    expect(detail).to_contain_text('example-0')
    previous_status = page.evaluate('window.orb.status')
    reads = page.evaluate('window.overviewReads')
    page.wait_for_timeout(5300)
    assert page.evaluate('window.overviewReads') == reads
    page.evaluate('window.failOverview = true; notifyDesk()')
    warning = page.get_by_text('审批数据读取失败，显示内容可能已过期').first
    expect(warning).to_be_visible()
    shot('approval-read-error')
    assert page.evaluate('window.orb.status') == previous_status
    page.evaluate('window.failOverview = false; notifyDesk()')
    expect(warning).to_be_hidden(timeout=10000)
    assert page.evaluate('window.orb.status') == previous_status
    page.evaluate('navigate({tab:"guardian",targetApp:"steam.exe"})')
    expect(reason).to_have_value('课程测试')
    reason.fill('测'*201)
    expect(page.get_by_text('提交申请',exact=True)).to_be_disabled()
    reason.fill('课程测试')
    shot('new-request')
    page.get_by_text('提交申请',exact=True).click()
    expect(page.locator('.record-detail')).to_contain_text('获批 7 分钟')
    assert page.evaluate('sent.app')=='steam'
    page.keyboard.press('Control+k')
    page.locator('.finder input').fill('Discord')
    shot('search')
    page.keyboard.press('Enter')
    expect(detail).to_contain_text('discord',ignore_case=True)
    page.set_viewport_size({'width':920,'height':620})
    assert page.locator('.desk-body').evaluate('e=>e.scrollWidth<=e.clientWidth')
    page.keyboard.press('Control+k')
    page.locator('.finder input').fill('大肥鱼')
    page.keyboard.press('Enter')
    expect(page.locator('.lg-companion-panel')).to_contain_text('Muse')
    expect(page.locator('.drawer-panel')).not_to_contain_text('通用对话模型')
    expect(page.locator('.drawer-panel')).not_to_contain_text('每日额外额度')
    rule_select = page.get_by_label('规则权限').first
    expect(rule_select).to_be_visible()
    rule_select.select_option('auto')
    expect(page.locator('.lg-companion-panel')).to_contain_text('无需你逐次确认')
    page.set_viewport_size({'width':1180,'height':780})
    page.get_by_role('button', name=re.compile('添加助手')).click()
    page.get_by_text('助手只能配置 MCP？（高级方式）').click()
    page.get_by_label('助手名称').fill('读书助手')
    expect(page.get_by_text('复制 MCP 配置', exact=True)).to_be_enabled()
    page.locator('.drawer-body').evaluate('e=>e.scrollTop=e.scrollHeight')
    expect(page.get_by_role('button', name='移除')).to_have_count(2)
    expect(page.get_by_role('combobox', name='规则权限').first).to_have_value('auto')
    shot('partners')
    page.get_by_role('button', name='stdio 适配器').click()
    page.get_by_label('保存恢复密钥，服务器重建后自动恢复').check()
    expect(page.get_by_text('复制 stdio 配置', exact=True)).to_be_enabled()
    page.get_by_role('button', name='HTTP 直连').click()
    page.get_by_role('tab', name='网络与诊断').click()
    page.get_by_role('button', name='其他电脑或服务器（Tailscale）').click()
    port = page.get_by_role('spinbutton', name=re.compile('本机监听端口'))
    original_port = port.input_value()
    for invalid in ['', '0', '65536']:
        port.fill(invalid)
        expect(port).to_have_value(invalid)
        expect(page.get_by_text('保存连接设置', exact=True)).to_be_disabled()
    port.fill(original_port)
    page.get_by_label('Tailscale Serve 地址').fill('https://box.test.ts.net')
    page.get_by_text('保存连接设置', exact=True).click()
    wait_for_state("window.savedGuardian?.tailscaleServeUrl==='https://box.test.ts.net'")
    page.get_by_text('检测 Serve 转发', exact=True).click()
    page.locator('.drawer-body').evaluate('e=>e.scrollTop=e.scrollHeight')
    shot('remote')
    expect(page.get_by_role('tab',name='外部助手',exact=True)).to_be_visible()
    expect(page.get_by_role('tab',name='内部守护者',exact=True)).to_have_count(0)
    expect(page.get_by_text('云端 API',exact=True)).to_have_count(0)
    expect(page.get_by_label('允许附图审核')).to_have_count(0)
    page.keyboard.press('Escape')
    expect(page.locator('.desk form')).to_have_count(0)
    page.evaluate('navigate({tab:"guardian",targetApp:"steam.exe"})')
    app.select_option('web:video.example.org')
    reason.fill('录播课程')
    page.get_by_text('提交申请',exact=True).click()
    wait_for_state("window.sent?.domain==='video.example.org' && !('app' in window.sent)")
    page.locator('.orb-button').click()
    expect(page.locator('.orbit.spread')).to_be_visible()
    page.evaluate('sessionStorage.legacy="1"')
    page.reload()
    expect(page.locator('.satellites')).to_contain_text('申请记录')
    page.locator('[data-tour="orbit-settings-btn"]').click()
    drawer=page.locator('.drawer-panel')
    expect(drawer).not_to_contain_text('通用对话模型')
    expect(drawer).not_to_contain_text('云端 API')
    expect(drawer).not_to_contain_text('允许附图审核')
    page.keyboard.press('Escape')
    page.evaluate('sessionStorage.legacy="new";sessionStorage.mode="local"')
    page.reload()
    expect(page.locator('.satellites')).to_contain_text('申请记录')
    page.evaluate('sessionStorage.wizard="yes"')
    page.reload()
    page.locator('.preset-card').first.click()
    expect(page.locator('.preset-card').first).to_have_attribute('aria-pressed','true')
    page.get_by_role('button',name='下一步 · 启动守护').click()
    wizard=page.locator('.onboarding-body')
    expect(wizard).to_contain_text('立即开始守护')
    expect(wizard).not_to_contain_text('云端 API')
    expect(wizard.get_by_label('允许附图审核')).to_have_count(0)
    shot('wizard')
    ball=browser.new_page(viewport={'width':96,'height':136})
    ball.on('pageerror',lambda e:errors.append(str(e)))
    ball.add_init_script("""
      window.vigilLauncher={send:()=>{}, subscribe:cb=>{
        window.updateBall=(seconds,status='规则待确认',palette)=>cb({palette,tone:'attention',status,
          timer:{mode:'focus',seconds,endsAt:0}},false)
        updateBall(1500)
        return ()=>{}
      }}
    """)
    ball.goto(url+'/#/launcher')
    expect(ball.locator('.desktop-launcher .sphere')).to_be_visible()
    assert ball.locator('.desktop-launcher').bounding_box()['y']>=24
    expect(ball.locator('.desktop-launcher-tag')).to_have_text('规则待确认')
    ball.evaluate("updateBall(1500, '服务未连接')")
    expect(ball.locator('.desktop-launcher-tag')).to_have_text('服务未连接')
    for width,height in [(96,136),(77,109),(64,90)]:
        ball.set_viewport_size({'width':width,'height':height})
        ball.wait_for_function("""() => {
          const tag = document.querySelector('.desktop-launcher-tag');
          const box = tag.getBoundingClientRect();
          const label = tag.querySelector('span');
          return box.left >= 0 && box.right <= innerWidth && box.bottom <= innerHeight
            && label.scrollWidth <= label.clientWidth && label.scrollHeight <= label.clientHeight;
        }""",timeout=3000)
    ball.set_viewport_size({'width':96,'height':136})
    ball.evaluate('updateBall(720)')
    expect(ball.get_by_role('timer')).to_have_text('12:00')
    expect(ball.locator('.desktop-launcher-tag')).to_have_text('已暂停')
    expect(ball.locator('.desktop-launcher')).to_have_css('background-color',home_surface)
    ball.evaluate("updateBall(720, '守护中', 'plum')")
    expect(ball.locator('.desktop-launcher')).not_to_have_css('background-color', home_surface)
    expect(ball.locator('.desktop-launcher-tag')).to_have_css('background-color',
        ball.locator('.desktop-launcher').evaluate('el => getComputedStyle(el).backgroundColor'))
    ball.evaluate("updateBall(720, '守护中', 'jade')")
    expect(ball.locator('.desktop-launcher')).to_have_css('background-color', home_surface)
    ball.evaluate('updateBall(720)')
    expect(ball.locator('.desktop-launcher')).to_have_css('background-color', home_surface)
    ball.close()
    panel=browser.new_page(viewport={'width':288,'height':278})
    panel.set_default_timeout(5000)
    panel.on('pageerror',lambda e:errors.append(str(e)))
    panel.add_init_script("""
      window.actions=[];
      window.vigilLauncher={
        send:action=>actions.push(action),
        subscribe:cb=>{
          window.setNight=night=>cb({tone:'attention',status:'等待补充',timer:{mode:'focus',seconds:720,endsAt:0},
            tasks:3,focus:52,local:true,remaining:18,night,modal:false},true)
          setNight(false)
          return ()=>{}
        }
      }
    """)
    panel.goto(url+'/#/launcher-panel')
    expect(panel.get_by_role('timer')).to_have_text('12:00')
    assert panel.locator('.quick-panel').bounding_box()['y']>=24
    assert nav_colors(panel)==home_colors
    expect(panel.locator('.quick-panel nav')).to_have_css('background-color',home_surface)
    panel.evaluate('setNight(true)')
    expect(panel.locator('.quick-panel nav')).not_to_have_css('background-color',home_surface)
    assert icon_styles(panel.locator('.quick-panel nav .node-globe')) == dock_styles
    panel.evaluate('setNight(false)')
    expect(panel.locator('.quick-panel nav')).to_have_css('background-color',home_surface)
    assert nav_colors(panel)==home_colors
    panel.get_by_text('继续专注').click()
    panel.get_by_text('短休').click()
    expect(panel.locator('.timer-confirm')).to_be_visible()
    assert panel.evaluate("!actions.includes('short')")
    panel.get_by_label('确认',exact=True).click()
    panel.get_by_text('记录',exact=True).click()
    assert panel.evaluate("actions.filter(a=>!['enter','leave'].includes(a))")==['start','short','guardian']
    assert panel.locator('.quick-panel').evaluate('e=>e.scrollHeight<=e.clientHeight && e.scrollWidth<=e.clientWidth')
    panel.close()

    shield=browser.new_page(viewport={'width':950,'height':632},device_scale_factor=1.25)
    shield.on('pageerror',lambda e:errors.append(str(e)))
    shield.add_init_script("""
      localStorage.setItem('vigil-ui-prefs-v2','{"theme":"night"}')
      window.vigilDesktop={
        onShieldData(cb){
          window.showShield=(patch={})=>cb({
            verdict:'SHIELD',agentName:'大肥鱼',agentStatusText:'外部助手在线',agentOnline:true,
            localGuardian:true,processName:'t3 code (beta).exe',targetName:'t3 code (beta)',
            headline:'t3 code (beta) · 已暂停',
            usage:{mode:'normal',label:'AGENTS · 今日剩余',remainingSeconds:4500,baseMinutes:75,
              earnedMinutes:0,usedSeconds:0,curfew:'宵禁 23:30',tasks:[],
              scopes:[{label:'学习网站',value:'不限'},{label:'宽限',value:'3/3'}]},...patch
          })
          showShield()
          return ()=>{}
        },
        shieldRequest:async()=>({remaining:30,fresh:true})
      }
    """)
    shield.goto(url+'/#/shield')
    card=shield.locator('.native-shield-card')
    expect(shield.get_by_role('button',name='回到专注')).to_be_visible()
    assert card.evaluate('e=>e.scrollWidth<=e.clientWidth && e.scrollHeight<=e.clientHeight')
    shield.get_by_role('button', name=re.compile('快捷申请')).click()
    expect(shield.get_by_text('可用 30 分钟')).to_be_visible()
    assert card.evaluate('e=>e.scrollWidth<=e.clientWidth')
    expect(shield.get_by_label('申请理由')).to_have_css('resize','none')
    shield.get_by_text('自定义',exact=True).click()
    minutes=shield.get_by_label('分钟',exact=True)
    expect(minutes).to_be_focused()
    assert card.evaluate('e=>e.scrollWidth<=e.clientWidth')
    shield.get_by_label('申请理由').fill('处理审批')
    minutes.fill('1441')
    expect(shield.get_by_text('提交审批')).to_be_disabled()
    minutes.fill('1440')
    expect(shield.get_by_text('提交审批')).to_be_enabled()
    minutes.fill('10')
    expect(shield.get_by_text('提交审批')).to_be_enabled()
    shield.set_viewport_size({'width':320,'height':420})
    shield.evaluate("showShield({headline:'app'.repeat(40),agentName:'A'.repeat(48),agentMessage:'abcd'.repeat(50)})")
    expect(card.locator('h1')).to_have_text('app'*40)
    assert card.evaluate('e=>e.scrollWidth<=e.clientWidth && e.scrollHeight>e.clientHeight')
    shield.get_by_text('回到专注').scroll_into_view_if_needed()
    expect(shield.get_by_text('回到专注')).to_be_in_viewport()
    shield.close()

    prompt=browser.new_page(viewport={'width':496,'height':480},device_scale_factor=1.25,reduced_motion='reduce')
    prompt.on('pageerror',lambda e:errors.append(str(e)))
    prompt.add_init_script("""
      window.quitPrompt={read:async()=>({title:'VIGIL 守护保护确认',message:'VIGIL 正在保护你的专注约定',
        detail:'从托盘退出后将暂停桌面窗口与浏览器守护。',buttons:['继续守护','申请 60 秒应急放行','确认退出']}),
        choose:i=>window.choice=i}
    """)
    prompt.goto(url+'/#/quit')
    expect(prompt.get_by_text('继续守护')).to_be_focused()
    assert prompt.get_by_role('alertdialog').evaluate('e=>e.getBoundingClientRect().top>=24 && e.scrollWidth<=e.clientWidth')
    prompt.keyboard.press('Escape')
    assert prompt.evaluate('window.choice')==0
    prompt.close()
    assert not errors,errors
    browser.close()
    print('Guardian renderer smoke passed')
