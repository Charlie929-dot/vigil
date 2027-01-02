import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { GoalAttachments } from './goalAttachments'

let dir: string, root: string, file: string, library: GoalAttachments
const goalId = 'goal'
const confirmFolder = async () => true
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vigil-library-'))
  root = path.join(dir, 'library')
  file = path.join(dir, 'memo.txt')
  await fs.writeFile(file, 'original')
  library = new GoalAttachments(root)
})
afterEach(async () => {
  vi.restoreAllMocks()
  library.clearUploads()
  await fs.rm(dir, { recursive: true, force: true })
})
it('exports local paths only on explicit local requests and preserves saved snapshots', async () => {
  await add()
  await library.request({ goalId, action: 'upload', name: 'note.txt', data: Buffer.from('saved').toString('base64') })
  const request = { goalId, action: 'list' as const, includePaths: true }
  const { items } = await library.request(request)
  expect(items![0].localPath).toBe(file)
  expect(items![0]).not.toHaveProperty('change')
  const recent = await library.request({goalId,action:'list',includeChanges:true})
  expect(recent.items![0].change).toMatchObject({label:'新增附件',at:expect.any(Number)})
  expect(recent.items![1].change?.label).toBe('导入文件')
  const snapshot = items![1].localPath!
  expect(await fs.readFile(snapshot, 'utf8')).toBe('saved')
  expect((await library.request(request)).items![1].localPath).toBe(snapshot)
  expect(JSON.stringify(await library.request({ goalId, action: 'list' }))).not.toContain('localPath')
  const remote = new GoalAttachments(root, { authorize: async () => true })
  await expect(remote.request({ ...request, actor: 'peer', id: 'id', lease: 'lease', accessRevision: '1' })).rejects.toThrow('仅限本机')
  await fs.writeFile(snapshot, 'edited')
  await expect(library.request(request)).rejects.toThrow('副本已被修改')
}, 30000)
it('paginates active paths independently of removed history', async () => {
  const item = await add()
  const rows = Array.from({length: 3101}, (_, i) => ({ ...item, goalId, source: file, id: String(i), removed: i < 3000 }))
  await fs.writeFile(path.join(root, 'attachments.json'), JSON.stringify(rows))
  const request = { goalId, action: 'list' as const, includePaths: true }
  const first = await library.request(request)
  expect(first.items).toHaveLength(100)
  expect(first.eof).toBe(false)
  const last = await library.request({ ...request, offset: first.offset })
  expect(last.items).toMatchObject([{ id: '3100', localPath: file }])
  expect(last.eof).toBe(true)
})
async function add() {
  const { item } = await library.addPath(goalId, file, confirmFolder)
  return item!
}
it('preserves originals, isolates names, serializes edits and restores by appending history', async () => {
  const first = await add()
  const second = await add()
  expect(first.id).not.toBe(second.id)
  expect(JSON.stringify(first)).not.toContain(dir)
  const ref = { goalId, attachmentId: first.id }
  const save = () => library.saveCopy(goalId, first.id, first.revision, Buffer.from([0,255]), 'writer')
  const [revision] = await Promise.all([save(), expect(save()).rejects.toThrow('冲突')])
  const { versions } = await library.request({ ...ref, action: 'history' })
  expect(versions?.map(v => v.actor)).toEqual(['writer','VIGIL'])
  expect((await library.request({ ...ref, action: 'read', revision })).data).toBe('AP8=')
  await library.request({ ...ref, action: 'remove' })
  await expect(library.request({ ...ref, action: 'read', revision })).rejects.toThrow()
  const restored = await library.restoreVersion(goalId, first.id, versions![1].revision, 'me')
  expect(restored).not.toBe(versions![1].revision)
  expect((await library.request({ ...ref, action: 'read', revision: restored })).data).toBe(Buffer.from('original').toString('base64'))
  expect(await fs.readFile(file,'utf8')).toBe('original')
  expect((await library.request({ goalId, action: 'list' })).items![1]).toEqual(second)
}, 30000)
it('rejects directory junctions and cancelled folders', async () => {
  const folder = path.join(dir, 'files')
  const link = path.join(dir, 'link')
  await fs.mkdir(folder)
  await fs.symlink(folder, link, 'junction')
  await expect(library.addPath(goalId, link, confirmFolder)).rejects.toThrow('链接或特殊文件')
  await expect(library.addPath(goalId, path.join(link, 'memo.txt'), confirmFolder)).rejects.toThrow('链接或特殊文件')
  expect(await library.addPath(goalId, folder, async () => false)).toEqual({})
  expect((await library.request({ goalId, action: 'list' })).items).toEqual([])
})
it('accepts a path whose canonical realpath expands a short-name alias', async () => {
  const canonical = await fs.realpath(dir)
  const short = path.join(path.dirname(canonical), 'RUNNER~1', path.basename(canonical))
  vi.spyOn(fs, 'realpath').mockResolvedValue(short)
  const { item } = await library.addPath(goalId, file, confirmFolder)
  expect(item?.name).toBe('memo.txt')
})
it('retains previous pointer on missing Git and interrupted index publication', async () => {
  const { id, revision } = await add()
  const save = (lib: GoalAttachments) => lib.saveCopy(goalId, id, revision, Buffer.from('test'), 'me')
  await expect(save(new GoalAttachments(root, { git: path.join(dir,'missing') }))).rejects.toThrow('Git')
  vi.spyOn(fs, 'rename').mockRejectedValueOnce(Error('ENOSPC'))
  await expect(save(library)).rejects.toThrow('ENOSPC')
  const restarted = new GoalAttachments(root)
  expect((await restarted.request({ goalId, action: 'list' })).items![0].revision).toBe(revision)
  expect(await fs.readFile(file,'utf8')).toBe('original')
}, 15000)
it('expires uploads and rejects out-of-order, cross-goal and revoked transfers', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  let allowed = true
  library = new GoalAttachments(root, { authorize: async () => allowed })
  const request = { id: 'request', actor: 'peer', accessRevision: 'access', lease: 'lease',
    goalId, action: 'write' as const, name: 'memo.txt', data: 'YQ==' }
  try {
    const { transferId } = await library.request(request)
    expect(transferId).toBeTruthy()
    await expect(library.request({ ...request, transferId, offset: 2 })).rejects.toThrow('顺序')
    await expect(library.request({ ...request, transferId, goalId: 'other' })).rejects.toThrow('失效')
    vi.advanceTimersByTime(120001)
    await expect(library.request({ ...request, transferId, action: 'commit' })).rejects.toThrow('失效')
    const next = await library.request(request)
    allowed = false
    await expect(library.request({ ...request, ...next, action: 'commit' })).rejects.toThrow('授权')
    allowed = true
    await expect(library.request({ ...request, ...next, action: 'commit' })).rejects.toThrow('失效')
  } finally {
    library.clearUploads()
    vi.useRealTimers()
  }
})
it('opens a separate working copy, saves changes and shows text differences', async () => {
  let opened = ''
  library = new GoalAttachments(root, { open: async target => { opened = target } })
  const { id, revision } = await add()
  const ref = { goalId, attachmentId: id }
  await library.request({ ...ref, action: 'edit' })
  expect(opened).not.toBe(file)
  await fs.writeFile(opened, 'edited')
  await library.request({ ...ref, action: 'save', baseRevision: revision })
  const { versions } = await library.request({ ...ref, action: 'history' })
  const { diff } = await library.request({ ...ref, action: 'diff', revision: versions![1].revision })
  expect(diff).toContain('+edited')
  expect(diff).toContain('-original')
  expect(await fs.readFile(file,'utf8')).toBe('original')
}, 30000)
it('denies shortcuts and executable opens, ignores Git hooks and reveals stale private edits', async () => {
  const open = vi.fn(async (_file: string) => {})
  const reveal = vi.fn()
  library = new GoalAttachments(root, { open, reveal })
  for (const ext of ['exe', 'lnk', 'cmd', 'url']) {
    const target = file + '.' + ext
    await fs.writeFile(target, 'test')
    const { item } = await library.addPath(goalId, target, confirmFolder)
    await expect(library.request({ goalId, action: 'open', attachmentId: item!.id })).rejects.toThrow('不支持')
  }
  expect(open).not.toHaveBeenCalled()
  const { id, revision } = await add()
  const edit = () => library.request({ goalId, action: 'edit', attachmentId: id })
  await edit()
  const old = open.mock.calls[0][0]
  await fs.writeFile(old, 'private')
  const head = await library.saveCopy(goalId, id, revision, Buffer.from('change'), 'writer')
  const hooks = path.join(root, 'history.git', 'hooks')
  await fs.mkdir(hooks, { recursive: true })
  await fs.writeFile(path.join(hooks, 'reference-transaction'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  await library.saveCopy(goalId, id, head, Buffer.from('latest'), 'writer')
  await edit()
  expect(reveal).toHaveBeenCalledWith(old)
  expect(await fs.readFile(old, 'utf8')).toBe('private')
  expect(await fs.readFile(open.mock.calls[1][0], 'utf8')).toBe('latest')
}, 30000)

it('bounds long URL pages and replays only authorized write receipts', async () => {
  let allowed = true
  library = new GoalAttachments(root, {authorize:async () => allowed})
  for (let i = 0; i < 18; i++) await library.request({goalId, action:'url',
    url:'https://example.org/' + i + 'a'.repeat(4000)})
  const r = {actor:'peer', id:'a', goalId, lease:'x', accessRevision:'r'}
  const page = await library.request({...r, action:'list'})
  expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(128 * 1024)
  expect(page.eof).toBe(false)
  expect(page.offset).toBe(page.items!.length)
  const write = {...r,id:'write',action:'write' as const,name:'memo.txt',data:'YQ=='}
  const first = await library.request(write)
  expect(await library.request(write)).toEqual(first)
  const commit = {...r,id:'commit',action:'commit' as const,transferId:first.transferId}
  const receipt = await library.request(commit)
  expect(await library.request(commit)).toEqual(receipt)
  allowed = false
  await expect(library.request(commit)).rejects.toThrow('授权')
},30000)

it('imports local in-memory files via upload, rejects actor uploads and empty paths', async () => {
  await expect(library.addPath(goalId, '', confirmFolder)).rejects.toThrow('本机路径')
  const payload = Buffer.from('hello attachment').toString('base64')
  await expect(library.request({
    actor: 'peer', id: 'u1', lease: 'x', accessRevision: 'r',
    goalId, action: 'upload', name: 'note.txt', data: payload,
  })).rejects.toThrow()
  await expect(library.request({
    goalId, action: 'upload', name: '../bad.txt', data: payload,
  })).rejects.toThrow('文件名无效')
  const { item } = await library.request({
    goalId, action: 'upload', name: 'dropped.txt', data: payload,
  })
  expect(item?.name).toBe('dropped.txt')
  expect(item?.kind).toBe('file')
  expect(item?.original).toBe(false)
  const read = await library.request({
    goalId, action: 'read', attachmentId: item!.id, revision: item!.revision,
  })
  expect(Buffer.from(read.data!, 'base64').toString('utf8')).toBe('hello attachment')
}, 15000)

it('accepts valid PNG screenshots and returns clear errors for malformed or unauthorized screenshot requests', async () => {
  const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
  const pngData = pngHeader.toString('base64')
  await expect(library.request({
    actor: 'peer', id: 's1', lease: 'x', accessRevision: 'r',
    goalId, action: 'screenshot', data: pngData,
  })).rejects.toThrow()
  await expect(library.request({
    goalId, action: 'screenshot',
  })).rejects.toThrow('缺少文件内容')
  await expect(library.request({
    goalId, action: 'screenshot', data: 'data:',
  })).rejects.toThrow('文件编码无效')
  await expect(library.request({
    goalId, action: 'screenshot', data: Buffer.from('not-a-png').toString('base64'),
  })).rejects.toThrow('需要 PNG 截图')
  const { item } = await library.request({
    goalId, action: 'screenshot', name: 'image.png', data: pngData,
  })
  expect(item?.kind).toBe('screenshot')
  expect(item?.name).toMatch(/^截图-\d+\.png$/)
  const read = await library.request({
    goalId, action: 'read', attachmentId: item!.id, revision: item!.revision,
  })
  expect(read.data).toBe(pngData)
}, 15000)

it('reads existing attachments when Windows lstat reports dev=0 while handle.stat reports volume serial', async () => {
  const pngData = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]).toString('base64')
  const { item } = await library.request({ goalId, action: 'screenshot', name: 'image.png', data: pngData })
  expect(item?.kind).toBe('screenshot')
  const origLstat = fs.lstat.bind(fs)
  vi.spyOn(fs, 'lstat').mockImplementation(async (target, opts) => {
    const stat = await origLstat(target, opts as Parameters<typeof fs.lstat>[1])
    return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev: 0 })
  })
  const listed = await library.request({ goalId, action: 'list' })
  expect(listed.items?.map(i => i.id)).toEqual([item!.id])
}, 15000)


