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
    const end = app.indexOf('  }, []);', start);
    expect(end).toBeGreaterThan(start);
    const body = app.slice(start, end);
    for (const token of [
      'retractTimerRef, celebrateTimerRef, settingsCloseTimerRef, emergencyCloseTimerRef, orbMotionTimerRef',
      'window.clearTimeout(ref.current)',
      'soundscapeEngine.dispose()',
      'setRound([])',
      'setRoundPrompt(false)',
      'setTimer(fresh)',
      'setCycleCompleted(0)',
      'setTheme(\'day\')',
      'setToasts([])',
      'setCelebrating(false)',
      'setDemoExtraRounds(0)',
      'setOrbMotion(null)',
      'setRetractingTab(false)',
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
      'devDesktopBridge?.emitAppChanges([])',
      'resetGuideRef.current()',
    ]) {
      expect(body, token).toContain(token);
    }
    expect(app.match(/resetAppSession\(\);/g)).toHaveLength(2);
    const focusStart = app.indexOf('const resetFocusSession = useCallback(() => {');
    expect(focusStart).toBeGreaterThan(-1);
    const focusBody = app.slice(focusStart, app.indexOf('  }, [client]);', focusStart));
    for (const token of ['focusRegistrationRef.current = null', 'setFocusStatus({ state: \'inactive\' })', 'setTimer(freshTimer(']) {
      expect(focusBody, token).toContain(token);
    }
    expect(app.match(/resetFocusSession\(\);/g)).toHaveLength(2);
  });

  it('计划提醒受统一模态门控，新建应用组弹窗纳入 orbitModal', () => {
    const app = source('../App.tsx');
    expect(app).toContain('rulesModalOpen');
    expect(app).toContain('onModalOpenChange={setRulesModalOpen}');
    expect(app).toMatch(/const reminderSuppressed =[\s\S]*rulesModalOpen[\s\S]*guide\.hubOpen/);
    expect(app).toContain('const reminderPaused = emergencyOpen || quotaOpen;');
    expect(app).toContain('inert={reminderPaused}');
    expect(app).toContain('const orbitModal = reminderSuppressed || reminderPaused;');
    expect(app).toMatch(/<PlanReminder[\s\S]*suppressed=\{reminderSuppressed/);
    const workbench = source('./Workbench.tsx');
    expect(workbench).toContain('if (el?.open)');
    expect(workbench).toContain("document.querySelector('dialog[open]')");
    expect(workbench).toContain(".modal-backdrop, .drawer-backdrop");
  });

  it('沉浸全屏只保留一个 Afterglow 舞台，并让底层界面不可交互', () => {
    const today = source('./TodayView.tsx');
    expect(today).toContain('inert={zen}');
    expect(today).toContain('aria-hidden={zen || undefined}');
    expect(today).toContain('{!zen && renderAfterglowStage(false)}');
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

  it('设置抽屉仅为本机桌面开放真实设备管理，其余环境明确标注模拟或只读', () => {
    const drawer = source('./SettingsDrawer.tsx');
    expect(drawer).toContain('onListDevices');
    expect(drawer).toContain("runtime.isDesktop && runtime.connectionMode === 'local' && onListDevices");
    expect(drawer).toContain('<PairedDevicesSection');
    expect(drawer).toContain('simulated={');
    expect(drawer).toContain("runtime.connectionMode === 'remote'");
    expect(source('./PairedDevicesSection.tsx')).toContain('模拟数据');
  });
});
