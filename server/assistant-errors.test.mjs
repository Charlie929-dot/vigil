import { describe, expect, it } from 'vitest';
import { assistantError } from './assistant-errors.mjs';
import { submitGoal, syncGoalVersions } from './goal-inbox.mjs';
import { guardianRules } from './guardian-rules.mjs';
import { VigilStore } from './store.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

describe('assistant structured errors', () => {
  it('constructs structured errors with code, retryable, and extra recovery hints', () => {
    const err = assistantError(409, 'CONFLICT_REVISION', '版本已变化，请重新查询 list_goals', {
      retryable: true,
      currentRevision: 7,
      hint: '请先重新读取最新列表',
    });
    expect(err).toBeInstanceOf(Error);
    expect(err.statusCode).toBe(409);
    expect(err.message).toBe('版本已变化，请重新查询 list_goals');
    expect(err.details).toEqual({
      code: 'CONFLICT_REVISION',
      message: '版本已变化，请重新查询 list_goals',
      retryable: true,
      currentRevision: 7,
      hint: '请先重新读取最新列表',
    });
  });

  it('defaults retryable to true for 429/503 and false otherwise, and attaches retryAfterMs on 429', () => {
    const rateLimited = assistantError(429, 'RATE_LIMITED', '请求过多');
    expect(rateLimited.details.retryable).toBe(true);
    expect(rateLimited.details.retryAfterMs).toBe(5000);
    const customRetry = assistantError(429, 'QUEUE_FULL', '队列已满', { retryAfterMs: 12000 });
    expect(customRetry.details.retryAfterMs).toBe(12000);
    expect(assistantError(503, 'DESKTOP_OFFLINE', '桌面离线').details.retryable).toBe(true);
    expect(assistantError(503, 'DESKTOP_OFFLINE', '桌面离线').details.retryAfterMs).toBeUndefined();
    expect(assistantError(403, 'FORBIDDEN', '无权限').details.retryable).toBe(false);
  });

  it('attaches CONFLICT_REVISION and currentRevision on stale goal baseRevision', () => {
    const store = { state: { policy: { appGroups: [] } }, save() {} };
    const peer = { id: 'peer-1', name: '助手', goals: true, goalIds: {} };
    const created = submitGoal(store, peer, { action: 'add_goal', id: 'req-add-1', name: '写设计' });
    syncGoalVersions(store, [
      { goalId: created.goalId, revision: 5, missingTime: false, owner: peer.id, name: '写设计' },
    ]);
    let caught;
    try {
      submitGoal(store, peer, {
        action: 'rename_goal',
        id: 'req-ren-1',
        goalId: created.goalId,
        baseRevision: 2,
        name: '写详细设计',
      });
    } catch (e) {
      caught = e;
    }
    expect(caught?.statusCode).toBe(409);
    expect(caught?.details).toMatchObject({
      code: 'CONFLICT_REVISION',
      retryable: true,
      currentRevision: 5,
    });
  });

  it('attaches CONFLICT_DIGEST with currentDigest and pinpoints invalid appGroup field in guardian-rules', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-err-'));
    try {
      const store = new VigilStore(dir);
      store.state.guardianEnabled = true;
      store.state.companionPeers = [{ id: 'peer-r', name: '规则助手', ruleScope: 'collab' }];
      const rules = guardianRules(store, () => true);
      const current = rules.request({ action: 'rules' }, 'peer-r');

      let staleErr;
      try {
        rules.request({
          action: 'propose_rules',
          baseDigest: 'stale-digest',
          patch: { dailyLimitMinutes: 45 },
          reason: '调整每日时长',
        }, 'peer-r');
      } catch (e) {
        staleErr = e;
      }
      expect(staleErr?.statusCode).toBe(409);
      expect(staleErr?.details).toMatchObject({
        code: 'CONFLICT_DIGEST',
        retryable: true,
        currentDigest: current.baseDigest,
      });

      let groupErr;
      try {
        rules.request({
          action: 'propose_rules',
          baseDigest: current.baseDigest,
          patch: {
            appGroups: [
              { id: 'g1', label: '开发', start: '09:00', end: '18:00', minutes: 60, apps: ['code'] },
              { id: 'g2', label: 'bad-time', start: '25:99', end: '18:00', minutes: 30, apps: ['steam'] },
            ],
          },
          reason: '测试错误定位',
        }, 'peer-r');
      } catch (e) {
        groupErr = e;
      }
      expect(groupErr?.statusCode).toBe(400);
      expect(groupErr?.details).toMatchObject({
        code: 'INVALID_ARGUMENT',
        field: 'patch.appGroups[1].start',
        retryable: false,
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
