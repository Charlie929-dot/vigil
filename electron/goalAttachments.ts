import { execFile } from 'node:child_process'
import { randomUUID, createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { ATTACHMENT_INDEX_LIMIT, type Attachment, type AttachmentRequest, type AttachmentResult, type AttachmentScope } from '../src/goalAttachments'

const LIMIT = 16 * 1024 * 1024
import { ATTACHMENT_CHUNK_BYTES as CHUNK, GOAL_VERSIONS_MAX_BYTES } from '../server/limits.js'
const INDEX_LIMIT = 8 * 1024 * 1024
const gitId = /^[0-9a-f]{40}$/
type Entry = Attachment & { goalId: string; nodeId?: string; progressId?: string; source?: string; work?: string; workBase?: string }
type Upload = {
  goalId: string; actor: string; accessRevision: string; attachmentId?: string
  baseRevision?: string; name: string; chunks: Buffer[]; length: number; timer: NodeJS.Timeout
}
type Options = {
  authorize?: (request: AttachmentRequest) => Promise<boolean>
  open?: (target: string, link: boolean) => Promise<void>
  reveal?: (target: string) => void
  git?: string
}

function check(ok: unknown, message = '资料请求无效'): asserts ok {
  if (!ok) throw Error(message)
}
function safeName(name: string) {
  check(typeof name === 'string' && name.length > 0 && name.length <= 255 &&
    !/[<>:"/\\|?*\x00-\x1f]|[. ]$/.test(name) && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name), '文件名无效')
  return name
}
function safeUrl(raw: string) {
  check(typeof raw === 'string' && raw.length <= 4096)
  const u = new URL(raw)
  check(['http:', 'https:'].includes(u.protocol) && !u.username && !u.password, '仅支持 HTTP 或 HTTPS 网址')
  return u.href
}
function decode(data: string | undefined, max: number) {
  check(typeof data === 'string', '缺少文件内容')
  check(data.length <= Math.ceil(max / 3) * 4, '单个文件不能超过 16 MiB')
  const buf = Buffer.from(data, 'base64')
  check(buf.length <= max && data === buf.toString('base64'), '文件编码无效，请重试')
  return buf
}
function inside(root: string, file: string) {
  const rel = path.relative(root, file)
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel))
}
async function inspect(file: string) {
  check(path.isAbsolute(file) && !file.startsWith('\\\\') && path.resolve(file) === file)
  const { root } = path.parse(file)
  let current = root
  let stat: import('node:fs').Stats | undefined
  for (const part of file.slice(root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part)
    stat = await fs.lstat(current)
    check(!stat.isSymbolicLink(), '无法使用链接或特殊文件')
  }
  stat ??= await fs.lstat(file)
  check(stat.isDirectory() || (stat.isFile() && stat.nlink === 1), '无法使用链接或特殊文件')
  return stat
}
async function readFile(file: string, max = LIMIT) {
  const before = await inspect(file)
  check(before.isFile() && before.size <= max, '文件过大或不可读')
  const handle = await fs.open(file, 'r')
  try {
    const after = await handle.stat()
    // Electron's Windows fs.lstat wrapper reports dev=0 while FileHandle.stat() reports the NTFS volume serial.
    const sameDev = before.dev === after.dev ||
      (process.platform === 'win32' && before.dev === 0 && after.dev !== 0 &&
        before.mtimeMs === after.mtimeMs && before.birthtimeMs === after.birthtimeMs)
    check(sameDev && before.ino === after.ino && before.size === after.size && after.nlink === 1, '文件已变化，请重试')
    const buf = Buffer.alloc(before.size)
    check((await handle.read(buf)).bytesRead === before.size && (await handle.stat()).size === before.size, '文件已变化，请重试')
    return buf
  } finally { await handle.close() }
}
function fingerprint(stat: import('node:fs').Stats) {
  return 'source-' + createHash('sha256').update([stat.dev, stat.ino, stat.size, stat.ctimeMs, stat.mtimeMs].join(':')).digest('hex')
}
function publicItem(e: Entry): Attachment {
  const { id, name, kind, revision, nodeId, progressId, parentId, removed, url } = e
  return {
    id, name, kind, revision,
    ...(nodeId ? { nodeId } : {}),
    ...(progressId ? { progressId } : {}),
    parentId, removed, url,
    original: !!e.source,
    working: !!e.work && e.workBase === revision,
  }
}

function validScopeId(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined
  check(typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\x00-\x1f]/.test(value), label)
  return value
}

