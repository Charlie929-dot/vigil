import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { UpdatePanel, UpdateBanner, type UpdatesController } from './UpdateModal';

it('requires separate downgrade consent and removes direct banner installation', () => {
  const updates = {
    simulated: true,
    updateState: { phase: 'ready', currentVersion: '2.5.0-nightly.2', latestVersion: '2.4.1', channel: 'stable', downgradeId: 'one', isPortable: false },
  } as UpdatesController;
  const panel = renderToStaticMarkup(<UpdatePanel updates={updates} />);
  expect(panel).toContain('备份');
  expect(panel).toContain('checkbox');
  expect(panel).toMatch(/<button[^>]+disabled[^>]+update-install-btn/);
  expect(renderToStaticMarkup(<UpdateBanner updates={updates} dismissedKey={null} onDismiss={() => {}} onOpenModal={() => {}} />)).not.toContain('update-banner-install');
});
