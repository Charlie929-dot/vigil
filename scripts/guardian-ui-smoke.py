"""Run after npm run build:web. Exercises the real renderer with simulated desktop IPC only."""
import functools
from contextlib import ExitStack
import http.server
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import threading
from playwright.sync_api import sync_playwright, expect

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
    browser=pl.chromium.launch(executable_path=os.getenv('VIGIL_CHROMIUM') or shutil.which('chromium'))
    page=browser.new_page(viewport={'width':1180,'height':780})
    errors=[]
    page.on('pageerror',lambda e:errors.append(str(e)))
    page.set_default_timeout(5000)
    page.add_init_script("const snap="+json.dumps(json.loads(snapshot))+""";
    const data={ruleProposals:[{id:'demo-rule',peerId:'example',name:'Muse',from:'agent',revision:snap.signedPolicy.revision,
      reason:'给晚间阅读留一点时间。',changes:['共享额度（分钟） · 30 → 45'],status:'pending',expires:Date.now()+1800000}],remaining:18,daily:30,fresh:true,background:true,history:
    ['need_info','partial','denied','approved'].map((decision,i)=>({
      decision,id:'example-'+i,key:'row-'+i,app:['discord','steam','bilibili','discord'][i],
      minutes:[0,7,0,5][i],requested:[15,15,15,5][i],reason:['请补充这次讨论需要完成的具体任务。','可以留七分钟验证课程设计。','当前处于专注时段。','可以确认小组作业。'][i],
      own:i!==2,source:i===2?'外部助手 · Muse':'本设备',availableChars:179,createdAt:Date.now()-i*3600000-70000,
      decidedAt:Date.now()-i*3600000-68000,expires:Date.now()+230000-i*3600000,
    }))};
    const peer={active:[{id:'example',name:'Muse',rules:true},{id:'example2',name:'大肥鱼',rules:false}],pending:[],localUrl:'http://127.0.0.1:47829'};
    window.vigilDesktop=new Proxy({
      setOrbState:async state=>{window.orb=state},
      onOrbControl:cb=>{window.control=cb;return ()=>{}},
      copyText:async text=>{window.copied=text},
      isDesktop:true,getSnapshot:async()=>({...snap,onboardingDone:!sessionStorage.wizard,agentBrain:{localGuardian:!sessionStorage.legacy,llmConfigured:sessionStorage.legacy==='1'}}),
      onNavigate:cb=>{window.navigate=cb;return ()=>{}},
      getRuntimeStatus:async()=>({isDesktop:true,serverOnline:true,watcherReady:true,connectionMode:sessionStorage.mode||'local',paired:true,signatureValid:true}),
      connectLocalTrial:async()=>{ sessionStorage.mode='local'; return snap },
      saveLocalGuardianConfig:async cfg=>{
        if(sessionStorage.mode==='remote') throw Error('unexpected save to remote device')
        peer.remote=cfg.tailscaleServeUrl
        window.savedGuardian=cfg
        return cfg
      },
      getLocalGuardianConfig:async()=>({enabled:!sessionStorage.legacy,model:'mock',url:'http://127.0.0.1:11434/v1/chat/completions',dailyMinutes:30,companionEnabled:true,companionPort:47829,windowEvidence:{enabled:false}}),
      guardianRequest:async input=>{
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
      manageCompanions:async()=>peer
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
    expect(page.locator('.orbit.spread .satellite')).to_have_count(6)
    expect(page.locator('.orbit-hint')).to_contain_text('18')
    wait_for_state("window.orb?.status === '规则待确认' && window.orb.tone === 'attention'")
    wait_for_state("Array.from(document.querySelectorAll('.satellite')).every(e=>Number(getComputedStyle(e).opacity)===1)")
    shot('home')
    page.locator('.satellite').nth(0).click()
    task=page.get_by_label('新增今日小目标')
    task.fill('草拟大纲')
    task.press('Enter')
    page.wait_for_function('window.orb.tasks === 1')
    assert '草拟大纲' not in page.evaluate('JSON.stringify(window.orb)')
    page.get_by_label('删除任务 草拟大纲').click()
    page.get_by_text('撤销',exact=True).click()
    expect(page.locator('.task-row')).to_have_count(1)
    page.evaluate("control('start')")
    expect(page.locator('.timer-toggle')).to_have_text('暂停')
    page.locator('.mode-tab').nth(1).click()
    page.keyboard.press('Escape')
    expect(page.locator('.timer-toggle')).to_have_text('暂停')
    page.locator('.mode-tab').nth(1).click()
    page.locator('.timer-confirm button').last.click()
    expect(page.locator('.dial-clock')).to_have_text('05:00')
    page.locator('.satellite').nth(3).click()
    page.locator('.heat-cell').last.click()
    expect(page.locator('.heat-cell').last).to_have_attribute('aria-pressed','true')
    page.keyboard.press('ArrowUp')
    expect(page.locator('.heat-cell').nth(13)).to_be_focused()
    page.emulate_media(reduced_motion='reduce')
    assert page.locator('.cadence-bar').first.evaluate("e=>getComputedStyle(e).animationName==='none'")
    page.emulate_media(reduced_motion='no-preference')
    page.locator('.satellite').nth(1).click()
    reason=page.get_by_label('申请理由')
    reason.fill('小组要确认明天答辩的分工，我负责核对演示顺序。')
    shot('apply')
    page.get_by_role('button',name='新申请',exact=True).click()
    app=page.get_by_label('受限应用')
    app.select_option('steam')
    reason.fill('课程测试')
    page.evaluate('navigate({tab:"guardian",targetApp:"discord.exe"})')
    expect(app).to_have_value('discord')
    expect(reason).to_have_value('')
    page.evaluate('navigate({tab:"guardian",targetApp:"steam.exe"})')
    expect(reason).to_have_value('课程测试')
    page.locator('.satellite').nth(2).click()
    expect(page.locator('.rule-inbox')).to_contain_text('Muse 提出了修改')
    shot('rules')
    page.set_viewport_size({'width':920,'height':650})
    page.emulate_media(reduced_motion='reduce')
    page.keyboard.press('Control+k')
    page.locator('.finder input').fill('夜间模式')
    page.keyboard.press('Enter')
    expect(page.locator('html')).to_have_attribute('data-theme','night')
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
    page.get_by_role('button',name='交给 Muse 签署').click()
    expect(page.locator('.rule-inbox')).to_contain_text('等待 Muse 签署')
    assert page.evaluate("async()=>proposed.peerId==='example' && proposed.baseDigest===(await window.vigilDesktop.getSnapshot()).signedPolicy.digest && Object.keys(proposed.patch).join()==='curfew'")
    page.get_by_role('button',name='复制签署提示词').click()
    wait_for_state("window.copied?.includes('approve_rules')")
    page.get_by_role('button',name='撤回提案').click()
    expect(page.locator('.rule-inbox')).to_contain_text('已撤回')
    page.keyboard.press('Control+k')
    page.locator('.finder input').fill('申请与审批记录')
    page.keyboard.press('Enter')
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
    expect(reason).to_have_value('小组要确认明天答辩的分工，我负责核对演示顺序。')
    page.set_viewport_size({'width':920,'height':620})
    assert page.locator('.desk-body').evaluate('e=>e.scrollWidth<=e.clientWidth')
    page.keyboard.press('Control+k')
    page.locator('.finder input').fill('大肥鱼')
    page.keyboard.press('Enter')
    expect(page.locator('.lg-companion-panel')).to_contain_text('Muse')
    expect(page.locator('.drawer-panel')).not_to_contain_text('通用对话模型')
    page.set_viewport_size({'width':1180,'height':780})
    page.locator('.agent-adapter summary').click()
    expect(page.get_by_text('复制本机 MCP 配置',exact=True)).to_be_disabled()
    page.get_by_label('助手名称').fill('读书助手')
    expect(page.get_by_text('复制本机 MCP 配置',exact=True)).to_be_enabled()
    page.locator('.drawer-body').evaluate('e=>e.scrollTop=e.scrollHeight')
    expect(page.get_by_role('button',name='撤销凭证')).to_have_count(2)
    expect(page.get_by_role('checkbox',name='规则协作').first).to_be_checked()
    shot('partners')
    page.get_by_role('button',name='stdio',exact=True).click()
    page.get_by_label('重启后保持配对').check()
    expect(page.get_by_text('复制 stdio 配置',exact=True)).to_be_enabled()
    page.get_by_role('button',name='HTTP 直连',exact=True).click()
    page.get_by_text('其他电脑或服务器',exact=True).click()
    expect(page.get_by_text('复制本机接入提示词',exact=True)).to_have_count(0)
    page.get_by_label('Tailscale Serve 地址').fill('https://box.test.ts.net')
    expect(page.get_by_text('复制远程 MCP 配置',exact=True)).to_have_count(0)
    page.get_by_text('保存接入设置',exact=True).click()
    wait_for_state("window.savedGuardian?.tailscaleServeUrl==='https://box.test.ts.net'")
    page.get_by_text('检测 Serve 转发',exact=True).click()
    expect(page.get_by_text('复制远程 MCP 配置',exact=True)).to_be_enabled()
    page.locator('.drawer-body').evaluate('e=>e.scrollTop=e.scrollHeight')
    shot('remote')
    page.get_by_role('tab',name='内部守护者',exact=True).click()
    page.get_by_role('button',name='云端 API').click()
    page.get_by_role('button',name='DeepSeek',exact=True).click()
    endpoint=page.get_by_label('云端接口地址（OpenAI 兼容）')
    expect(endpoint).to_have_value('https://api.deepseek.com/v1/chat/completions')
    secret=page.get_by_label('审批 API Key')
    expect(page.get_by_role('button',name='保存并应用')).to_be_disabled()
    page.locator('.drawer-body').evaluate('e=>e.scrollTop=0')
    page.get_by_role('button',name='OpenAI',exact=True).click()
    expect(endpoint).to_have_value('https://api.openai.com/v1/chat/completions')
    vision=page.get_by_label('允许附图审核')
    expect(vision).not_to_be_checked()
    vision.check()
    page.set_viewport_size({'width':1180,'height':890})
    page.locator('.drawer-body').evaluate('e=>e.scrollTop=0')
    shot('internal')
    secret.fill('synthetic-example')
    expect(page.get_by_role('button',name='保存并应用')).to_be_enabled()
    page.get_by_role('button',name='保存并应用').click()
    wait_for_state("window.savedGuardian?.windowEvidence?.useApprovalModel===true")
    assert page.evaluate("savedGuardian.windowEvidence.url===savedGuardian.url && savedGuardian.windowEvidence.model===savedGuardian.model")
    endpoint.fill('https://other.invalid/v1/chat/completions')
    expect(vision).not_to_be_checked()
    expect(secret).to_have_value('')
    page.get_by_role('button',name='本机模型',exact=True).click()
    expect(secret).to_have_count(0)
    expect(page.get_by_label('本机模型地址 (127.0.0.1)')).to_have_value('http://127.0.0.1:11434/v1/chat/completions')
    page.keyboard.press('Escape')
    page.get_by_text('提交补充',exact=True).click()
    expect(page.locator('.record-detail')).to_contain_text('测试时段限制')
    assert page.evaluate('supplement.id')=='example-0'
    page.get_by_text('查询',exact=True).click()
    wait_for_state("window.queried==='example-0'")
    page.get_by_role('button',name='新申请',exact=True).click()
    app.select_option('web:video.example.org')
    reason.fill('录播课程')
    page.get_by_text('提交申请',exact=True).click()
    wait_for_state("window.sent?.domain==='video.example.org' && !('app' in window.sent)")
    page.locator('.orb-button').click()
    expect(page.locator('.orbit.spread')).to_be_visible()
    page.evaluate('sessionStorage.legacy="1"')
    page.reload()
    expect(page.locator('.satellites')).to_contain_text('守护对话')
    page.locator('.satellite').nth(5).click()
    drawer=page.locator('.drawer-panel')
    expect(drawer).not_to_contain_text('通用对话模型')
    expect(drawer).not_to_contain_text('高级')
    page.evaluate('sessionStorage.legacy="new";sessionStorage.mode="remote"')
    page.reload()
    expect(page.locator('.satellites')).to_contain_text('申请与记录')
    page.locator('.satellite').nth(1).click()
    page.get_by_role('button',name='配置审核模型').click()
    expect(page.get_by_role('button',name='保存并应用')).to_have_count(0)
    page.get_by_role('button',name='切换到此设备').click()
    expect(page.get_by_role('button',name='保存并应用')).to_be_enabled()
    page.get_by_text('启用内部 Guardian',exact=True).click()
    expect(page.get_by_role('button',name='云端 API')).to_be_visible()
    page.get_by_role('button',name='保存并应用').click()
    wait_for_state('window.savedGuardian?.enabled===true')
    page.evaluate('sessionStorage.wizard="yes"')
    page.reload()
    page.locator('.preset-card').first.click()
    page.get_by_role('button',name='下一步 · 配置守护者').click()
    wizard=page.locator('.onboarding-body')
    expect(wizard).not_to_contain_text('通用对话模型')
    expect(wizard).not_to_contain_text('高级')
    wizard.get_by_role('button',name='云端 API').click()
    wizard.get_by_role('button',name='OpenAI', exact=True).click()
    expect(wizard.get_by_label('允许附图审核')).not_to_be_checked()
    expect(wizard.get_by_label('云端接口地址（OpenAI 兼容）')).to_have_count(1)
    shot('wizard')
    ball=browser.new_page(viewport={'width':96,'height':92})
    ball.on('pageerror',lambda e:errors.append(str(e)))
    ball.add_init_script("""
      window.vigilLauncher={send:()=>{}, subscribe:cb=>{
        window.updateBall=seconds=>cb({tone:'attention',status:'规则待确认',
          timer:{mode:'focus',seconds,endsAt:0}},false)
        updateBall(1500)
        return ()=>{}
      }}
    """)
    ball.goto(url+'/#/launcher')
    expect(ball.locator('.desktop-launcher .sphere')).to_be_visible()
    expect(ball.locator('.desktop-launcher-tag')).to_have_text('规则待确认')
    ball.evaluate('updateBall(720)')
    expect(ball.get_by_role('timer')).to_have_text('12:00')
    expect(ball.locator('.desktop-launcher-tag')).to_have_text('已暂停')
    ball.close()
    panel=browser.new_page(viewport={'width':288,'height':254})
    panel.set_default_timeout(5000)
    panel.on('pageerror',lambda e:errors.append(str(e)))
    panel.add_init_script("""
      window.actions=[];
      window.vigilLauncher={
        send:action=>actions.push(action),
        subscribe:cb=>{
          cb({tone:'attention',status:'等待补充',timer:{mode:'focus',seconds:720,endsAt:0},
            tasks:3,focus:52,local:true,remaining:18,night:true,modal:false},true)
          return ()=>{}
        }
      }
    """)
    panel.goto(url+'/#/launcher-panel')
    expect(panel.get_by_role('timer')).to_have_text('12:00')
    panel.get_by_text('继续专注').click()
    panel.get_by_text('短休').click()
    expect(panel.locator('.timer-confirm')).to_be_visible()
    assert panel.evaluate("!actions.includes('short')")
    panel.get_by_label('确认',exact=True).click()
    panel.get_by_text('申请',exact=True).click()
    assert panel.evaluate("actions.filter(a=>!['enter','leave'].includes(a))")==['start','short','guardian']
    assert panel.locator('.quick-panel').evaluate('e=>e.scrollHeight<=e.clientHeight && e.scrollWidth<=e.clientWidth')
    panel.close()
    assert not errors,errors
    browser.close()
    print('Guardian renderer smoke passed')
