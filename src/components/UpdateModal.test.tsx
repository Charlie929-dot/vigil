import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { UpdatePanel, type UpdatesController } from './UpdateModal';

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
