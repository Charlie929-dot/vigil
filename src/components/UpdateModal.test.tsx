import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { UpdateCompletedPanel, UpdateModal, UpdatePanel, type UpdatesController } from './UpdateModal';

it('requires separate downgrade consent', () => {
  const updates = {
    simulated: true,
    updateState: { phase: 'ready', currentVersion: '2.5.0-nightly.2', latestVersion: '2.4.1', channel: 'stable', downgradeId: 'one', isPortable: false },
  } as UpdatesController;
  const panel = renderToStaticMarkup(<UpdatePanel updates={updates} />);
  expect(panel).toContain('备份');
  expect(panel).toContain('checkbox');
  expect(panel).toMatch(/<button[^>]+disabled[^>]+update-install-btn/);
});

it('shows a dedicated completed window with release notes after restarting', () => {
  const updates = {
    simulated: false,
    handleDismissUpdateCompleted: () => Promise.resolve(),
    updateState: {
      phase: 'up_to_date',
      currentVersion: '2.13.1',
      latestVersion: '2.13.1',
      isPortable: false,
      justUpdated: {
        fromVersion: '2.13.0',
        toVersion: '2.13.1',
        releaseNotes: '• 修复若干问题\n• 新增醒目更新入口',
        channel: 'stable',
        installedAt: 1,
      },
    },
  } as unknown as UpdatesController;
  const panel = renderToStaticMarkup(<UpdateCompletedPanel updates={updates} onClose={() => {}} />);
  expect(panel).toContain('更新完成');
  expect(panel).toContain('v2.13.0');
  expect(panel).toContain('v2.13.1');
  expect(panel).toContain('修复若干问题');
  expect(panel).toContain('知道了');

  const modal = renderToStaticMarkup(<UpdateModal open updates={updates} onClose={() => {}} />);
  expect(modal).toContain('更新完成');
  expect(modal).toContain('本次更新内容');
  expect(modal).not.toContain('update-channel-row');
});

it('marks simulated restart completion as simulated', () => {
  const updates = {
    simulated: true,
    handleDismissUpdateCompleted: () => Promise.resolve(),
    updateState: {
      phase: 'up_to_date',
      currentVersion: '2.13.1',
      isPortable: false,
      justUpdated: { fromVersion: '2.13.0', toVersion: '2.13.1', installedAt: 1 },
    },
  } as unknown as UpdatesController;
  const panel = renderToStaticMarkup(<UpdateCompletedPanel updates={updates} onClose={() => {}} />);
  expect(panel).toContain('模拟更新完成');
  expect(panel).toContain('本次更新未附带详细说明');
});