it('isolates attachments by nodeId and progressId, keeps legacy root items on root, rejects forged cross-scope access, and preserves assistant scope', async () => {
  const rootItem = (await library.request({
    goalId, action: 'upload', name: 'root-legacy.txt', data: Buffer.from('root').toString('base64'),
  })).item!
  const childItem = (await library.request({
    goalId, nodeId: 'child-1', action: 'upload', name: 'child-doc.txt', data: Buffer.from('child').toString('base64'),
  })).item!
  const progressItem = (await library.request({
    goalId, nodeId: 'child-1', progressId: 'prog-1', action: 'upload', name: 'batch-note.txt', data: Buffer.from('batch').toString('base64'),
  })).item!

  // Root list sees only root item (legacy stays on root)
  const rootList = await library.request({ goalId, action: 'list' })
  expect(rootList.items?.map(i => i.id)).toEqual([rootItem.id])

  // Child list sees only child item (not root, not progress batch)
  const childList = await library.request({ goalId, nodeId: 'child-1', action: 'list' })
  expect(childList.items?.map(i => i.id)).toEqual([childItem.id])

  // Progress batch list sees only that progress batch's attachment
  const progList = await library.request({ goalId, nodeId: 'child-1', progressId: 'prog-1', action: 'list' })
  expect(progList.items?.map(i => i.id)).toEqual([progressItem.id])

  // Forged cross-node or cross-progress read/remove rejected
  await expect(library.request({
    goalId, nodeId: 'child-2', action: 'read', attachmentId: childItem.id, revision: childItem.revision,
  })).rejects.toThrow('资料不存在或已移除')
  await expect(library.request({
    goalId, nodeId: 'child-1', action: 'remove', attachmentId: progressItem.id,
  })).rejects.toThrow('资料不存在或已移除')

  // Assistant preserves root-only visibility and cannot pass nodeId/progressId
  const remote = new GoalAttachments(root, { authorize: async () => true })
  const assistantList = await remote.request({
    actor: 'peer', id: 'a1', lease: 'l1', accessRevision: 'r1', goalId, action: 'list',
  })
  expect(assistantList.items?.map(i => i.id)).toEqual([rootItem.id])
  await expect(remote.request({
    actor: 'peer', id: 'a2', lease: 'l1', accessRevision: 'r1', goalId, nodeId: 'child-1', action: 'list',
  })).rejects.toThrow('助手不支持指定节点或推进记录附件范围')
}, 15000)
