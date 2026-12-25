import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function readProjectFile(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

describe('UI/UX 设计系统与基础控件契约', () => {
  it('main.tsx 在基础样式之后引入独立设计系统样式表', () => {
    const main = readProjectFile('../main.tsx');
    const appIdx = main.indexOf("./styles/app.css");
    const workbenchIdx = main.indexOf("./styles/workbench.css");
    const interactionsIdx = main.indexOf("./styles/interactions.css");
    const dsIdx = main.indexOf("./styles/design-system.css");
    expect(appIdx).toBeGreaterThan(-1);
    expect(workbenchIdx).toBeGreaterThan(-1);
    expect(interactionsIdx).toBeGreaterThan(-1);
    expect(dsIdx).toBeGreaterThan(interactionsIdx);
  });

  it('theme.css 定义统一的焦点环与浮层表面 Token', () => {
    const theme = readProjectFile('../../extension/theme.css');
    expect(theme).toContain('--focus-ring:');
    expect(theme).toContain('--surface-elevated:');
    expect(theme).toContain('--glass-surface:');
  });

  it('design-system.css 提供无障碍定制开关、复选框、下拉框与动效降级', () => {
    const ds = readProjectFile('../styles/design-system.css');
    expect(ds).toContain('input.switch-input[type="checkbox"]');
    expect(ds).toContain('select.text-input');
    expect(ds).toContain('prefers-reduced-motion: reduce');
  });
});
