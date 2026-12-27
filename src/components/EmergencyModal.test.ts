import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { EmergencyModal } from './EmergencyModal';
import type { DisciplineStatus, EmergencyState } from '../types';

const noop = async () => {};
const idle: EmergencyState = {
  phase: 'idle',
  requestId: '',
  startedAt: 0,
  waitEndsAt: 0,
  releaseEndsAt: 0,
  reason: '',
};

function render(overrides: Partial<Parameters<typeof EmergencyModal>[0]> = {}) {
  return renderToStaticMarkup(createElement(EmergencyModal, {
    open: true,
    agentName: '外部助手',
    agentOnline: true,
    serverOnline: true,
    emergency: idle,
    onClose() {},
    onStart: noop,
    onCancel: noop,
    ...overrides,
  }));
}

function discipline(overrides: Partial<DisciplineStatus> = {}): DisciplineStatus {
  return { at: Date.now() - 120_000, offline: true, target: 'docs.example.org', minutes: 10, pending: 0, ...overrides };
}

describe('EmergencyModal 紧急恢复流程', () => {
  it('保留背景提醒所在的模态层，让紧急窗口只负责虚化背景', () => {
    expect(render()).toContain('class="modal-backdrop emergency-modal-backdrop"');
  });

  it('先展示清晰的申请范围与三步流程', () => {
    const html = render();
    expect(html).toContain('紧急恢复');
    expect(html).toContain('提交申请');
    expect(html).toContain('助手收件审批');
    expect(html).toContain('临时放行 30 分钟');
    expect(html).toContain('本次范围');
    expect(html).toContain('全部应用与网站');
    expect(html).toContain('提交应急申请');
    expect(html).not.toContain('离线自律放行（助手离线可用）');
  });

  it('助手离线时说明当前仅自律模式，仍可提交应急申请', () => {
    const html = render({ agentOnline: false, discipline: discipline({ offline: true, pending: 2 }) });
    expect(html).toContain('外部助手未连通 · 当前仅自律模式');
    expect(html).toContain('不会强制拦截应用、网站或阻止退出');
    expect(html).toContain('待补报 2 项');
    expect(html).toContain('提交应急申请');
    expect(html).not.toContain('离线自律放行（助手离线可用）');
  });

  it('服务离线或未收到有效心跳时同样降级为自律模式', () => {
    const offlineHtml = render({ serverOnline: false });
    expect(offlineHtml).toContain('外部助手未连通 · 当前仅自律模式');
    expect(offlineHtml).toContain('服务当前离线');
    const noPulseHtml = render({
      localGuardian: true,
      agentOnline: false,
      emergencyPermission: true,
      discipline: undefined,
    });
    expect(noPulseHtml).toContain('当前仅自律模式');
    expect(noPulseHtml).toContain('提交应急申请');
  });

  it('未开启应急审批时说明原因并阻止提交', () => {
    const html = render({ localGuardian: true, emergencyPermission: false, agentOnline: undefined });
    expect(html).toContain('还没有助手开启「应急审批」');
    expect(html).toMatch(/data-tour="emergency-submit-btn" disabled=""/);
    expect(html).not.toContain('助手收件后才开始 60 秒审批');
  });

  it('等待送达助手机器时说明尚未计时，并允许取消申请', () => {
    const html = render({
      agentOnline: false,
      emergency: { ...idle, phase: 'waiting', requestId: 'EMG-1', target: '*', startedAt: Date.now(), reason: '处理急事' },
    });
    expect(html).toContain('申请已提交 · 等待送达助手机器');
    expect(html).toContain('尚未开始计时');
    expect(html).toContain('当前仅自律模式，不会强制拦截');
    expect(html).toContain('处理急事');
    expect(html).toContain('不需要了，取消申请');
    expect(html).not.toContain('aria-label="应急倒计时剩余');
  });

  it('仅收到助手机器回执（即使 startedAt 与本机不同）时不开始计时', () => {
    const now = Date.now();
    const html = render({
      emergency: {
        ...idle,
        phase: 'waiting',
        requestId: 'EMG-2',
        target: '*',
        startedAt: now - 5_000,
        reason: '紧急查资料',
        machineAcks: [
          {
            peerId: 'peer-1',
            peerName: 'kabubu',
            requestId: 'EMG-2',
            startedAt: now - 2_000,
            ackedAt: now - 1_000,
          },
          {
            peerId: 'peer-other',
            peerName: '旧请求助手',
            requestId: 'EMG-OLD',
            startedAt: now - 99_000,
            ackedAt: now - 98_000,
          },
        ],
      },
    });
    expect(html).toContain('助手机器已收到 · 等待助手判断');
    expect(html).toContain('kabubu');
    expect(html).not.toContain('旧请求助手');
    expect(html).toContain('尚未开始 60 秒计时');
    expect(html).not.toContain('aria-label="应急倒计时剩余');
    expect(html).not.toContain('已收件 · 等待审批');
  });

  it('收件后展示 60 秒审批倒计时与超时放行说明', () => {
    const now = Date.now();
    const html = render({
      emergency: {
        ...idle, phase: 'waiting', requestId: 'EMG-3', target: '*', startedAt: now,
        receivedAt: now, waitEndsAt: now + 60_000,
      },
    });
    expect(html).toContain('外部助手 已收件 · 等待审批');
    expect(html).toContain('倒计时结束前未被拒绝，将自动临时放行全部应用与网站 30 分钟');
    expect(html).toContain('aria-label="应急倒计时剩余');
    expect(html).toContain('不需要了，取消申请');
  });

  it('放行中说明来源、剩余时间与恢复守护入口', () => {
    const now = Date.now();
    const html = render({
      emergency: {
        ...idle, phase: 'auto_released', target: '*', startedAt: now - 60_000,
        receivedAt: now - 60_000, waitEndsAt: now, releaseEndsAt: now + 60_000, decidedBy: 'timeout',
      },
    });
    expect(html).toContain('全部应用与网站已临时放行');
    expect(html).toContain('应急临时放行生效中 · 剩余 01:00');
    expect(html).toContain('60 秒内未收到拒绝，已自动放行全部应用与网站');
    expect(html).toContain('急事已办完，恢复守护');
    expect(html).toContain('保持放行并关闭');
  });

  it('离线自律放行只说明单个目标，不夸大为全局放行', () => {
    const now = Date.now();
    const html = render({
      discipline: discipline({ offline: false, target: '', pending: 1 }),
      emergency: {
        ...idle, phase: 'approved', selfGranted: true, target: 'docs.example.org',
        requestId: 'SELF-1', startedAt: now, releaseEndsAt: now + 120_000, decidedBy: 'user',
      },
    });
    expect(html).toContain('离线自律放行生效中 · 剩余 02:00');
    expect(html).toContain('仅放行 docs.example.org');
    expect(html).not.toContain('全局放行全部应用与网站');
    expect(html).toContain('急事已办完，恢复守护');
  });

  it('区分助手拒绝与离线自律放行被撤回', () => {
    const denied = render({ emergency: { ...idle, phase: 'denied', decidedBy: 'guardian' } });
    expect(denied).toContain('上一次应急申请已被 外部助手 拒绝');
    expect(denied).toContain('提交应急申请');
    const revoked = render({
      emergency: { ...idle, phase: 'denied', decidedBy: 'guardian', selfGranted: true, target: 'docs.example.org' },
    });
    expect(revoked).toContain('离线自律放行已被外部助手撤回');
    expect(revoked).not.toContain('上一次应急申请已被');
  });
});
