import { describe, expect, it } from 'vitest';
import {
  COMPANION_ONLINE_WINDOW_MS,
  companionLastSeen,
  companionSummary,
  effectiveRuleScope,
  reconnectPrompt,
  replacementState,
  pairingGoals,
  pairingPermissions,
  pairingRules,
  goalPermissionChange,
  rulePermissionChange,
  isCompanionOnline,
} from './companionView';
import type { CompanionStatus } from '../types';

const now = 1_800_000_000_000;

function status(overrides: Partial<CompanionStatus> = {}): CompanionStatus {
  return {
    enabled: true,
    localUrl: 'http://127.0.0.1:47829',
    active: [],
    pending: [],
    ...overrides,
  };
}

describe('外部助手页面状态', () => {
  it('仅在本次确认的助手领取凭证后移除旧身份', () => {
    const old = { id: 'old', name: 'Muse' };
    const peer = { id: 'new', name: 'Muse' };
    const pending = [{ ...peer, code: '123456', status: 'approved', expires: now + 1000 }];
    const active = [old, { ...peer, id: 'other' }];
    expect(replacementState(status({ active, pending }), 'old', 'new')).toBe('waiting');
    expect(replacementState(status({ active }), 'old', 'new')).toBe('stop');
    expect(replacementState(status({ active }), 'old', 'old')).toBe('stop');
    expect(replacementState(status({ active: [peer] }), 'old', 'new')).toBe('stop');
    expect(replacementState(status({ active: [...active, peer] }), 'old', 'new')).toBe('revoke');
  });

  it('重连只针对原助手，模拟不包含实际命令', () => {
    const prompt = reconnectPrompt('Muse', false);
    for (const word of ['Muse', '无法唯一确定', '仅有一次性邀请', '不要新建或覆盖 profile']) expect(prompt).toContain(word);
    const preview = reconnectPrompt('Muse', true);
    expect(preview).toContain('预览示例');
    expect(preview).not.toMatch(/--restart|install-service|vigil-doctor/);
  });

  it('普通邀请可预选，缩小范围会清除资料授权，主动申请始终关闭全部权限', () => {
    const all = pairingPermissions(false);
    expect(all).toEqual({goalScope:'all', goals:true, attachments:true, emergency:true, rules:true, ruleScope:'auto'});
    const own = pairingPermissions(false, {...all, goalScope:'own', emergency:false, ruleScope:'collab'});
    expect(own).toMatchObject({goalScope:'off',goals:false,attachments:false, emergency:false, rules:true, ruleScope:'collab'});
    expect(pairingPermissions(false, {...own, goalScope:'all'}).attachments).toBe(false);
    expect(pairingPermissions(true, all)).toEqual({goalScope:'off', goals:false, attachments:false, emergency:false, rules:false, ruleScope:'off'});
    expect(pairingRules(false, undefined, true)).toEqual({ rules: true, ruleScope: 'collab' });
    expect(pairingRules(false, undefined, false)).toEqual({ rules: false, ruleScope: 'off' });
    expect(rulePermissionChange('enable_auto_rules')).toEqual({ rules: true, ruleScope: 'auto' });
    expect(rulePermissionChange('enable_rules')).toEqual({ rules: true, ruleScope: 'collab' });
    expect(rulePermissionChange('disable_rules')).toEqual({ rules: false, ruleScope: 'off' });
    expect(effectiveRuleScope({ rules: true })).toBe('collab');
    expect(effectiveRuleScope({ rules: true, ruleScope: 'auto' })).toBe('auto');
    expect(effectiveRuleScope({ rules: false })).toBe('off');
  });

  it('按选定范围配对，反向配对默认关闭，普通配对默认全部', () => {
    expect(pairingGoals(false, 'all')).toEqual({ goalScope: 'all', goals: true });
    expect(pairingGoals(true, 'all')).toEqual({ goalScope: 'off', goals: false });
    expect(pairingGoals(false, undefined)).toEqual({ goalScope: 'all', goals: true });
    expect(pairingGoals(false, 'off')).toEqual({ goalScope: 'off', goals: false });
    expect(goalPermissionChange('enable_all_goals')?.goalScope).toBe('all');
    expect(goalPermissionChange('enable_goals')).toBeUndefined();
    expect(goalPermissionChange('disable_goals')?.goals).toBe(false);
    expect(goalPermissionChange('ack_goals')).toBeUndefined();
  });

  it('30 秒内有认证通信视为在线，未来时间戳不误判', () => {
    expect(COMPANION_ONLINE_WINDOW_MS).toBe(30_000);
    expect(isCompanionOnline(now - COMPANION_ONLINE_WINDOW_MS + 1, now)).toBe(true);
    expect(isCompanionOnline(now - COMPANION_ONLINE_WINDOW_MS, now)).toBe(false);
    expect(isCompanionOnline(now - 60_000, now)).toBe(false);
    expect(isCompanionOnline(now + 60_000, now)).toBe(false);
    expect(isCompanionOnline(undefined, now)).toBe(false);
  });

  it('把最后通信时间转换成易读摘要并保留精确时间', () => {
    expect(companionLastSeen(now - 500, now)).toMatchObject({ online: true, label: '刚刚通信' });
    expect(companionLastSeen(now - 1_500, now)).toMatchObject({ online: true, label: '1 秒前通信' });
    expect(companionLastSeen(now - 18_000, now)).toMatchObject({ online: true, label: '18 秒前通信' });
    expect(companionLastSeen(now - 30_000, now)).toMatchObject({ online: false, label: '心跳中断 30 秒' });
    expect(companionLastSeen(now - 60_000, now)).toMatchObject({ online: false, label: '心跳中断 1 分钟' });
    expect(companionLastSeen(now - 5 * 60_000, now)).toMatchObject({ online: false, label: '心跳中断 5 分钟' });
    expect(companionLastSeen(now - 2 * 3_600_000, now)).toMatchObject({ online: false, label: '心跳中断 2 小时' });
    expect(companionLastSeen(now - 2 * 86_400_000, now)).toMatchObject({ online: false, label: '心跳中断 2 天' });
    expect(companionLastSeen(undefined, now)).toEqual({
      online: false,
      label: '已配对，尚未收到通信',
      full: '尚无通信记录',
    });
  });

  it('按监听、配对、在线顺序汇总核心状态', () => {
    expect(companionSummary({ enabled: false, status: status(), now }).tone).toBe('off');
    const error = companionSummary({ enabled: true, status: status({ listenError: 'EADDRINUSE' }), now });
    expect(error).toMatchObject({ tone: 'error', title: '外部助手端口异常' });
    expect(error.detail).toContain('EADDRINUSE');

    const waiting = companionSummary({ enabled: true, status: status(), now });
    expect(waiting).toMatchObject({ tone: 'waiting', title: '连接一个 AI 助手', chip: '等待连接' });

    const pending = companionSummary({
      enabled: true,
      status: status({ pending: [{ id: 'p', name: '助手', code: '123456', expires: now + 60_000, status: 'pending' }] }),
      now,
    });
    expect(pending).toMatchObject({ tone: 'waiting', title: '等待确认连接', pendingCount: 1 });
    expect(pending.chip).toBeUndefined();
    const waitingClaim = companionSummary({
      enabled: true,
      status: status({ pending: [{ id: 'p', name: '助手', code: '123456', expires: now + 60_000, status: 'approved' }] }),
      now,
    });
    expect(waitingClaim).toMatchObject({ tone: 'waiting', title: '等待助手完成连接' });

    const online = companionSummary({
      enabled: true,
      status: status({
        active: [
          { id: 'a', name: '在线助手', lastSeen: now - 1_000 },
          { id: 'b', name: '离线助手', lastSeen: now - 120_000 },
        ],
      }),
      now,
    });
    expect(online).toMatchObject({
      tone: 'online',
      title: '外部助手已连接',
      chip: '在线 1/2',
      onlineCount: 1,
      pairedCount: 2,
    });
    expect(online.detail).toContain('全部离线 30 秒后');

    const offline = companionSummary({
      enabled: true,
      status: status({ active: [{ id: 'a', name: '离线助手', lastSeen: now - 120_000 }] }),
      now,
    });
    expect(offline).toMatchObject({ tone: 'offline', title: '外部助手离线', chip: '0/1 在线' });
    expect(offline.detail).toContain('心跳中断');
    expect(offline.detail).toContain('2 分钟');
    expect(offline.detail).toContain('仅作自律工具');

    const neverSeen = companionSummary({
      enabled: true,
      status: status({ active: [{ id: 'a', name: '新助手' }] }),
      now,
    });
    expect(neverSeen).toMatchObject({ tone: 'offline', title: '外部助手离线', chip: '0/1 在线' });
    expect(neverSeen.detail).toContain('尚未收到通信');
  });
});
