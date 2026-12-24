import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { closeDialog, showDialog } from './dialogLifecycle';

class FakeDialog {
  open = false;
  showModalCalls = 0;
  showCalls = 0;
  closeCalls = 0;
  showModal() {
    if (this.open) throw new Error('InvalidStateError');
    this.showModalCalls++;
    this.open = true;
  }
  show() {
    if (this.open) throw new Error('InvalidStateError');
    this.showCalls++;
    this.open = true;
  }
  close() {
    if (!this.open) throw new Error('InvalidStateError: not open');
    this.closeCalls++;
    this.open = false;
  }
}

describe('dialogLifecycle 幂等对话框控制', () => {
  it('重复 showModal/show 不会对已打开对话框二次调用，close 只关闭已打开对话框', () => {
    const dialog = new FakeDialog();
    const el = dialog as unknown as HTMLDialogElement;
    expect(showDialog(el)).toBe(true);
    expect(showDialog(el)).toBe(false);
    expect(dialog.showModalCalls).toBe(1);

    const nonModal = new FakeDialog();
    const popover = nonModal as unknown as HTMLDialogElement;
    expect(showDialog(popover, 'show')).toBe(true);
    expect(showDialog(popover, 'show')).toBe(false);
    expect(nonModal.showCalls).toBe(1);

    expect(closeDialog(el)).toBe(true);
    expect(closeDialog(el)).toBe(false);
    expect(dialog.closeCalls).toBe(1);
    expect(showDialog(null)).toBe(false);
    expect(closeDialog(undefined)).toBe(false);
  });

  it(' StrictMode 重复挂载/清理后重新显示不抛错', () => {
    const dialog = new FakeDialog();
    const el = dialog as unknown as HTMLDialogElement;
    showDialog(el);
    closeDialog(el);
    showDialog(el);
    expect(dialog.showModalCalls).toBe(2);
    expect(dialog.closeCalls).toBe(1);
    expect(dialog.open).toBe(true);
  });

  it('组件不直接调用原生 showModal/show/close，统一经过幂等封装', () => {
    for (const file of [
      'FeatureGuide.tsx',
      'DevAssistantPreview.tsx',
      'CountdownClock.tsx',
      'GoalChanges.tsx',
      'TodayView.tsx',
      'Workbench.tsx',
    ]) {
      const source = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8');
      expect(source, file).not.toMatch(/\.showModal\s*\(/);
      expect(source, file).not.toMatch(/\.show\s*\(\s*\)/);
      expect(source, file).not.toMatch(/\.close\s*\(\s*\)/);
    }
  });
});
