import { afterEach, expect, it, vi } from 'vitest';
import { copyGoalText } from './goalClipboard';

afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });
it('桌面逐字复制目标和子树，失败时不静默回退', async () => {
  const copyText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('window', { vigilDesktop: { copyText } });
  for (const value of ['英语', '- [ ] 英语\n    - [x] 听力']) {
    await copyGoalText(value);
    expect(copyText).toHaveBeenLastCalledWith(value);
  }
  copyText.mockRejectedValueOnce(new Error('denied'));
  await expect(copyGoalText('x')).rejects.toThrow('denied');
});
it('网页走浏览器剪贴板', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('window', {});
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  await copyGoalText('网页');
  expect(writeText).toHaveBeenCalledWith('网页');
});
