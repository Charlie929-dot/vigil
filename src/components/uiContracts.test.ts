import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function source(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

describe('前端交互回归契约', () => {
  it('重置本机数据统一清理进行中的会话、计时器、浮层、音频与探索状态', () => {
    const app = source('../App.tsx');
    const start = app.indexOf('const resetAppSession = useCallback(() => {');
    expect(start).toBeGreaterThan(-1);
    const end = app.indexOf('  const resetLocalStateFlow = useCallback', start);
    expect(end).toBeGreaterThan(start);
    const body = app.slice(start, end);
    for (const token of [
      'celebrateTimerRef, settingsCloseTimerRef, emergencyCloseTimerRef, orbMotionTimerRef',
      'window.clearTimeout(ref.current)',
      'soundscapeEngine.dispose()',
      'focusSession.reset()',
      'resetThoughts()',
      'resetAppearance()',
      'setTheme(\'day\')',
      'setToasts([])',
      'setCelebrating(false)',
      'setDemoExtraRounds(0)',
      'setOrbMotion(null)',
      'setTab(null)',
      'setDraft(\'\')',
      'setQuotaOpen(false)',
      'setSettingsOpen(false)',
      'setEmergencyOpen(false)',
      'setAppChangeModalOpen(false)',
      'setPendingAppChanges([])',
      'setPendingRulesDraft(null)',
      'setRequestedRulesCategory(null)',
      'setRulesModalOpen(false)',
      'setRecentVisitedHosts([])',
      'setSnapshot(null)',
      'setOnboardingStartStep(1)',
      'setShowOnboarding(true)',
      'hostAdapter.clearAppChangesPreview()',
      'resetGuideRef.current()',
    ]) {
      expect(body, token).toContain(token);
    }
    const flowEnd = app.indexOf('  const handleNavigateTour = useCallback', end);
    expect(flowEnd).toBeGreaterThan(end);
    const flowBody = app.slice(end, flowEnd);
    expect(flowBody).toContain('focusSession.reset();');
    expect(flowBody).toContain('await saveChoice(initialSkin);');
    expect(flowBody).toContain('resetAppSession();');
    expect(app).toContain('onResetFresh: resetLocalStateFlow');
    expect(app).toContain('await resetLocalStateFlow();');

    const focusSession = source('../engine/useFocusSession.ts');
    const resetStart = focusSession.indexOf('const reset = useCallback(() => {');
    expect(resetStart).toBeGreaterThan(-1);
    const resetBody = focusSession.slice(resetStart, focusSession.indexOf('}, [client, guard, setRound]);', resetStart));
    for (const token of [
      'guard.reset(Date.now(), client.setFocusExpectation)',
      'setFocusStatus({ state: \'inactive\' })',
      'setRound([])',
      'setRoundPrompt(false)',
      'setCycleCompleted(0)',
      'freshTimer(\'focus\',',
      'setTimer(fresh)',
    ]) {
      expect(resetBody, token).toContain(token);
    }
  });

  it('计划提醒受统一模态门控，新建应用组弹窗纳入 orbitModal', () => {
    const app = source('../App.tsx');
    expect(app).toContain('rulesModalOpen');
    expect(app).toContain('onModalOpenChange={setRulesModalOpen}');
    expect(app).toMatch(/const reminderSuppressed =[\s\S]*rulesModalOpen[\s\S]*guide\.hubOpen/);
    expect(app).toContain('const reminderPaused = emergencyOpen || quotaOpen || settingsOpen;');
    expect(app).toContain('inert={reminderPaused}');
    expect(app).toContain("systemNotifications={settingsOpen ? 'defer' :");
    expect(source('./PlanReminder.tsx')).toMatch(/systemNotifications === 'defer'\) return;\s*const freshIds = [^;]+notifiedRef\.current\.has/);
    expect(app).toContain('const orbitModal = reminderSuppressed || reminderPaused;');
    expect(app).toMatch(/<PlanReminder[\s\S]*suppressed=\{reminderSuppressed/);
    const workbench = source('./Workbench.tsx');
    expect(workbench).toContain('if (el?.open)');
    expect(workbench).toContain("document.querySelector('dialog[open]')");
    expect(workbench).toContain(".modal-backdrop, .drawer-backdrop");
  });

  it('沉浸全屏只保留一个 Afterglow 舞台，并让底层界面不可交互', () => {
    const today = source('./TodayView.tsx');
    expect(today).toContain('inert={showZenPortal}');
    expect(today).toContain('aria-hidden={showZenPortal || undefined}');
    expect(today).toMatch(/\{!showZenPortal && \(focusMemo\?\.panel \? <MemoPanel [^>]+\/> : renderAfterglowStage\(false\)\)\}/);
    expect(today.match(/renderAfterglowStage\(false\)/g)).toHaveLength(1);
  });

  it('规则页提供常访站点候选并把新应用组弹窗状态回传给 App', () => {
    const section = source('./rules/RulesDomainSection.tsx');
    expect(section).toContain('常访站点候选');
    expect(section).toContain('adoptCandidateDomain');
    expect(section).toContain('recentHostsSimulated');
    const controller = source('./rules/useRulesController.ts');
    expect(controller).toContain('onModalOpenChange?.(newGroupModalOpen)');
    const app = source('../App.tsx');
    expect(app).toContain('recentVisitedHosts={recentVisitedHosts}');
    expect(app).toContain('recentHostsSimulated={recentHostsSimulated}');
  });

  it('设置抽屉仅为本机桌面开放真实设备管理，其他环境保持只读或隔离', () => {
    const drawer = source('./SettingsDrawer.tsx');
    expect(drawer).toContain('onListDevices');
    expect(drawer).toContain("runtime.isDesktop && runtime.connectionMode === 'local' && onListDevices");
    expect(drawer).toContain('<PairedDevicesSection');
    expect(drawer).toContain('simulated={');
    expect(drawer).toContain("runtime.connectionMode === 'remote'");
    expect(source('./PairedDevicesSection.tsx')).not.toContain('模拟数据');
  });

  it('布局与操作稳定性：滚动条稳定占位、计时主按钮居中锁定、浮层不推挤文档流', () => {
    const appCss = source('../styles/app.css');
    expect(appCss).toMatch(/html\s*\{[^}]*scrollbar-gutter:\s*stable/s);
    expect(appCss).toMatch(/\.ag-actions\s*\{[^}]*grid-template-columns:\s*1fr auto 1fr/s);
    expect(appCss).toMatch(/\.ag-progress-track\.is-idle\s*\{[^}]*visibility:\s*hidden/s);
    expect(appCss).toMatch(/\.app-change-banner\s*\{[^}]*position:\s*fixed/s);
    expect(appCss).toMatch(/\.zen-sleep-banner\s*\{[^}]*var\(--stage-bottom/s);

    const today = source('./TodayView.tsx');
    expect(today).toContain('ag-progress-track${timerActive && !countUp ? \'\' : \' is-idle\'}');
    expect(today).toContain('className="ag-actions-side"');

    const goalBoardCss = source('./goalBoard.css');
    expect(goalBoardCss).not.toContain('.gt-toast');
    expect(appCss).toMatch(/\.verdict-pill\s*\{[^}]*width:\s*fit-content/s);
    expect(goalBoardCss).toMatch(/\.gt-scroll,\s*\.today-quota\s*\{[^}]*scrollbar-gutter:\s*stable/s);
    expect(goalBoardCss).toMatch(/\.gt-board \.gt-now-locate\s*\{[^}]*min-width:\s*74px/s);

    const ruleEditorCss = source('../styles/ruleEditor.css');
    expect(ruleEditorCss).toMatch(/\.domain-adopt-banner\s*\{[^}]*position:\s*fixed/s);
    expect(ruleEditorCss).toMatch(/\.detected-apps-grid\s*\{[^}]*scrollbar-gutter:\s*stable/s);
    for (const [, selector, body] of ruleEditorCss.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
      if (!/data-drop-|data-dragging|\.rule-drag-chip|\.group-item|\.detected-apps-card/.test(selector)) continue;
      expect(body, selector.trim()).not.toMatch(/(^|[;\s])transform\s*:|transition:[^;]*transform/);
    }
    const rulesController = source('./rules/useRulesController.ts');
    const rulesView = source('./RulesView.tsx');
    const dragLift = source('./rules/dragLift.ts');
    expect(rulesView).not.toContain('RulesDragGhost');
    expect(ruleEditorCss).not.toContain('.rule-drag-ghost');
    expect(ruleEditorCss).toMatch(/\.rule-drag-chip\[data-lifted=true\]/);
    expect(rulesController).toContain('liftChip(');
    expect(rulesController).toContain("window.addEventListener('keydown', onKeyDown, true)");
    expect(dragLift).toContain('source.cloneNode(true)');
    const liftTransform = dragLift.match(/lift\.el\.style\.transform = ([^;]+);/)?.[1] ?? '';
    expect(liftTransform).toContain('translate3d');
    expect(liftTransform).not.toMatch(/scale|rotate/);
    const ruleGuide = source('./RuleGuide.tsx');
    expect(ruleGuide).not.toContain('className="gt-pool"');

    const companion = source('./CompanionPanel.tsx');
    expect(companion).toContain('const stateLoaded = state !== undefined;');
    expect(companion).toContain('stateLoaded && activeCount === 0');

    const zenLock = source('./ZenLockControl.tsx');
    expect(zenLock).not.toContain('key={pulseKey}');
  });

  it('默认专注壁纸与暗角层保持柔和无径向光晕', () => {
    const skinsCss = source('./focusSkins.css');
    const appCss = source('../styles/app.css');
    const skinsTsx = source('./FocusSkins.tsx');
    expect(skinsCss).not.toContain('radial-gradient');
    const vignetteMatch = appCss.match(/\.afterglow-vignette\s*\{[^}]*\}/s);
    expect(vignetteMatch?.[0]).toBeTruthy();
    expect(vignetteMatch?.[0]).not.toContain('radial-gradient');
    expect(skinsTsx).not.toMatch(/radialGradient|feGaussianBlur/);
  });

  it('全屏拦截页、引导页与网页端背景不使用大面积径向光晕渐变', () => {
    const appCss = source('../styles/app.css');
    const orbitCss = source('../styles/orbit.css');
    const devDesktopCss = source('../styles/devDesktop.css');
    const blockedCss = source('../../extension/blocked.css');

    for (const selector of [
      /\.native-shield-root\s*\{[^}]*\}/s,
      /\.native-shield-root\.is-curfew\s*\{[^}]*\}/s,
      /\.native-shield-root\.is-emergency\s*\{[^}]*\}/s,
      /\.onboarding-shell\s*\{[^}]*\}/s,
    ]) {
      const match = appCss.match(selector);
      expect(match?.[0]).toBeTruthy();
      expect(match?.[0]).not.toContain('radial-gradient');
    }

    const orbitBody = orbitCss.match(/html:has\(\.orbit\[data-desktop=false\]\)\s+body\s*\{[^}]*\}/s);
    expect(orbitBody?.[0]).toBeTruthy();
    expect(orbitBody?.[0]).not.toContain('radial-gradient');

    const orbitShield = orbitCss.match(/\.native-shield-root\s*\{[^}]*\}/s);
    expect(orbitShield?.[0]).toBeTruthy();
    expect(orbitShield?.[0]).not.toContain('radial-gradient');

    const blockedBody = blockedCss.match(/^body\s*\{[^}]*\}/m);
    expect(blockedBody?.[0]).toBeTruthy();
    expect(blockedBody?.[0]).not.toContain('radial-gradient');

    expect(devDesktopCss).not.toContain('radial-gradient');
  });
});
