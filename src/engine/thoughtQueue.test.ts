import { describe, expect, it } from 'vitest';
import type { LauncherThought } from './thoughts';
import {
  advanceThoughtQueue,
  emptyThoughtQueue,
  hoverThoughtQueue,
  syncThoughtQueue,
  THOUGHT_LEAVE_MS,
  THOUGHT_LIFETIME_MS,
  THOUGHT_MAX_VISIBLE,
  THOUGHT_RESUME_MS,
  THOUGHT_STAGGER_MS,
} from './thoughtQueue';

function thought(id: string, text = id): LauncherThought {
  return { id, kind: 'plan', text, action: 'today' };
}

describe('thought bubble queue', () => {
  it('满载时撤回的气泡不占用替换提醒的名额', () => {
    const items = Array.from({ length: 12 }, (_, i) => thought(String(i)));
    const visible = advanceThoughtQueue(syncThoughtQueue(emptyThoughtQueue(), items, 0), 0);
    const next = syncThoughtQueue(visible, [...items.slice(1), thought('replacement')], 10);
    expect(next.bubbles[0].leavingAt).toBe(10);
    expect(next.queue.at(-1)?.id).toBe('replacement');
  });
  it('缩小窗口后溢出的提醒按顺序等待，淡出期间不挤占位置', () => {
    let state = syncThoughtQueue(emptyThoughtQueue(), ['a', 'b', 'c'].map(id => thought(id)), 0);
    state = advanceThoughtQueue(state, 0);
    state = advanceThoughtQueue(state, THOUGHT_STAGGER_MS);
    state = advanceThoughtQueue(state, 2000, true, 1);
    expect(state.queue.map(item => item.id)).toEqual(['b', 'c']);
    state = advanceThoughtQueue(state, THOUGHT_LIFETIME_MS, true, 1);
    expect(state.bubbles).toHaveLength(1);
    state = advanceThoughtQueue(state, THOUGHT_LIFETIME_MS + THOUGHT_LEAVE_MS, true, 1);
    expect(state.bubbles.map(item => item.id)).toEqual(['b']);
  });
  it('隐私切换立即更新悬停和排队中的同编号提醒，不重置计时', () => {
    const initial = syncThoughtQueue(emptyThoughtQueue(), [thought('a', '目标名'), thought('b', '应用名')], 0);
    const visible = advanceThoughtQueue(initial, 0);
    const paused = hoverThoughtQueue(visible, visible.bubbles[0].uid, true, 10);
    const safe = syncThoughtQueue(paused, [thought('a', '目标变动'), thought('b', '应用变动')], 20);
    expect(safe.bubbles).toEqual([{ ...paused.bubbles[0], text: '目标变动' }]);
    expect(safe.queue).toEqual([thought('b', '应用变动')]);
  });
  it('按顺序逐条升起，同一候选不会重复入队', () => {
    let state = emptyThoughtQueue();
    state = syncThoughtQueue(state, [thought('a'), thought('b'), thought('a')], 0);
    expect(state.queue.map((item) => item.id)).toEqual(['a', 'b']);
    expect(state.seen).toEqual(['a', 'b']);

    state = advanceThoughtQueue(state, 0);
    expect(state.bubbles.map((item) => item.id)).toEqual(['a']);
    expect(state.queue.map((item) => item.id)).toEqual(['b']);

    // Still within the stagger window.
    state = advanceThoughtQueue(state, THOUGHT_STAGGER_MS - 1);
    expect(state.bubbles.map((item) => item.id)).toEqual(['a']);

    state = advanceThoughtQueue(state, THOUGHT_STAGGER_MS);
    expect(state.bubbles.map((item) => item.id)).toEqual(['a', 'b']);
    expect(state.bubbles[1].uid).toBeGreaterThan(state.bubbles[0].uid);

    const again = syncThoughtQueue(state, [thought('a'), thought('b')], 1000);
    expect(again).toBe(state);
  });

  it('数秒后先淡出再从队列移除，并继续升起等待中的气泡', () => {
    let state = syncThoughtQueue(emptyThoughtQueue(), [thought('a')], 0);
    state = advanceThoughtQueue(state, 0);
    expect(state.bubbles).toHaveLength(1);

    state = advanceThoughtQueue(state, THOUGHT_LIFETIME_MS);
    expect(state.bubbles[0].leavingAt).toBe(THOUGHT_LIFETIME_MS);
    expect(state.bubbles).toHaveLength(1);

    state = advanceThoughtQueue(state, THOUGHT_LIFETIME_MS + THOUGHT_LEAVE_MS - 1);
    expect(state.bubbles).toHaveLength(1);

    state = advanceThoughtQueue(state, THOUGHT_LIFETIME_MS + THOUGHT_LEAVE_MS);
    expect(state.bubbles).toHaveLength(0);
  });

  it('悬停暂停过期，移开后给予短暂的阅读宽限', () => {
    let state = syncThoughtQueue(emptyThoughtQueue(), [thought('a')], 0);
    state = advanceThoughtQueue(state, 0);
    const uid = state.bubbles[0].uid;
    state = hoverThoughtQueue(state, uid, true, 1000);
    expect(state.bubbles[0].paused).toBe(true);
    state = advanceThoughtQueue(state, THOUGHT_LIFETIME_MS * 2);
    expect(state.bubbles).toHaveLength(1);
    expect(state.bubbles[0].leavingAt).toBe(undefined);

    state = hoverThoughtQueue(state, uid, false, THOUGHT_LIFETIME_MS * 2);
    expect(state.bubbles[0].paused).toBe(false);
    expect(state.bubbles[0].expiresAt).toBe(THOUGHT_LIFETIME_MS * 2 + THOUGHT_RESUME_MS);
    state = advanceThoughtQueue(state, THOUGHT_LIFETIME_MS * 2 + THOUGHT_RESUME_MS - 1);
    expect(state.bubbles[0].leavingAt).toBe(undefined);
    state = advanceThoughtQueue(state, THOUGHT_LIFETIME_MS * 2 + THOUGHT_RESUME_MS);
    expect(state.bubbles[0].leavingAt).toBe(THOUGHT_LIFETIME_MS * 2 + THOUGHT_RESUME_MS);
  });

  it('主窗口可见时清空会话，提醒消失后再次出现可重新提示', () => {
    let state = syncThoughtQueue(emptyThoughtQueue(), [thought('a')], 0);
    state = advanceThoughtQueue(state, 0);
    expect(state.bubbles).toHaveLength(1);

    state = syncThoughtQueue(state, undefined, 100);
    expect(state).toEqual(emptyThoughtQueue());

    // Condition resolves while hidden: fade the bubble and drop it from seen.
    state = syncThoughtQueue(emptyThoughtQueue(), [thought('a')], 0);
    state = advanceThoughtQueue(state, 0);
    state = syncThoughtQueue(state, [], 100);
    expect(state.bubbles[0].leavingAt).toBe(100);
    expect(state.seen).toEqual([]);
    state = advanceThoughtQueue(state, 100 + THOUGHT_LEAVE_MS);
    expect(state.bubbles).toEqual([]);
    state = syncThoughtQueue(state, [thought('a')], 500);
    expect(state.queue.map((item) => item.id)).toEqual(['a']);
  });

  it('容量上限：最多同时 4 条，等待队列不超过 12 条', () => {
    const many = Array.from({ length: 20 }, (_, index) => thought(`t${index}`));
    let state = syncThoughtQueue(emptyThoughtQueue(), many, 0);
    expect(state.queue.length).toBe(12);
    expect(state.seen.length).toBe(12);
    let now = 0;
    for (let i = 0; i < 12; i++) {
      state = advanceThoughtQueue(state, now);
      now += THOUGHT_STAGGER_MS;
    }
    expect(state.bubbles.length).toBe(THOUGHT_MAX_VISIBLE);
    expect(state.queue.length).toBe(8);
    expect(state.seen.length).toBe(12);
  });

  it('面板展开时暂停生成与过期', () => {
    let state = syncThoughtQueue(emptyThoughtQueue(), [thought('a'), thought('b')], 0);
    expect(advanceThoughtQueue(state, 0, false)).toBe(state);
    state = advanceThoughtQueue(state, 0, true);
    expect(advanceThoughtQueue(state, THOUGHT_STAGGER_MS, false)).toBe(state);
    expect(state.bubbles).toHaveLength(1);
  });
});
