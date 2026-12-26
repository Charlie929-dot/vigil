import { createContext, useContext, useEffect, useState, useRef } from 'react';
import { inTour } from '../engine/tourFrame';
import { Paperclip } from 'lucide-react';
import type { Attachment, AttachmentAPI, AttachmentRequest, AttachmentVersion } from '../goalAttachments';

export const AttachmentPreviewContext = createContext<AttachmentAPI | undefined>(undefined);
function useLibrary() {
  const preview = useContext(AttachmentPreviewContext);
  return preview ?? (inTour ? undefined : window.vigilDesktop);
}
export function AttachmentEntry({ goalId, child, open }: { goalId: string; child: boolean; open: () => void }) {
  const api = useLibrary();
  const [count, setCount] = useState(0);
  useEffect(() => {
    let live = true;
    api?.goalAttachments?.({ goalId, action: 'list' }).then(r => {
      if (live) setCount(r.items?.filter(i => !i.removed).length ?? 0);
    }).catch(() => {});
    return () => { live = false; };
  }, [api, goalId]);
  return <button onClick={open}><Paperclip/>{child ? '所属目标资料' : '目标资料'}{count ? ' · ' + count : ''}</button>;
}

export function GoalAttachments({ goalId, peers }: { goalId: string; peers?: string[] }) {
  const api = useLibrary();
  const simulated = useContext(AttachmentPreviewContext);
  const [page, setPage] = useState(0);
  const [hasNext, setHasNext] = useState(false);
  const [items, setItems] = useState<Attachment[]>([]);
  const [path, setPath] = useState<Attachment[]>([]);
  const [history, setHistory] = useState<{item: Attachment; versions: AttachmentVersion[]; next?: number}>();
  const [message, setMessage] = useState('');
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState('');
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const ticket = useRef(0);
  const folder = path.at(-1)?.id;
  useEffect(() => {
    setItems([]); setHasNext(false); setMessage('');
    const n = ++ticket.current;
    api?.goalAttachments?.({ goalId, action:'list', attachmentId:folder, offset:page }).then(r => {
      if (n === ticket.current) { setItems(r.items ?? []); setHasNext(r.eof === false); }
    }).catch(e => { if (n === ticket.current) setMessage(String(e)); });
    return () => { ++ticket.current; };
  }, [api, goalId, folder, page]);
  if (!api?.goalAttachments) return <p>请在桌面端打开目标资料。</p>;
  async function run(action: AttachmentRequest['action'], item?: Attachment, revision?: string, file?: File) {
    if (busy || !api?.goalAttachments) return;
    const n = ++ticket.current;
    setBusy(true);
    setMessage('');
    try {
      let data: string | undefined;
      if (action === 'screenshot' && file) {
        if (file.size > 16 * 1024 * 1024) throw Error('截图超过 16 MiB');
        data = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result).split(',')[1]);
          reader.onerror = () => reject(Error('读取截图失败'));
          reader.readAsDataURL(file);
        });
      }
      if (ticket.current !== n) return;
      const r = file && action !== 'screenshot' && api.dropGoalAttachment
        ? await api.dropGoalAttachment(goalId, file)
        : await api.goalAttachments({ goalId, action, attachmentId:item?.id, baseRevision:item?.revision, revision, url, data, offset: action === 'history' ? history?.next : undefined });
      if (ticket.current !== n) return;
      if (item && r.versions) { setHistory({item, versions:[...(history?.versions ?? []), ...r.versions], next:r.eof === false ? r.offset : undefined}); return; }
      if (r.diff !== undefined) { setMessage(r.diff); return; }
      if (action === 'url') setUrl('');
      if (action === 'open' && simulated) setMessage('模拟打开 · ' + item?.name);
      setHistory(undefined);
      const result = await api.goalAttachments({goalId, action:'list', attachmentId:folder, offset:page});
      if (ticket.current === n) { setItems(result.items ?? []); setHasNext(result.eof === false); }
    } catch (e) { if (ticket.current === n) setMessage(String(e)); }
    finally { if (ticket.current === n) setBusy(false); }
  }
  return <fieldset className="gt-form gt-library" disabled={busy}
    onDragOver={e => e.preventDefault()} onDrop={e => {
      e.preventDefault(); e.stopPropagation();
      const file = e.dataTransfer.files[0];
      if (file && !folder && !history) void run('pickFile', undefined, undefined, file);
    }} onPaste={e => {
      const file = e.clipboardData.files[0];
      if (file && !folder && !history) { e.preventDefault(); void run('screenshot', undefined, undefined, file); }
    }}>
    {simulated && <small>网页模拟 · 刷新后清空，不访问本机文件</small>}
    {history ? <>
      <button onClick={() => {setHistory(undefined);setMessage('');}}>返回资料</button>
      <b>{history.item.name}</b>
      {history.versions.map(v => <div key={v.revision}>
        <small>{new Date(v.time).toLocaleString()} · {v.actor} · {v.message}</small>
        <button onClick={() => run('diff',history.item,v.revision)}>对比</button>
        <button onClick={() => run('restore',history.item,v.revision)}>恢复此版</button>
      </div>)}
      {history.next && <button onClick={() => run('history',history.item)}>更早版本</button>}
    </> : <>
      {folder ? <button onClick={() => {setPage(0);setPath(path.slice(0,-1));setQuery('');setKind('');}}>返回上级 · {path.at(-1)?.name}</button> : <>
        <small>可拖入文件或粘贴 PNG 截图。副本历史永久保存在本机，会持续占用磁盘。</small>
        <small>可访问文件夹及子目录中现有和新增文件的伴侣：{peers?.join('、') || (peers ? '暂无' : '请在外部助手设置中核对')}</small>
        <div><button onClick={() => run('pickFile')}>添加文件</button><button onClick={() => run('pickFolder')}>关联文件夹</button></div>
        <div><input aria-label="网页链接" placeholder="粘贴网址或截图" value={url} onChange={e => setUrl(e.target.value)}/>
        <button disabled={!url.trim()} onClick={() => run('url')}>添加链接</button></div>
      </>}
      <div><input aria-label="搜索资料" placeholder="搜索资料" value={query} onChange={e => setQuery(e.target.value)}/>
      <select aria-label="资料类型" value={kind} onChange={e => setKind(e.target.value)}>
        <option value="">全部资料</option><option value="file">文件</option><option value="folder">文件夹</option>
        <option value="screenshot">截图</option><option value="url">链接</option><option value="removed">已移除</option>
      </select></div>
      {items.filter(i => !!i.removed === (kind === 'removed') && (!kind || i.removed || i.kind === kind) &&
        i.name.toLowerCase().includes(query.toLowerCase())).map(i => <div key={i.id}>
        <b>{i.name}</b>
        {i.removed ? <button onClick={() => run('restore', i)}>恢复关联</button> : <>
          <button onClick={() => { if(i.kind === 'folder'){setPage(0);setPath([...path,i]);setQuery('');setKind('');}
            else void run('open', i); }}>{i.original && i.kind === 'file' ? '打开原件' : '打开'}</button>
          {['file','screenshot'].includes(i.kind) && <button onClick={() => run('edit',i)}>编辑副本</button>}
          {i.working && <button onClick={() => run('save',i)}>回存副本</button>}
          {!folder && <button onClick={() => run('remove',i)}>移除</button>}
        </>}
        {i.revision && i.kind !== 'folder' && <button onClick={() => run('history',i)}>历史版本</button>}
      </div>)}
      {page > 0 && <button onClick={() => setPage(page - 100)}>上一页</button>}
      {hasNext && <button onClick={() => setPage(page + 100)}>下一页</button>}
    </>}
    {message && <pre role="status">{message}</pre>}
  </fieldset>;
}
