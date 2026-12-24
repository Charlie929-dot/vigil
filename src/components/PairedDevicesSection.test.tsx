import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PairedDevicesSection } from './PairedDevicesSection';

afterEach(() => {
  vi.unstubAllGlobals();
});

const devices = [
  {
    id: 'dev-real', name: 'Work PC', platform: 'win32', pairedAt: 1, lastSeenAt: 2,
    activeProcess: 'code.exe', extensionConnected: true, desktopWatcherReady: true,
  },
];

describe('PairedDevicesSection 已配对设备', () => {
  it('开发演示明确标注模拟数据并提供撤销与轮换入口', () => {
    const html = renderToStaticMarkup(createElement(PairedDevicesSection, {
      devices: [],
      simulated: true,
    }));
    expect(html).toContain('data-tour="settings-devices"');
    expect(html).toContain('模拟数据');
    expect(html).toContain('不会连接真实服务');
    expect(html).toContain('Windows Desktop');
    expect(html).toContain('轮换令牌');
    expect(html).toContain('撤销');
  });

  it('仅桌面本机提供操作时列表仍可只读展示真实设备', () => {
    const html = renderToStaticMarkup(createElement(PairedDevicesSection, {
      devices,
      readOnlyNote: '当前为远程连接，设备令牌请在本机桌面端的设置中管理。',
    }));
    expect(html).toContain('Work PC');
    expect(html).toContain('当前为远程连接');
    expect(html).toContain('1 台');
    expect(html).not.toContain('模拟数据');
    expect(html).not.toContain('轮换令牌');
    expect(html).not.toContain('确认撤销');
  });

  it('提供本机设备操作时显示令牌管理按钮', () => {
    const html = renderToStaticMarkup(createElement(PairedDevicesSection, {
      devices,
      onList: async () => devices,
      onRevoke: async () => ({ ok: true, devices }),
      onRotate: async () => ({ ok: true, deviceToken: 'one-time', devices }),
    }));
    expect(html).toContain('轮换令牌');
    expect(html).toContain('撤销');
    expect(html).toContain('刷新');
    expect(html).toContain('撤销后该设备立即无法访问');
  });
});
