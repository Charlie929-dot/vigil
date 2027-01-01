import { describe, expect, it, vi } from 'vitest';
import { runGoalCopyFlow } from './useGoalCopyAction';

describe('runGoalCopyFlow', () => {
  it('copies plain text without fetching attachments when attachment field is not selected', async () => {
    const fetchAttachments = vi.fn();
    const writeClipboard = vi.fn(async () => {});

    const res = await runGoalCopyFlow(
      {
        fields: [],
        rootIds: ['r1'],
        fetchAttachments,
        buildText: () => '目标文本',
      },
      () => true,
      writeClipboard,
    );

    expect(res).toEqual({ ok: true });
    expect(fetchAttachments).not.toHaveBeenCalled();
    expect(writeClipboard).toHaveBeenCalledWith('目标文本');
  });

  it('reports attachment read error when fetching attachments fails', async () => {
    const writeClipboard = vi.fn(async () => {});
    const fetchAttachments = vi.fn(async () => {
      throw new Error('disk offline');
    });

    const res = await runGoalCopyFlow(
      {
        fields: ['附件名称和路径'],
        rootIds: ['r1'],
        fetchAttachments,
        buildText: () => 'never',
      },
      () => true,
      writeClipboard,
    );

    expect(res).toEqual({ ok: false, error: '附件读取失败，请检查文件后重试' });
    expect(writeClipboard).not.toHaveBeenCalled();
  });

  it('reports clipboard error when clipboard write fails', async () => {
    const writeClipboard = vi.fn(async () => {
      throw new Error('denied');
    });

    const res = await runGoalCopyFlow(
      {
        fields: [],
        buildText: () => 'hello',
      },
      () => true,
      writeClipboard,
    );

    expect(res).toEqual({ ok: false, error: '无法访问剪贴板，请检查权限' });
  });

  it('aborts silently when unmounted during async attachment fetch', async () => {
    let alive = true;
    const writeClipboard = vi.fn(async () => {});
    const fetchAttachments = vi.fn(async () => {
      alive = false;
      return { ok: true as const, items: [] };
    });

    const res = await runGoalCopyFlow(
      {
        fields: ['附件名称和路径'],
        rootIds: ['r1'],
        fetchAttachments: fetchAttachments as any,
        buildText: () => 'should not copy',
      },
      () => alive,
      writeClipboard,
    );

    expect(res).toEqual({ ok: false, aborted: true });
    expect(writeClipboard).not.toHaveBeenCalled();
  });
});
