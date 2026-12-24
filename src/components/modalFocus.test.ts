import { afterEach, describe, expect, it, vi } from 'vitest';
import { modalFocus } from './modalFocus';

class FakeElement {
  tabIndex = 0;
  disabled = false;
  visible = true;
  constructor(readonly name: string) {}
  matches(selector: string) {
    return selector === ':disabled' ? this.disabled : false;
  }
  getClientRects() {
    return this.visible ? [{}] : [];
  }
  get isConnected() {
    return true;
  }
  focus() {
    (globalThis.document as unknown as { activeElement: unknown }).activeElement = this;
  }
}

function setup({
  preferred = null as FakeElement | null,
  controls = [new FakeElement('close'), new FakeElement('input'), new FakeElement('submit')],
  fields = [] as FakeElement[],
  dialogOpen = false,
} = {}) {
  const listeners = new Map<string, (event: KeyboardEvent) => void>();
  const opener = new FakeElement('opener');
  const root = {
    querySelector: (selector: string) =>
      selector === '[data-autofocus], [autofocus]' ? preferred : null,
    querySelectorAll: (selector: string) => {
      if (selector.includes('button')) return controls;
      if (selector.includes('input:not')) return fields;
      return [];
    },
  } as unknown as HTMLDivElement;
  const doc = {
    activeElement: opener as unknown,
    querySelector: (selector: string) =>
      selector === 'dialog[open]' && dialogOpen ? {} : null,
    querySelectorAll: (selector: string) =>
      selector === '[aria-modal=true]' ? [root] : [],
    addEventListener: (type: string, fn: (event: KeyboardEvent) => void) => {
      listeners.set(type, fn);
    },
    removeEventListener: (type: string) => {
      listeners.delete(type);
    },
  };
  vi.stubGlobal('HTMLElement', FakeElement);
  vi.stubGlobal('document', doc);
  return { root, opener, controls, listeners, doc };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('modalFocus 焦点管理', () => {
  it('优先聚焦显式标记，其次首个输入控件，最后首个可操作控件', () => {
    const preferred = new FakeElement('preferred');
    const first = setup({ preferred, controls: [new FakeElement('close')] });
    const cleanup = modalFocus(first.root);
    expect(first.doc.activeElement).toBe(preferred);
    cleanup?.();

    const input = new FakeElement('field');
    const second = setup({ fields: [input] });
    const cleanup2 = modalFocus(second.root);
    expect(second.doc.activeElement).toBe(input);
    cleanup2?.();

    const third = setup();
    const cleanup3 = modalFocus(third.root);
    expect(third.doc.activeElement).toBe(third.controls[0]);
    cleanup3?.();
  });

  it('Tab 在首尾之间循环，离开时恢复打开者焦点并移除监听', () => {
    const { root, opener, controls, listeners, doc } = setup();
    const cleanup = modalFocus(root);
    const trap = listeners.get('keydown')!;
    const press = (key: string, shiftKey = false) => {
      const event = { key, shiftKey, defaultPrevented: false, preventDefault: () => {} };
      event.preventDefault = () => {
        event.defaultPrevented = true;
      };
      trap(event as unknown as KeyboardEvent);
      return event;
    };

    doc.activeElement = controls[2];
    expect(press('Tab').defaultPrevented).toBe(true);
    expect(doc.activeElement).toBe(controls[0]);

    doc.activeElement = controls[0];
    expect(press('Tab', true).defaultPrevented).toBe(true);
    expect(doc.activeElement).toBe(controls[2]);

    doc.activeElement = controls[1];
    expect(press('Tab').defaultPrevented).toBe(false);
    expect(doc.activeElement).toBe(controls[1]);

    cleanup?.();
    expect(listeners.has('keydown')).toBe(false);
    expect(doc.activeElement).toBe(opener);
  });

  it('原生对话框打开时不拦截 Tab', () => {
    const { root, controls, listeners, doc } = setup({ dialogOpen: true });
    const cleanup = modalFocus(root);
    const trap = listeners.get('keydown')!;
    doc.activeElement = controls[2];
    let prevented = false;
    trap({ key: 'Tab', shiftKey: false, preventDefault: () => { prevented = true; } } as unknown as KeyboardEvent);
    expect(prevented).toBe(false);
    cleanup?.();
  });
});
