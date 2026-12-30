import { expect, it } from 'vitest';
import config from '../vite.config.ts';

it('only registers the worktree preview address for regular Vite servers', () => {
  const registersAddress = (mode) => config({ command: 'serve', mode }).plugins
    .flat().some(plugin => plugin?.name === 'vigil-dev-port-file');
  expect(registersAddress('development')).toBe(true);
  expect(registersAddress('ui-review')).toBe(false);
});
