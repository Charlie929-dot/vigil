import type { Attachment, AttachmentAPI, AttachmentVersion } from '../goalAttachments';

export function createAttachmentPreview(): AttachmentAPI {
  const goals = new Map<string, Attachment[]>();
  const history = new Map<string, AttachmentVersion[]>();
  let seq = 0;
  function add(goalId: string, kind: Attachment['kind'], name: string, parentId?: string) {
    const items = goals.get(goalId) ?? [];
    if (seq >= 1000) throw new Error('资料已满，刷新页面可清空。');
    const item: Attachment = { id: String(++seq), kind, name, parentId, revision: '', original: kind === 'file' || kind === 'folder' };
    if (kind === 'url') item.url = name;
    if (kind === 'screenshot') commit(item, '保存截图');
    items.push(item);
    goals.set(goalId, items);
    return { item };
  }
  function commit(item: Attachment, message: string) {
    const versions = history.get(item.id) ?? [];
    if (versions.length >= 100) throw new Error('历史已满，请刷新页面。');
    item.revision = String(versions.length + 1);
    versions.unshift({ revision: item.revision, time: Date.now(), actor: '我', message });
    history.set(item.id, versions);
  }
  return {
    async dropGoalAttachment(goalId, file) { return add(goalId, 'file', file.name); },
    async goalAttachments({ goalId, action, includePaths, attachmentId, url, name, revision, baseRevision }) {
      const items = goals.get(goalId) ?? [];
      if (action === 'list') return { items: items.filter(i => i.parentId === attachmentId).map(i => ({
        ...i, ...(includePaths ? { localPath: i.url ?? 'C:/模拟资料/' + i.name } : {}),
      })) };
      if (action === 'pickFile') return add(goalId, 'file', '会议记录.txt');
      if (action === 'upload') return add(goalId, 'file', name || '导入文件.txt');
      if (action === 'pickFolder') {
        const folder = add(goalId, 'folder', '项目文件夹');
        add(goalId, 'file', '计划.txt', folder.item.id);
        return folder;
      }
      if (action === 'screenshot') return add(goalId, 'screenshot', name || '截图.png');
      if (action === 'url') {
        if (!url || !/^https?:\/\//i.test(url.trim())) throw new Error('请填写完整的 HTTP 或 HTTPS 网址。');
        return add(goalId, 'url', new URL(url.trim()).href);
      }
      const item = items.find(i => i.id === attachmentId);
      if (!item) throw new Error('资料不存在或已移除。');
      switch (action) {
        case 'open': break;
        case 'edit':
          if (!item.revision) commit(item, '原件基线');
          item.working = true;
          break;
        case 'save':
          if (!item.working || baseRevision !== item.revision) throw new Error('版本冲突，请刷新。');
          commit(item, '保存副本');
          item.working = false;
          break;
        case 'remove': item.removed = true; break;
        case 'restore':
          if (revision) commit(item, '恢复版本 ' + revision);
          else item.removed = false;
          break;
        case 'history': return { versions: history.get(item.id)?.slice() ?? [] };
        case 'diff':
          if (item.kind === 'screenshot') throw new Error('二进制文件无法对比文本。');
          return { diff: '- 记录草稿 v' + revision + '\n+ 记录草稿 v' + item.revision };
        default: throw new Error('当前环境不支持此操作。');
      }
      return { item: { ...item } };
    },
  };
}