function normalizeScope(goalId: string, scope?: AttachmentScope): { nodeId: string; progressId?: string } {
  const nodeId = validScopeId(scope?.nodeId, '节点标识无效') ?? goalId
  const progressId = validScopeId(scope?.progressId, '推进记录标识无效')
  return { nodeId, ...(progressId ? { progressId } : {}) }
}

function matchesScope(e: Entry, goalId: string, scope: { nodeId: string; progressId?: string }, isAssistant = false): boolean {
  if (e.goalId !== goalId) return false
  if (isAssistant) {
    return !e.progressId && (!e.nodeId || e.nodeId === goalId)
  }
  const entryNodeId = e.nodeId ?? e.goalId
  return entryNodeId === scope.nodeId && (e.progressId ?? undefined) === scope.progressId
}

// A single Electron instance owns the index. Git objects and refs are durable
// before the index rename, so an interrupted save leaves the old head readable.
export class GoalAttachments {
  private queue = Promise.resolve()
  private pending = 0
  private receipts = new Map<string, { actor: string; until: number; result: AttachmentResult }>()
  private uploads = new Map<string, Upload>()
  private resolvedGit?: string
  private readonly repo: string
  private readonly index: string
  constructor(private root: string, private options: Options = {}) {
    this.repo = path.join(root, 'history.git')
    this.index = path.join(root, 'attachments.json')
  }
  private serial<T>(fn: (rows: Entry[]) => Promise<T>) {
    check(this.pending < 32, '资料库繁忙，请稍后重试')
    this.pending++
    const next = this.queue.then(async () => {
      await fs.mkdir(this.root, { recursive: true, mode: 0o700 })
      await inspect(this.root)
      let rows: Entry[] = []
      try { rows = JSON.parse((await readFile(this.index, INDEX_LIMIT)).toString()) }
      catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err }
      check(Array.isArray(rows))
      return fn(rows)
    }).finally(() => { this.pending-- })
    this.queue = next.then(() => {}, () => {})
    return next
  }
  private async publish(rows: Entry[], guard: () => Promise<void>) {
    const data = JSON.stringify(rows)
    check(rows.length <= ATTACHMENT_INDEX_LIMIT && Buffer.byteLength(data) <= INDEX_LIMIT, '资料索引已满')
    const tmp = this.index + '.' + randomUUID()
    try {
      await fs.writeFile(tmp, data, { flag: 'wx', mode: 0o600, flush: true })
      await guard()
      await fs.rename(tmp, this.index)
    } finally { await fs.unlink(tmp).catch(() => {}) }
  }
  private async resolveGit(): Promise<string> {
    if (this.options.git) return this.options.git
    if (this.resolvedGit) return this.resolvedGit
    if (process.platform === 'win32') {
      const candidates = [
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'cmd', 'git.exe'),
        process.env['ProgramFiles(x86)'] ? path.join(process.env['ProgramFiles(x86)'], 'Git', 'cmd', 'git.exe') : '',
      ].filter(Boolean)
      for (const candidate of candidates) {
        try {
          await fs.access(candidate)
          this.resolvedGit = candidate
          return candidate
        } catch {}
      }
    }
    this.resolvedGit = 'git'
    return 'git'
  }
  private async git(args: string[], input?: Buffer | string) {
    await fs.mkdir(this.repo, { recursive: true })
    await inspect(this.repo)
    const executable = await this.resolveGit()
    const env = {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1',
      GIT_CEILING_DIRECTORIES: this.root,
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      GIT_AUTHOR_NAME: 'VIGIL', GIT_AUTHOR_EMAIL: 'local@vigil.invalid',
      GIT_COMMITTER_NAME: 'VIGIL', GIT_COMMITTER_EMAIL: 'local@vigil.invalid',
      GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1',
    }
    return new Promise<Buffer>((resolve, reject) => {
      const child = execFile(executable, ['-c', 'core.hooksPath=/dev/null', '-c', 'gc.auto=0',
        '-c', 'commit.gpgSign=false', ...args], {
        cwd: this.repo, env, windowsHide: true, timeout: 15000, maxBuffer: LIMIT + 4096, encoding: 'buffer',
      }, (err, stdout) => {
        if (err) reject(Error(err.code === 'ENOENT' ? '未找到 Git，请先安装 Git' : 'Git 操作失败，请检查磁盘空间和版本'))
        else resolve(stdout)
      })
      child.stdin?.on('error', () => {})
      child.stdin?.end(input)
    })
  }
  private async commit(parent: string, bytes: Buffer, actor: string, message: string) {
    check(bytes.length <= LIMIT && actor.length <= 128 && !/[\r\n\0]/.test(actor))
    const oid = async (args: string[], data: string | Buffer) => {
      const id = (await this.git(args, data)).toString().trim()
      check(gitId.test(id))
      return id
    }
    if (!parent) await this.git(['init', '--bare', '--template=', '--object-format=sha1', '.'])
    else check(gitId.test(parent))
    const blob = await oid(['hash-object', '-w', '--stdin'], bytes)
    const tree = await oid(['mktree'], '100644 blob ' + blob + '\tdata\n')
    const id = await oid(['commit-tree', tree, ...(parent ? ['-p', parent] : [])], JSON.stringify({ actor, message, time: Date.now(), nonce: randomUUID() }))
    await this.git(['update-ref', 'refs/vigil/' + id, id])
    return id
  }
  private async version(e: Entry, revision: string) {
    check(gitId.test(e.revision) && gitId.test(revision))
    if (revision !== e.revision) await this.git(['merge-base', '--is-ancestor', revision, e.revision])
    return this.git(['cat-file', 'blob', revision + ':data'])
  }
  private async current(e: Entry) {
    if (gitId.test(e.revision)) return this.version(e, e.revision)
    check(e.source)
    const bytes = await readFile(e.source)
    check(fingerprint(await inspect(e.source)) === e.revision, '原件已变化，请刷新后重试')
    return bytes
  }
  private async save(e: Entry, base: string | undefined, bytes: Buffer, actor: string, message: string) {
    check(e.kind === 'file' || e.kind === 'screenshot')
    check(e.revision === base, '资料版本冲突，请刷新后重试')
    let parent = e.revision
    if (parent && !gitId.test(parent)) parent = await this.commit('', await this.current(e), 'VIGIL', '原件基线')
    e.revision = await this.commit(parent, bytes, actor, message)
    e.change = {at:Date.now(), label:message, ...(actor !== '本机' && {actorId:actor})}
    return e.revision
  }
  private find(rows: Entry[], goalId: string, id?: string, removed = false, scope?: { nodeId: string; progressId?: string }, isAssistant = false): Entry {
    const resolvedScope = scope ?? { nodeId: goalId }
    const e = rows.find(row => row.id === id && matchesScope(row, goalId, resolvedScope, isAssistant))
    check(e && (removed || !e.removed), '资料不存在或已移除')
    if (e.parentId) {
      const parent = this.find(rows, goalId, e.parentId, false, resolvedScope, isAssistant)
      check(parent.source && parent.kind === 'folder' && e.source && path.dirname(e.source) === parent.source)
    }
    return e
  }
  saveCopy(goalId: string, attachmentId: string, baseRevision: string, bytes: Uint8Array, actor: string): Promise<string> {
    return this.serial(async rows => {
      const e = this.find(rows, goalId, attachmentId)
      const revision = await this.save(e, baseRevision, Buffer.from(bytes), actor, '保存副本')
      await this.publish(rows, async () => {})
      return revision
    })
  }
  async restoreVersion(goalId: string, attachmentId: string, revision: string, actor: string): Promise<string> {
    return this.serial(async rows => {
      const e = this.find(rows, goalId, attachmentId, true)
      e.removed = false
      e.change = {at:Date.now(), label:'恢复附件'}
      await this.save(e, e.revision, await this.version(e, revision), actor, '恢复版本')
      await this.publish(rows, async () => {})
      return e.revision
    })
  }
  private async reference(goalId: string, file: string, parentId?: string, scope?: { nodeId: string; progressId?: string }): Promise<Entry> {
    const stat = await inspect(file)
    check(!inside(this.root, file) && !inside(file, this.root), '不能关联资料库目录或其上级目录')
    if (stat.isFile()) check(stat.size <= LIMIT, '单个文件不能超过 16 MiB')
    return {
      goalId,
      ...(scope && scope.nodeId !== goalId ? { nodeId: scope.nodeId } : {}),
      ...(scope?.progressId ? { progressId: scope.progressId } : {}),
      id: randomUUID(),
      kind: stat.isDirectory() ? 'folder' : 'file',
      name: safeName(path.basename(file)),
      source: file,
      parentId,
      revision: fingerprint(stat),
    }
  }
  addPath(goalId: string, file: string, confirmFolder: (name: string) => Promise<boolean>, scope?: AttachmentScope) {
    return this.serial(async (rows): Promise<AttachmentResult> => {
      check(typeof goalId === 'string' && goalId.length && goalId.length <= 256)
      check(typeof file === 'string' && file.length > 0, '无法获取该文件的本机路径')
      const resolved = normalizeScope(goalId, scope)
      const e = await this.reference(goalId, file, undefined, resolved)
      if (e.kind === 'folder' && !await confirmFolder(e.name)) return {}
      e.change = {at:Date.now(), label:'新增附件'}
      rows.push(e)
      await this.publish(rows, async () => {})
      return { item: publicItem(e) }
    })
  }
  clearUploads(actor?: string) {
    for (const [key, receipt] of this.receipts) {
      if (!actor || actor === receipt.actor) this.receipts.delete(key)
    }
    for (const [key, upload] of this.uploads) {
      if (actor && actor !== upload.actor) continue
      clearTimeout(upload.timer)
      this.uploads.delete(key)
    }
  }
  private async list(rows: Entry[], r: AttachmentRequest, guard: () => Promise<void>) {
    const { goalId, attachmentId, offset = 0 } = r
    const isAssistant = r.actor !== undefined
    const scope = normalizeScope(goalId, { nodeId: r.nodeId, progressId: r.progressId })
    if (r.includePaths) check(r.actor === undefined && !attachmentId, '仅限本机复制附件路径')
    const items = rows.filter(e => matchesScope(e, goalId, scope, isAssistant) && e.parentId === attachmentId)
    let dirty = false
    if (attachmentId) {
      const folder = this.find(rows, goalId, attachmentId, false, scope, isAssistant)
      check(folder.kind === 'folder' && folder.source && (await inspect(folder.source)).isDirectory())
      const known = new Set(items.map(e => e.source))
      const dir = await fs.opendir(folder.source)
      let scanned = 0
      for await (const entry of dir) {
        check(++scanned <= 3000, '目录超过 3000 项，请关联较小的子目录')
        const source = path.join(folder.source, entry.name)
        if (known.has(source)) continue
        const e = await this.reference(goalId, source, attachmentId, scope).catch(() => null)
        if (!e) continue
        rows.push(e)
        items.push(e)
        dirty = true
      }
    }
    const visible = items.filter(e => (!r.actor && !r.includePaths) || !e.removed)
    const page: Entry[] = []
    let remaining = GOAL_VERSIONS_MAX_BYTES / 2 - 1024
    for (const entry of visible.slice(offset, offset + 100)) {
      remaining -= Buffer.byteLength(JSON.stringify(publicItem(entry))) + 1
      if (r.actor && remaining < 0) break
      page.push(entry)
    }
    for (const e of page) {
      if (!e.source || e.removed || gitId.test(e.revision)) continue
      const stat = await inspect(e.source).catch(() => null)
      if (stat && fingerprint(stat) !== e.revision) {
        e.revision = fingerprint(stat)
        dirty = true
      }
    }
    if (dirty) await this.publish(rows, guard)
    const result = page.map(entry => !r.includeChanges || r.actor || !entry.change ? publicItem(entry) : {...publicItem(entry),change:entry.change})
    if (r.includePaths) {
      for (const [i, entry] of page.entries()) {
        if (!entry.removed) result[i].localPath = await this.copyPath(entry)
      }
    }
    return { items: result, offset: offset + page.length, eof: offset + page.length >= visible.length }
  }
  private async copyPath(e: Entry) {
    if (e.url) return safeUrl(e.url)
    if (e.source && !gitId.test(e.revision)) {
      await inspect(e.source)
      return e.source
    }
    // Export the saved revision without exposing unsaved working edits.
    check(gitId.test(e.revision))
    const dir = path.join(this.root, 'copy-' + e.revision)
    await fs.mkdir(dir).catch(err => { if (err.code !== 'EEXIST') throw err })
    check((await inspect(dir)).isDirectory())
    const file = path.join(dir, safeName(e.name))
    const bytes = await this.current(e)
    try {
      await fs.writeFile(file, bytes, { flag: 'wx' })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      check((await readFile(file)).equals(bytes), '附件副本已被修改')
    }
    return file
  }
  private async upload(rows: Entry[], r: AttachmentRequest, guard: () => Promise<void>): Promise<AttachmentResult> {
    const { goalId, actor, attachmentId, accessRevision, baseRevision } = r
    check(actor && accessRevision)
    const bytes = r.action === 'write' ? decode(r.data, CHUNK) : undefined
    const id = r.transferId ?? randomUUID()
    let u = this.uploads.get(id)
    if (!r.transferId) {
      check(r.action === 'write' && this.uploads.size < 4 && !r.offset, '传输繁忙或偏移量无效')
      const e = attachmentId ? this.find(rows, goalId, attachmentId, false, { nodeId: goalId }, true) : null
      if (e) check(baseRevision === e.revision, '资料版本冲突')
      u = { goalId, actor, accessRevision, attachmentId, baseRevision, chunks: [], length: 0,
        name: e?.name ?? safeName(r.name ?? ''), timer: setTimeout(() => this.uploads.delete(id), 120000).unref() }
      this.uploads.set(id, u)
    }
    check(u && u.actor === actor && u.goalId === goalId && u.accessRevision === accessRevision &&
      (!attachmentId || attachmentId === u.attachmentId) && (!baseRevision || baseRevision === u.baseRevision), '传输已失效')
    if (bytes) {
      check((r.offset ?? 0) === u.length && u.length + bytes.length <= LIMIT && u.chunks.length < 1024, '分片顺序或大小错误')
      u.chunks.push(bytes)
      u.length += bytes.length
      u.timer.refresh()
      return { transferId: id, offset: u.length }
    }
    const e: Entry = u.attachmentId ? this.find(rows, goalId, u.attachmentId, false, { nodeId: goalId }, true) :
      { goalId, id: randomUUID(), name: u.name, kind: 'file', revision: '' }
    if (!u.attachmentId) rows.push(e)
    await this.save(e, u.baseRevision ?? '', Buffer.concat(u.chunks), actor, '助手保存')
    await this.publish(rows, async () => {
      await guard()
      check(this.uploads.get(id) === u, '传输已失效')
    })
    clearTimeout(u.timer)
    this.uploads.delete(id)
    return { item: publicItem(e), revision: e.revision }
  }
  async request(r: AttachmentRequest): Promise<AttachmentResult> {
    check(typeof r.goalId === 'string' && r.goalId.length > 0 && r.goalId.length <= 256)
    check(Number.isSafeInteger(r.offset ?? 0) && (r.offset ?? 0) >= 0)
    if (r.actor !== undefined) {
      check(r.actor && r.id && r.accessRevision && r.lease && ['list','read','write','commit'].includes(r.action))
      check(r.nodeId === undefined && r.progressId === undefined, '助手不支持指定节点或推进记录附件范围')
    } else {
      normalizeScope(r.goalId, { nodeId: r.nodeId, progressId: r.progressId })
    }
    const guard = async () => {
      if (!r.actor) return
      if (!await this.options.authorize?.(r).catch(() => false)) {
        this.clearUploads(r.actor)
        throw Error('资料授权已失效')
      }
    }
    return this.serial(async rows => {
      await guard()
      // A lost finish acknowledgement can redeliver the same authorized lease.
      const key = r.actor && (r.action === 'write' || r.action === 'commit')
        ? createHash('sha256').update(JSON.stringify(r, Object.keys(r).sort())).digest('hex') : ''
      for (const [id, receipt] of this.receipts) {
        if (receipt.until <= Date.now() || (receipt.result.transferId && !this.uploads.has(receipt.result.transferId)))
          this.receipts.delete(id)
      }
      const saved = key && this.receipts.get(key)
      if (saved) return saved.result
      const result = await this.dispatch(rows, r, guard)
      if (key && r.actor) {
        if (this.receipts.size >= 256) this.receipts.delete(this.receipts.keys().next().value!)
        this.receipts.set(key, {actor:r.actor, until:Date.now() + 120000, result})
      }
      if (r.action === 'list' || r.action === 'read' || r.action === 'write') await guard()
      return result
    })
  }
  private async dispatch(rows: Entry[], r: AttachmentRequest, guard: () => Promise<void>): Promise<AttachmentResult> {
    const { goalId, attachmentId, action, offset = 0 } = r
    const isAssistant = r.actor !== undefined
    const scope = normalizeScope(goalId, { nodeId: r.nodeId, progressId: r.progressId })
    if (action === 'list') return this.list(rows, r, guard)
    if (action === 'write' || action === 'commit') return this.upload(rows, r, guard)
    if (action === 'url' || action === 'screenshot' || action === 'upload') {
      const e: Entry = {
        goalId,
        ...(scope.nodeId !== goalId ? { nodeId: scope.nodeId } : {}),
        ...(scope.progressId ? { progressId: scope.progressId } : {}),
        id: randomUUID(),
        name: '',
        revision: '',
        kind: action === 'upload' ? 'file' : action,
      }
      if (action === 'url') { e.name = e.url = safeUrl(r.url ?? ''); e.change = {at:Date.now(),label:'新增网址'} }
      else if (action === 'upload') {
        check(r.actor === undefined, '资料请求无效')
        const bytes = decode(r.data, LIMIT)
        e.name = safeName(r.name ?? '')
        await this.save(e, '', bytes, '本机', '导入文件')
      } else {
        check(r.actor === undefined, '仅限本机添加截图')
        const bytes = decode(r.data, LIMIT)
        check(bytes.subarray(0,8).toString('hex') === '89504e470d0a1a0a', '需要 PNG 截图')
        e.name = '截图-' + Date.now() + '.png'
        await this.save(e, '', bytes, '本机', '添加截图')
      }
      rows.push(e)
      await this.publish(rows, guard)
      return { item: publicItem(e) }
    }
    const e = this.find(rows, goalId, attachmentId, ['restore','history','diff'].includes(action), scope, isAssistant)
    if (action === 'read') {
      check((r.baseRevision ?? r.revision) === e.revision, '资料版本冲突')
      const bytes = await this.current(e)
      check(offset <= bytes.length)
      const part = bytes.subarray(offset, offset + CHUNK)
      return { data: part.toString('base64'), offset: offset + part.length, eof: offset + part.length === bytes.length, revision: e.revision }
    }
    if (action === 'history') {
      if (!gitId.test(e.revision)) return { versions: [], eof: true }
      const log = await this.git(['log', '--format=%H %s', '--skip=' + offset, '-101', e.revision])
      const lines = log.toString().trim().split('\n').filter(Boolean)
      const versions = lines.slice(0, 100).map(line => {
        const { actor, message, time } = JSON.parse(line.slice(41))
        return { revision: line.slice(0,40), actor, message, time }
      })
      return { versions, eof: lines.length <= 100, offset: offset + versions.length }
    }
    if (action === 'diff') {
      check(r.revision)
      const old = await this.version(e, r.revision)
      const now = await this.current(e)
      if (old.includes(0) || now.includes(0)) return { diff: '二进制文件，无法显示文本差异' }
      if (old.length + now.length > 1024 * 1024) return { diff: '文本过大，无法显示差异' }
      const diff = await this.git(['diff', '--no-ext-diff', '--no-textconv', r.revision, e.revision, '--', 'data'])
      return { diff: diff.toString() || '内容相同' }
    }
    if (action === 'open' || action === 'edit') {
      check(this.options.open)
      if (action === 'open' && e.url) {
        await this.options.open(safeUrl(e.url), true)
        return { item: publicItem(e) }
      }
      check(/\.(txt|md|csv|json|log|png|jpg|jpeg|webp|gif|pdf|docx|xlsx|pptx|odt|rtf)$/i.test(safeName(e.name)), '此文件类型不支持直接打开')
      if (action === 'open' && e.source) {
        check(path.basename(e.source) === e.name && (await inspect(e.source)).isFile())
        await this.options.open(e.source, false)
      } else {
        if (e.work) {
          check(inside(this.root, e.work) && path.basename(e.work) === e.name)
          const stat = await inspect(e.work).catch(err => {
            if (err.code !== 'ENOENT') throw err
            return null
          })
          if (!stat) e.work = undefined
          else {
            check(stat.isFile())
            // Reveal unsaved edits privately. Never publish them to assistants on conflict.
            if (e.workBase !== e.revision) this.options.reveal?.(e.work)
          }
        }
        if (!e.work || e.workBase !== e.revision) {
          const dir = path.join(this.root, randomUUID())
          await fs.mkdir(dir)
          e.work = path.join(dir, safeName(e.name))
          e.workBase = e.revision
          await fs.writeFile(e.work, await this.current(e), { flag: 'wx' })
          await this.publish(rows, guard)
        }
        check(inside(this.root, e.work))
        await inspect(e.work)
        await this.options.open(e.work, false)
      }
      return { item: publicItem(e) }
    }
    if (action === 'save') {
      check(e.work && inside(this.root, e.work) && e.workBase === r.baseRevision, '工作副本已过期')
      await this.save(e, r.baseRevision, await readFile(e.work), '本机', '回存工作副本')
      e.workBase = e.revision
    } else if (action === 'restore') {
      check(e.removed || r.revision)
      check(r.baseRevision === undefined || r.baseRevision === e.revision, '资料版本冲突，请刷新后重试')
      e.removed = false
      e.change = {at:Date.now(), label:'恢复附件'}
      if (r.revision || gitId.test(e.revision)) {
        await this.save(e, e.revision, await this.version(e, r.revision ?? e.revision), '本机', '恢复版本')
      }
    } else if (action === 'remove') {
      e.removed = true
      e.change = {at:Date.now(), label:'移除附件'}
      this.clearUploads()
    } else throw Error('未知资料操作')
    await this.publish(rows, guard)
    return { item: publicItem(e), revision: e.revision }
  }
}
