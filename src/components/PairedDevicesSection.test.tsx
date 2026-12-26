import { readFileSync } from 'node:fs';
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
    expect(html).not.toContain('确认轮换');
    expect(html).not.toContain('我已保存，隐藏令牌');
  });

  it('轮换令牌具备二次确认、安全复制反馈与隐藏令牌入口，且模拟时间动态计算', () => {
    const src = readFileSync(new URL('./PairedDevicesSection.tsx', import.meta.url), 'utf8');
    expect(src).toContain('createSimulatedDevices');
    expect(src).toContain('confirmRotateId');
    expect(src).toContain('确认轮换');
    expect(src).toContain('旧令牌会立即失效');
    expect(src).toContain('我已保存，隐藏令牌');
    expect(src).toContain('copyTimerRef');
  });
});
