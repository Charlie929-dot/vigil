# 目标预期复用临时放行逻辑 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让目标的预期应用/网站继续作为目标字段与专注范围，同时由服务端在助手写入预期时用临时放行同一签名通道签发内部凭据，使桌面主进程在专注轮次把预期项叠加到全局规则之上放行，并让自动暂停按同一有效策略判定。

**Architecture:** 目标预期仍存于 IndexedDB 的目标字段（仅助手可写）；服务端在助手目标写入成功回执点为每个目标的完整预期集合（多个 apps + domains）签发一份无到期时间的内部签名凭据 `goalExpectationCredentials`，随快照下发并在桌面/渲染进程验签。主进程按本轮注册的 `goalIds` 取生效凭据，并入 `evaluatePolicy` 现有临时放行同层判定与浏览器桥 `tempAllow`；自动暂停范围改为用同一 `evaluatePolicyDesktop` 判定（仅 `ALLOW` 继续计时）。`expectedAppGroupId` 整组引用全部移除。

**Tech Stack:** TypeScript / React / Vite（渲染进程）、Node ESM（server/*.mjs）、Electron 主进程、Vitest、浏览器扩展（沿用现有 `tempAllow`，不改优先级）。

**Spec:** `docs/superpowers/specs/2026-12-28-goal-expectation-allowance-design.md`

## Global Constraints

- 目标预期字段仅保留 `expectedApps?: string[]`（≤ `GOAL_EXPECTED_MAX_APPS = 16`）、`expectedDomains?: string[]`（≤ `GOAL_EXPECTED_MAX_DOMAINS = 16`，单项 ≤ `GOAL_EXPECTED_DOMAIN_MAX_LENGTH = 253`）；`expectedAppGroupId` 不再写入、解析或展示为有效配置。
- 预期仍只有有权限的助手能改；本地 `goals.ts` 继续以「仅授权助手可修改预期」拒绝本地写入；请求编号幂等指纹、`baseRevision` 冲突、所有权与回执语义保持不变。
- 新常量放在 `server/limits.js`：`GOAL_ALLOWANCE_TOKEN_MAX_LENGTH = 12288`、`GOAL_ALLOWANCE_MAX_GRANTS = 256`、`GOAL_ALLOWANCE_MAX_TARGETS = 2048`；另加 `FOCUS_MAX_GOAL_IDS = 64`。上限/长度在 schema、提示词、测试中引用常量，不手写字面量。
- 凭据令牌前缀 `goal1:`，无到期字段；载荷编码必须能无歧义承载含 `:` 的子目标 ID（如 `uuid:hex`）；由 `server/crypto.mjs` 用现有守护身份签名/验签，桌面与渲染进程用权威公钥独立验签；验签失败/超限一律丢弃。
- 放行优先级与普通临时放行相同：宵禁之后生效，不突破宵禁；可越过 `blockedApps`/`blockedDomains`/黑名单/白名单缺省/应用组时段额度/共享池；浏览器只按域名；受保护系统进程、本机地址、助手联络域名等既有例外不变。不新增策略优先级分支，只复用临时放行同层判定。
- 生效集合始终为「最新已验签快照的 `goalExpectationCredentials` ∩ 当前注册的本轮成员 `goalIds`」；安全撤销/替换随快照到达立即重算；不冻结到本轮结束。专注注册期间（计时器运行或自动暂停）生效；休息、未专注、手动暂停、重置、跳过、结束、离开专注后失效。
- 自动暂停范围：本轮有有效预期时，主进程用与拦截器相同的 `evaluatePolicyDesktop` + `runtimePolicyInput`（含生效预期放行）判定，仅 `ALLOW` 算在范围内继续计时；`GRACE`/`SHIELD`/`CURFEW` 计为偏离，连续约 15 秒后暂停。全局允许但未列入预期的项不暂停。
- 所有助手交互面同步（AGENTS.md 清单）：`server/companion.mjs`、`server/assistant-requests.mjs`、`server/assistant-catalog.mjs`、`server/companion-mcp.mjs`、`server/mcp-rpc.mjs`、`server/local-guardian.mjs`、`src/engine/exploration.ts`、`src/components/DevAssistantPreview.tsx`、文档与契约测试。
- 每个任务结束运行相关 `npx vitest run <files>` 并提交；全量验证命令：`npm test`、`npm run build:web`、`npm run check:hygiene`、`git diff --check`。

## Review Focus

1. **子目标 ID 含冒号 / 极限目标集合**：`goalId` 如 `uuid:hex` 仍能签发、验签并正确绑定到目标；16 个最长域名 + 16 个应用名仍能签发且令牌不超过 `GOAL_ALLOWANCE_TOKEN_MAX_LENGTH`，快照体积在现有帧/队列上限内。
2. **渲染进程伪造**：渲染进程上报伪造的 `processes`/`domains` 或任意 `goalIds` 时，放行和自动暂停范围不扩大；只能激活已验签凭据里的目标/项；本机 IndexedDB 里的预期字段本身不产生放行。
3. **宵禁/浏览器锁定/宽限与应急**：预期放行不突破宵禁；被 `blockedApps` 锁定的浏览器不因预期域名放行；`GRACE`/`SHIELD`/`CURFEW` 计为偏离；应急放行、`assistantDomains`、`allowedDomains` 既有优先级不变。
4. **撤销与撤权即时性**：预期替换/清空、助手撤权/解绑、`revoke all` 或 `id:` 撤销在快照到达桌面后立即移出生效集合（即使本轮仍在运行）；快照缺失/无签名权/超限时 Fail-Closed。
5. **升级旧数据与无凭据预期**：旧 `expectedAppGroupId` 不解析且新请求返回 400 迁移提示；旧 `expectedApps`/`expectedDomains` 继续显示与参与启用判断但不产生放行，详情显示未授权，且不误暂停全局允许项。

---

### Task 1: 共享常量、类型与目标预期凭据令牌

**Files:**
- Modify: `server/limits.js`
- Modify: `src/types.ts`
- Modify: `server/policy.js`
- Modify: `server/crypto.mjs`
- Modify: `src/engine/crypto.ts`
- Test: `server/goal-expectation-credential.test.mjs`（新建）

**Interfaces:**
- `GoalExpectationCredential`（`src/types.ts`）：`{ id: string; goalId: string; apps: string[]; domains: string[]; token: string; signature: string }`
- `VerifiedServerSnapshot.goalExpectationCredentials?: GoalExpectationCredential[]`
- `signGoalExpectationCredential(identity, { goalId, apps, domains }): GoalExpectationCredential`（`server/crypto.mjs`；校验并规范化 apps/domains，至少一个目标，否则抛错）
- `verifyGoalExpectationCredentialToken(publicKeyPem, token): { ok: true; credential } | { ok: false; error }`
- `decodeGoalExpectationCredential(token, verify): GoalExpectationCredential | null`（`server/policy.js`；令牌长度 ≤ `GOAL_ALLOWANCE_TOKEN_MAX_LENGTH`，id `^[a-z0-9]{4,32}$`，goalId 长度 1–80 且仅 `[A-Za-z0-9:_-]`，apps ≤16 且每项是规范化非浏览器/非受保护进程名，domains ≤16 且每项为规范化有效域名）
- `verifyGoalExpectationCredentialWeb(publicKeyPem, tokenOrCredential): Promise<GoalExpectationCredential | null>`（`src/engine/crypto.ts`，复用 `verifyServerEnvelope`）

- [ ] **Step 1: Write failing token tests**

```js
// server/goal-expectation-credential.test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ensureServerIdentity,
  signGoalExpectationCredential,
  verifyGoalExpectationCredentialToken,
} from './crypto.mjs';
import { decodeGoalExpectationCredential } from './policy.mjs';
import { GOAL_ALLOWANCE_TOKEN_MAX_LENGTH } from './limits.js';
import { verifyGoalExpectationCredentialWeb } from '../src/engine/crypto';

const identity = ensureServerIdentity(fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-gec-')));

describe('goal expectation credential token', () => {
  it('round-trips multiple apps and domains with a child goalId containing a colon', async () => {
    const credential = signGoalExpectationCredential(identity, {
      goalId: '11111111-1111-1111-1111-111111111111:abcd1234',
      apps: ['Code.exe', 'code', 'obsidian'],
      domains: ['https://www.MOOC.example/a', 'docs.example'],
    });
    expect(credential).toMatchObject({
      goalId: '11111111-1111-1111-1111-111111111111:abcd1234',
      apps: ['code', 'obsidian'],
      domains: ['docs.example', 'mooc.example'],
    });
    expect(verifyGoalExpectationCredentialToken(identity.publicKeyPem, credential.token).ok).toBe(true);
    const web = await verifyGoalExpectationCredentialWeb(identity.publicKeyPem, credential.token);
    expect(web).toMatchObject({ id: credential.id, apps: ['code', 'obsidian'], domains: ['docs.example', 'mooc.example'] });
  });

  it('rejects tampering, wrong key, malformed payloads, and oversized tokens', async () => {
    const credential = signGoalExpectationCredential(identity, { goalId: 'g1', apps: ['code'], domains: [] });
    const tampered = credential.token.replace('goal1:', 'goal1:x');
    expect(verifyGoalExpectationCredentialToken(identity.publicKeyPem, tampered).ok).toBe(false);
    expect(verifyGoalExpectationCredentialToken(identity.publicKeyPem, 'goal1:notbase64:sig').ok).toBe(false);
    expect(verifyGoalExpectationCredentialToken(identity.publicKeyPem, 'x'.repeat(GOAL_ALLOWANCE_TOKEN_MAX_LENGTH + 1)).ok).toBe(false);
    expect(await verifyGoalExpectationCredentialWeb(identity.publicKeyPem, 'goal1:abc:def')).toBeNull();
    expect(() => signGoalExpectationCredential(identity, { goalId: 'g1', apps: ['chrome'], domains: [] })).toThrow();
    expect(() => signGoalExpectationCredential(identity, { goalId: 'g1', apps: [], domains: [] })).toThrow();
  });

  it('fits 16 max-length domains and 16 apps under the token limit', () => {
    const domain = `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(61)}`;
    expect(domain.length).toBe(253);
    const credential = signGoalExpectationCredential(identity, {
      goalId: 'g-max',
      apps: Array.from({ length: 16 }, (_, i) => `app${i}`),
      domains: Array.from({ length: 16 }, (_, i) => `${'a'.repeat(59)}${String(i).padStart(2, '0')}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(60)}`),
    });
    expect(credential.token.length).toBeLessThanOrEqual(GOAL_ALLOWANCE_TOKEN_MAX_LENGTH);
    expect(verifyGoalExpectationCredentialToken(identity.publicKeyPem, credential.token).ok).toBe(true);
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run server/goal-expectation-credential.test.mjs`
Expected: FAIL（`signGoalExpectationCredential`/`decodeGoalExpectationCredential` 等未导出）。

- [ ] **Step 3: Implement constants, types, codec and signing**

- `server/limits.js`：追加 `GOAL_ALLOWANCE_TOKEN_MAX_LENGTH = 12288`、`GOAL_ALLOWANCE_MAX_GRANTS = 256`、`GOAL_ALLOWANCE_MAX_TARGETS = 2048`、`FOCUS_MAX_GOAL_IDS = 64`（`GOAL_EXPECTED_APP_GROUP_MAX_LENGTH` 留到 Task 6 删除）。
- `src/types.ts`：添加 `GoalExpectationCredential` 接口；`VerifiedServerSnapshot` 添加 `goalExpectationCredentials?: GoalExpectationCredential[]`。
- `server/policy.js`：实现 `decodeGoalExpectationCredential(token, verify)`。令牌格式为 `goal1:<base64url(JSON.stringify([id, goalId, apps, domains]))>:<signature>`；用浏览器与 Node 都可用的 `atob`/`TextDecoder` 解码（注意 base64url 的 `-`/`_` 与补位），签名校验载荷为 `goal1:<b64>`；校验失败/长度超限/字段非法返回 `null`；对 apps/domains 去重排序后返回。
- `server/crypto.mjs`：从 `./goal-expectation.js` 引入 `cleanExpectedApps`/`cleanExpectedDomains`，实现 `signGoalExpectationCredential`（生成 12 位 hex id，规范化，至少一个目标，调用 `signText`，再用 `verifyGoalExpectationCredentialToken` 自检）与 `verifyGoalExpectationCredentialToken`（调用 `decode` + `verifyText`）。
- `src/engine/crypto.ts`：实现 `verifyGoalExpectationCredentialWeb`（与 `verifyTempGrantWeb` 相同模式：先用返回 true 的 verify 捕获 canonical/sig，再 `verifyServerEnvelope` 一次，返回 decoded）。
- 确保 `server/policy.js` 仍能被 `src/engine/policy.ts` 在浏览器构建中使用（不要在 policy.js 引入 Node-only API）。

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run server/goal-expectation-credential.test.mjs`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add server/limits.js src/types.ts server/policy.js server/crypto.mjs src/engine/crypto.ts server/goal-expectation-credential.test.mjs
git commit -m "feat: 增加目标预期内部签名凭据令牌"
```

---

### Task 2: 服务端凭据存储、签发/替换/撤销与助手请求挂钩

**Files:**
- Create: `server/goal-credentials.mjs`
- Modify: `server/store.mjs`
- Modify: `server/assistant-requests.mjs`
- Modify: `server/companion.mjs`
- Modify: `server/admin-routes.mjs`
- Test: `server/goal-expectation-credential.test.mjs`（追加 describe）

**Interfaces:**
- `planGoalCredentialUpdates(request, goalIds, existing): Array<{ key: string; goalId: string | null; apps: string[]; domains: string[] }>`
  - `request` 为已鉴权的目标写入请求（单条或 `batch[]`）；`goalIds` 为与 `batch ?? [request]` 行序对齐的桌面回执 `result.goalIds`，预检时传 `null`（用 `@row:<i>` 作 key）；`existing: Map<goalId, {apps, domains}>`。
  - 仅处理 `vigil_create_goal`（行自身含 `expectedApps`/`expectedDomains` 时）与 `vigil_update_goal`（`row.patch` 含 `'expectedApps'`/`'expectedDomains'` 时）；`patch.expectedApps` 省略保留已有凭据 apps、`null` 清空、数组替换；domains 同理；`vigil_update_goal` 的目标 ID 取 `row.goalId`。
  - 清洗使用 `cleanExpectedApps`/`cleanExpectedDomains`（空/`null` → 空数组）；创建行两列表都为空时忽略。
- `goalCredentialUsageError(records, updates): string | null`：按 `goalId` 合并现有记录与更新后，检查非空凭据条数 ≤ `GOAL_ALLOWANCE_MAX_GRANTS`、总 targets 数 ≤ `GOAL_ALLOWANCE_MAX_TARGETS`（`@row:` key 视为新增），超限返回中文错误消息。
- `VigilStore` 方法（`server/store.mjs`）：
  - `planGoalExpectationCredentialUpdates(request, goalIds = null)`
  - `precheckGoalExpectationCredentialRequest(request)`：无签名权（`!this.getActiveAuthority()?.canServerSign`）抛 `statusCode 503`；超限抛 `statusCode 429`；仅当请求会产生更新时检查。
  - `applyGoalExpectationCredentialUpdates(request, result)`：仅当 `result?.goalIds` 为数组时执行；无签名权或超限时不签发（Fail-Closed）；否则按 `planGoalCredentialUpdates(request, result.goalIds, existing)` 逐项：旧记录先 `_recordRevokedId(old.id)`，清掉该 `goalId` 记录；新 apps/domains 非空时 `signGoalExpectationCredential(this.identity, { goalId, apps, domains })` 并保存 `{ ...credential, peerId: request.peerId, issuedAt }`，`appendAudit('grant', '已签发目标预期放行凭据', ...)`；清空时写撤销审计；最后 `save()`。
  - `revokeGoalExpectationCredentialsForPeer(peerId)`：移除并记录撤销该 peer 的全部凭据，写审计并保存。
  - `clearGoalExpectationCredentials()`：记录撤销全部凭据并清空，保存。
  - 快照 `getClientSnapshot()` 返回 `goalExpectationCredentials`（只含 `{ id, goalId, apps, domains, token, signature }`）。
  - `applySignedRevoke`：`scope === 'all'` 清空凭据并记录撤销；`scope.startsWith('id:')` 移除对应 ID 凭据并记录撤销。
  - `loadOrInit` 迁移默认 `goalExpectationCredentials = []`；新实例初始 state 含 `goalExpectationCredentials: []`。
- `createAssistantRequests` 的 `finish(device, input)` 在成功回执保存后调用 `store.applyGoalExpectationCredentialUpdates?.(row.request, result)`（try/catch 包裹，失败不会让回执失败，但不会签发凭据）。
- `server/companion.mjs`：`ASSISTANT_ACTIONS` 分支在 `validateAction(input)` 前调用 `store.precheckGoalExpectationCredentialRequest?.(input)`（或放 validate 后、`enqueue` 前）；`revoke` 分支与 `disable_goals` 分支调用 `store.revokeGoalExpectationCredentialsForPeer?.(id)`（legacy `companion` 也调用）；`server/admin-routes.mjs` 中清空 `tempGrants` 的 reset/revoke-all 路径同时清空目标凭据（调用 `store.clearGoalExpectationCredentials?.()`）。
- 权限/生命周期：目标凭据不因目标删除/完成单独清理；替换/清空预期、撤权、解绑、`revoke all` 时清理。

- [ ] **Step 1: Write failing store/request tests (append to `server/goal-expectation-credential.test.mjs`)**

```js
// 文件顶部与 server/local-policy.test.mjs 一样添加一次：
// vi.mock('electron', () => ({ app: { getPath: () => '/tmp' }, safeStorage: null }));
import { vi } from 'vitest';
import { VigilStore } from './store.mjs';
import { createAssistantRequests, grantScope } from './assistant-requests.mjs';

describe('goal expectation credential lifecycle', () => {
  function setup() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-gec-store-'));
    const store = new VigilStore(path.join(dir, 'server'));
    return { store, dir };
  }
  it('issues, replaces, and clears credentials from goal requests', () => {
    const { store } = setup();
    const update = (patch) => store.applyGoalExpectationCredentialUpdates(
      { action: 'vigil_update_goal', peerId: 'peer1', goalId: 'g1', baseRevision: 1, patch },
      { goalIds: ['g1'] },
    );
    update({ expectedApps: ['code'], expectedDomains: ['mooc.example'] });
    expect(store.getClientSnapshot().goalExpectationCredentials).toMatchObject([
      { goalId: 'g1', apps: ['code'], domains: ['mooc.example'] },
    ]);
    const first = store.getClientSnapshot().goalExpectationCredentials[0];
    expect(verifyGoalExpectationCredentialToken(store.identity.publicKeyPem, first.token).ok).toBe(true);
    update({ expectedDomains: null });
    expect(store.getClientSnapshot().goalExpectationCredentials).toMatchObject([{ goalId: 'g1', apps: ['code'], domains: [] }]);
    update({ expectedApps: null });
    expect(store.getClientSnapshot().goalExpectationCredentials).toEqual([]);
    expect(store.state.revokedGrantIds).toContain(first.id);
  });
  it('binds created goals and rejects over-limit/unavailable signing before enqueue', () => {
    const { store } = setup();
    store.applyGoalExpectationCredentialUpdates(
      { action: 'vigil_create_goal', peerId: 'peer1', name: '复习', expectedApps: ['obsidian'] },
      { goalIds: ['g-new'] },
    );
    expect(store.getClientSnapshot().goalExpectationCredentials[0]).toMatchObject({ goalId: 'g-new', apps: ['obsidian'] });
    store.state.goalExpectationCredentials = Array.from({ length: 256 }, (_, i) => ({
      id: `cred${String(i).padStart(4, '0')}`, goalId: `g${i}`, apps: ['code'], domains: [], token: 'x', signature: 'y', peerId: 'p',
    }));
    expect(() => store.precheckGoalExpectationCredentialRequest(
      { action: 'vigil_create_goal', name: '新', expectedApps: ['code'] },
    )).toThrow(/上限|超出|最多/);
    const spy = vi.spyOn(store, 'getActiveAuthority').mockReturnValue({ canServerSign: false });
    expect(() => store.precheckGoalExpectationCredentialRequest(
      { action: 'vigil_update_goal', goalId: 'g0', baseRevision: 1, patch: { expectedApps: ['code'] } },
    )).toThrow(/签发|签名/);
    spy.mockRestore();
  });
  it('finishes assistant requests by issuing credentials and revokes on peer removal', async () => {
    const { store } = setup();
    const peer = { id: 'peer2', hash: 'credential', goals: true };
    store.state.companionPeers = [peer];
    store.state.devices = { local: { id: 'local' } };
    grantScope(store, peer, 'all', 'local');
    const requests = createAssistantRequests(store);
    requests.listen('local');
    const cmd = { action: 'vigil_update_goal', id: 'upd1', goalId: 'g2', baseRevision: 1, patch: { expectedApps: ['code'] } };
    expect(requests.enqueue(peer, cmd).status).toBe('accepted');
    const req = requests.next('local');
    requests.verify('local', req);
    requests.finish('local', { ...req, result: { goalIds: ['g2'] } });
    expect(store.getClientSnapshot().goalExpectationCredentials).toMatchObject([{ goalId: 'g2', apps: ['code'] }]);
    store.revokeGoalExpectationCredentialsForPeer('peer2');
    expect(store.getClientSnapshot().goalExpectationCredentials).toEqual([]);
    store.issueServerRevoke('all');
    expect(store.getClientSnapshot().goalExpectationCredentials).toEqual([]);
  });
});
```

（若 `VigilStore` 构造需要先在文件顶部 `vi.mock`，按 `server/local-policy.test.mjs` 顶部现有 mock 方式放置一次，不要在单个 `setup` 内重复 mock。）

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run server/goal-expectation-credential.test.mjs`
Expected: FAIL（`planGoalCredentialUpdates`/store 方法未实现）。

- [ ] **Step 3: Implement `server/goal-credentials.mjs`, store methods, finish/precheck/revoke hooks**

按 **Interfaces** 实现；注意：
- `precheckGoalExpectationCredentialRequest` 在 create/update 之外（如 `vigil_delete_goal`、`vigil_list_goals`）直接返回；`batch` 内每行按 `@row:<i>` 新增影响总量估算。
- `applyGoalExpectationCredentialUpdates` 遇到重复 goalId 的更新按顺序应用后合并（基于同批初始 existing map 逐项更新）。
- 服务端记录只保存 `{ id, goalId, apps, domains, peerId, issuedAt, token, signature }`；快照裁剪掉 `peerId`/`issuedAt`。
- `server/assistant-requests.mjs` 的 `finish` 调用点放在 `row.receipt = ...` 与 `row.expires = ...` 之后、`wake(...)` 之前，并包裹 try/catch。
- `server/companion.mjs` 的 `revoke` 与 `disable_goals` 分支调用清理；`precheck...` 放在 `dispatch` 的 `ASSISTANT_ACTIONS` 分支、`validateAction(input)` 之后且 `requests.enqueue(peer, input)` 之前（保证有效请求才检查；无效字段仍走原校验）。注意 legacy `companion` token 无 peer id 时只做签名权/总量预检即可。
- 审阅 `server/admin-routes.mjs:831` 附近的清空路径，改用 `store.clearGoalExpectationCredentials?.()` 并保持原有 `tempGrants` 行为。

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run server/goal-expectation-credential.test.mjs server/assistant-requests.test.mjs server/persistence.test.mjs`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add server/goal-credentials.mjs server/store.mjs server/assistant-requests.mjs server/companion.mjs server/admin-routes.mjs server/goal-expectation-credential.test.mjs
git commit -m "feat: 服务端签发和撤销目标预期签名凭据"
```

---

### Task 3: 桌面/渲染快照验签、trustStore 与目标预期放行解析器

**Files:**
- Modify: `electron/trustStore.ts`
- Modify: `electron/sync.ts`
- Modify: `src/engine/remoteSnapshot.ts`
- Create: `src/engine/goalExpectationAllowances.ts`
- Test: `src/engine/goalExpectationAllowances.test.ts`（新建）
- Test: `electron/goalExpectationCredentials.test.ts`（新建）

**Interfaces:**
- `verifyGoalExpectationCredentialLocally(publicKeyPem, token): GoalExpectationCredential | null`（`electron/trustStore.ts`，`decodeGoalExpectationCredential` + `verifyEcdsaText`）
- `TrustStore` 数据新增 `goalExpectationCredentials: GoalExpectationCredential[]`（默认 `[]`，迁移读取数组），方法 `setVerifiedGoalExpectationCredentials(creds: GoalExpectationCredential[])`、`clearGoalExpectationCredentials()`；`applyLocalRevoke` 在 `all`/`temp` 之外为 `all` 与 `id:` 同步清理（`all` 清空，`id:` 按 id 过滤）。
- `SyncEngine` 快照应用：对 `rawSnap.goalExpectationCredentials` 逐条用权威公钥验签、按 id 去重、非法/超限丢弃；`!expectedPem` 时写入 `trustStore.setVerifiedGoalExpectationCredentials`；写回 `rawSnap.goalExpectationCredentials = verified`。
- `verifyGoalExpectationCredentials(publicKeyPem, raw): Promise<GoalExpectationCredential[]>`（`src/engine/remoteSnapshot.ts` 导出），并在 `verifyAndHydrateRemoteSnapshot` 中用于 `snap.goalExpectationCredentials`（逐条 `verifyGoalExpectationCredentialWeb`，按 id 去重）。
- `resolveGoalExpectationAllowances(snapshot, goalIds): ResolvedGoalAllowance`（`src/engine/goalExpectationAllowances.ts`）：
  ```ts
  export interface ResolvedGoalAllowance {
    active: boolean;
    tooLarge: boolean;
    apps: string[];
    domains: string[];
    key: string;
  }
  ```
  选取 `credential.goalId ∈ new Set(goalIds)` 的凭据；apps 用 `normalizeProcessName` 且保留 `isFocusAppProcess`（过滤浏览器/受保护/非法），domains 用 `normalizeDomainList`；去重排序；超过 `FOCUS_EXPECTED_MAX_PROCESSES` 或 `FOCUS_EXPECTED_MAX_DOMAINS` 时 `{ active:false, tooLarge:true, apps:[], domains:[], key:'' }`；无目标时 `{ active:false, tooLarge:false, apps:[], domains:[], key:'' }`；否则 `active:true`，`key = JSON.stringify({ apps, domains })`。

- [ ] **Step 1: Write failing resolver tests**

```ts
// src/engine/goalExpectationAllowances.test.ts
import { describe, expect, it } from 'vitest';
import { resolveGoalExpectationAllowances } from './goalExpectationAllowances';
import { FOCUS_EXPECTED_MAX_DOMAINS } from '../../server/limits.js';

const cred = (goalId: string, apps: string[], domains: string[]) => ({
  id: 'a1b2c3', goalId, apps, domains, token: 't', signature: 's',
});

describe('resolveGoalExpectationAllowances', () => {
  it('unions only active round goals, filters browser/protected apps and normalizes domains', () => {
    const snap = { goalExpectationCredentials: [
      cred('g1', ['code', 'chrome', 'explorer'], ['MOOC.example']),
      cred('g2', ['obsidian'], ['docs.example']),
      cred('g3', ['steam'], ['other.example']),
    ] };
    const r = resolveGoalExpectationAllowances(snap, ['g1', 'g2']);
    expect(r).toMatchObject({ active: true, tooLarge: false, apps: ['code', 'obsidian'], domains: ['docs.example', 'mooc.example'] });
    expect(r.key).toBe(JSON.stringify({ apps: ['code', 'obsidian'], domains: ['docs.example', 'mooc.example'] }));
    expect(resolveGoalExpectationAllowances(snap, ['unknown-goal'])).toMatchObject({ active: false, apps: [], domains: [] });
  });
  it('fails closed when missing credentials, empty rounds, or union exceeds caps', () => {
    expect(resolveGoalExpectationAllowances({ goalExpectationCredentials: [] }, ['g1'])).toEqual({ active: false, tooLarge: false, apps: [], domains: [], key: '' });
    expect(resolveGoalExpectationAllowances(null, ['g1'])).toMatchObject({ active: false });
    const many = Array.from({ length: FOCUS_EXPECTED_MAX_DOMAINS + 1 }, (_, i) => `s${i}.example`);
    expect(resolveGoalExpectationAllowances({ goalExpectationCredentials: [cred('g1', [], many)] }, ['g1']))
      .toMatchObject({ active: false, tooLarge: true, key: '' });
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/engine/goalExpectationAllowances.test.ts`
Expected: FAIL（模块/函数不存在）。

- [ ] **Step 3: Implement trustStore/sync/remoteSnapshot verification and resolver**

- `electron/trustStore.ts`：导入 `GoalExpectationCredential` 类型与 `decodeGoalExpectationCredential`；实现本地验签与存储方法，参考现有 `tempGrants` 读写（默认/迁移/`applyLocalRevoke`）。
- `electron/sync.ts`：在 temp grants 验签附近加入 `goalExpectationCredentials` 验签循环（不保留跨心跳缓存逻辑，按要求逐条验签；不依赖 `expectedPem` 时写入 trustStore，与 `setVerifiedTempGrants` 对称），必要时对 `rawSnap.goalExpectationCredentials` 数组做长度/目标总量防御。
- `src/engine/remoteSnapshot.ts`：导入 `verifyGoalExpectationCredentialWeb`；导出 `verifyGoalExpectationCredentials`；在 hydration 中校验并去重赋值。
- `src/engine/goalExpectationAllowances.ts`：按签名实现，依赖 `src/engine/policy` 的 `isFocusAppProcess`（在 `focusExpectation.ts` 中已导出，可导入；避免循环：focusExpectation 不导入本文件）。

- [ ] **Step 4: Run tests**

Run: `npx vitest run src/engine/goalExpectationAllowances.test.ts electron/desktop.test.ts`
Expected: PASS（若 `desktop.test.ts` 的 SyncEngine 快照 fixture 缺少新字段导致断言失败，补充 `goalExpectationCredentials: []` 默认并保持旧断言）。

补充 `electron/goalExpectationCredentials.test.ts`：用 `ensureServerIdentity` 签名凭据，测试 `verifyGoalExpectationCredentialLocally` 往返/篡改拒绝；`TrustStore`（`makeMockSafeStorage` 模式见 `electron/desktop.test.ts`）保存与 `applyLocalRevoke('all')`/`applyLocalRevoke('id:<id>')` 清理。

- [ ] **Step 5: Commit**

```bash
git add electron/trustStore.ts electron/sync.ts src/engine/remoteSnapshot.ts src/engine/goalExpectationAllowances.ts src/engine/goalExpectationAllowances.test.ts electron/goalExpectationCredentials.test.ts
git commit -m "feat: 桌面验签保存目标预期凭据并解析本轮放行"
```

---

### Task 4: 策略判定层支持目标预期放行（三端优先级对齐）

**Files:**
- Modify: `src/types.ts`（`PolicyProbeInput` 增加 `goalExpectationAllowances?: { apps: string[]; domains: string[] }`）
- Modify: `server/policy.js`
- Modify: `electron/policyEval.ts`
- Test: `server/local-policy.test.mjs`（追加用例）或新建 `server/goal-expectation-policy.test.mjs`

**Interfaces:**
- `PolicyProbeInput.goalExpectationAllowances?: { apps: string[]; domains: string[] }`
- `runtimePolicyInput(snap, serverOnline, graceActive, goalAllowance?: { apps: string[]; domains: string[] } | null)`（`electron/policyEval.ts`）：当 `goalAllowance` 非空且有 apps/domains 时，返回对象含 `goalExpectationAllowances: { apps: [...goalAllowance.apps], domains: [...goalAllowance.domains] }`。

- [ ] **Step 1: Write failing policy tests**

新建 `server/goal-expectation-policy.test.mjs`（用 `createFocusStudyPolicy` / `createAgentLockPolicy` 等现有 preset 构造场景）：

```js
import { describe, expect, it } from 'vitest';
import { createAgentLockPolicy, createFocusStudyPolicy, evaluatePolicy } from './policy.mjs';

const day = { minuteOfDay: 720, dayOfWeek: 3 };
const goal = (apps, domains) => ({ goalExpectationAllowances: { apps, domains } });

describe('goal expectation allowance priority', () => {
  it('allows blocked apps/domains and whitelist-missing items but never bypasses curfew', () => {
    const cfg = createFocusStudyPolicy('PA');
    cfg.blockedApps = ['steam'];
    cfg.blockedDomains = ['bilibili.com'];
    expect(evaluatePolicy(cfg, { ...day, processName: 'steam', ...goal(['steam'], []) }).matchedRule).toBe('goal_expectation_app');
    expect(evaluatePolicy(cfg, { ...day, processName: 'chrome', url: 'www.bilibili.com', ...goal([], ['bilibili.com']) }).matchedRule)
      .toBe('goal_expectation_domain');
    const night = { minuteOfDay: 120, dayOfWeek: 3, ...goal(['steam'], ['bilibili.com']) };
    expect(evaluatePolicy(cfg, { ...night, processName: 'steam' }).verdict).toBe('CURFEW');
    expect(evaluatePolicy(cfg, { ...night, processName: 'chrome', url: 'www.bilibili.com' }).verdict).toBe('CURFEW');
  });
  it('does not unlock a browser locked by blockedApps or change other branches', () => {
    const cfg = createFocusStudyPolicy('PA');
    cfg.blockedApps = ['chrome'];
    expect(evaluatePolicy(cfg, { ...day, processName: 'chrome', url: 'mooc.example', ...goal([], ['mooc.example']) }).verdict).toBe('SHIELD');
    expect(evaluatePolicy(cfg, { ...day, processName: 'code', ...goal([], []) }).matchedRule).not.toBe('goal_expectation_app');
  });
  it('keeps GRACE for blocked items without a goal allowance and returns ALLOW when expected', () => {
    const cfg = createFocusStudyPolicy('PA');
    cfg.blockedApps = ['steam'];
    expect(evaluatePolicy(cfg, { ...day, processName: 'steam', graceActive: true }).verdict).toBe('GRACE');
    expect(evaluatePolicy(cfg, { ...day, processName: 'steam', graceActive: true, ...goal(['steam'], []) }).verdict).toBe('ALLOW');
  });
  it('overrides app group exhaustion/outside hours and shared pool exhaustion', () => {
    const cfg = createAgentLockPolicy('PA');
    cfg.appGroups[0].usedMinutes = cfg.appGroups[0].minutes;
    expect(evaluatePolicy(cfg, { ...day, processName: cfg.appGroups[0].apps[0], ...goal([cfg.appGroups[0].apps[0]], []) }).verdict).toBe('ALLOW');
    cfg.legacyUsedMinutes = 30;
    expect(evaluatePolicy(cfg, { ...day, processName: 'unknownapp', ...goal(['unknownapp'], []) }).verdict).toBe('ALLOW');
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run server/goal-expectation-policy.test.mjs`
Expected: FAIL（`goalExpectationAllowances` 被忽略，命中规则/判定不符）。

- [ ] **Step 3: Implement policy branch and runtimePolicyInput**

- `server/policy.js` `evaluatePolicy`：
  - 在现有普通 temp app grant 判断旁（宵禁判定之后、`blockedApps` 之前）增加：
    `const goalApps = Array.isArray(input.goalExpectationAllowances?.apps) ? input.goalExpectationAllowances.apps : [];`
    `if (goalApps.length && goalApps.some(a => matchesAllowedProcess(proc, a))) return decide('ALLOW', 'goal_expectation_app', '目标预期放行生效中');`
  - 在普通 temp domain grant 判断旁（`blockedApps` 与浏览器 transit 之后、应用组/denied 之前）增加：
    `const goalDomains = Array.isArray(input.goalExpectationAllowances?.domains) ? input.goalExpectationAllowances.domains : [];`
    `if (host && goalDomains.some(d => domainMatches(host, d))) return decide('ALLOW', 'goal_expectation_domain', '目标预期放行生效中');`
  - 不加入 `bypassCurfew` 预宵禁循环、不加入 `allowedDomains`/应急/助手域名分支。
- `src/types.ts` 的 `PolicyProbeInput` 增加字段。
- `electron/policyEval.ts` 的 `runtimePolicyInput` 增加可选第 4 参数并在入参中有条件加入 `goalExpectationAllowances`。

- [ ] **Step 4: Run tests**

Run: `npx vitest run server/goal-expectation-policy.test.mjs server/local-policy.test.mjs electron/desktop.test.ts`
Expected: PASS；三端优先级测试保持（`extension/policy.js` 未改，确认无新字段）。

- [ ] **Step 5: Commit**

```bash
git add server/policy.js src/types.ts electron/policyEval.ts server/goal-expectation-policy.test.mjs
git commit -m "feat: 策略判定层支持目标预期放行"
```

---

### Task 5: 主进程专注监测改用策略判定，接入 `goalIds` 与生效预期放行

**Files:**
- Modify: `server/limits.js`（Task 1 已加 `FOCUS_MAX_GOAL_IDS`，确保导出）
- Modify: `src/types.ts`（`FocusExpectationRequest` 增加 `goalIds?: string[]`）
- Modify: `src/engine/focusExpectation.ts`（`sanitizeFocusExpectation` 校验/规范化 `goalIds`；`ForegroundInput` 增加 `title?: string`）
- Modify: `src/engine/focusPresence.ts`（`FocusPresenceMachine` 支持注入 classifier）
- Modify: `electron/focusMonitor.ts`
- Modify: `electron/enforcer.ts`
- Modify: `electron/browserBridge.ts`
- Modify: `electron/main.ts`
- Test: `electron/focusMonitor.test.ts`（追加用例）
- Test: `electron/browserBridge.test.ts`（追加用例）
- Test: `electron/desktop.test.ts`（追加/更新 snap 断言）

**Interfaces:**
- `FocusExpectationRequest = { processes: string[]; domains: string[]; goalIds?: string[] }`；`sanitizeFocusExpectation` 返回 `{ processes: string[]; domains: string[]; goalIds: string[] }`（总是包含 `goalIds`，去重排序；`goalIds` 超 `FOCUS_MAX_GOAL_IDS`、非字符串、长度 >80 或含 `[^A-Za-z0-9:_-]` 抛 `预期设置格式无效`/`预期目标编号无效`）。
- `ForegroundInput` 增加 `title?: string`。
- `ExpectationClassifier`（`src/engine/focusPresence.ts` 导出）：`(input: ForegroundInput, expected: { processes: string[]; domains: string[] }) => ExpectationVerdict`
- `FocusPresenceMachine` 构造参数 `{ graceMs?: number; classify?: ExpectationClassifier }`；`sample` 中若提供 `classify` 则用其结果代替 `evaluateForeground(this.expected, input)`。
- `FocusMonitorDeps` 增加 `classify?: ExpectationClassifier`；`FocusMonitor.getGoalIds(): string[]` 返回本次注册规范化后的 `goalIds`（未注册/clear 后为 `[]`）。
- `DesktopEnforcer` 构造 opts 增加 `getGoalExpectationAllowances?: () => { apps: string[]; domains: string[] } | null`；两处 `runtimePolicyInput(...)` 调用传第 4 参数 `this.getGoalExpectationAllowances?.() ?? null`。
- `BrowserBridgeServer` 构造 opts 增加 `getGoalExpectationAllowances?: () => { apps: string[]; domains: string[] } | null`；`buildCompiledNavigationPolicy` 中非宵禁时把 `goalAllowance.domains` 并入 `tempDomains`（`curfewHit` 时不并入）；`/v1/browser/check` 的 `runtimePolicyInput` 传第 4 参数。

- [ ] **Step 1: Write failing tests**

`electron/focusMonitor.test.ts` 追加：

```ts
it('uses injected policy classifier instead of membership and exposes goalIds', () => {
  const seen: string[] = [];
  const monitor = new FocusMonitor({
    readForeground: () => ({ watcherReady: true, process: 'winword', host: null, self: false, title: '报告' }),
    isPrivacy: () => false,
    classify: (input) => {
      seen.push(input.process);
      return input.process === 'winword' ? { kind: 'match' } : { kind: 'offTarget', reason: 'app' };
    },
    onChange: () => {},
    now: () => 1000,
    graceMs: 15000,
  });
  const snap = monitor.setExpectation({ processes: ['code'], domains: [], goalIds: ['b', 'a', 'b'] });
  expect(snap.state).toBe('match');
  expect(monitor.getGoalIds()).toEqual(['a', 'b']);
  monitor.clear();
  expect(monitor.getGoalIds()).toEqual([]);
  expect(seen).toContain('winword');
  expect(() => sanitizeFocusExpectation({ processes: ['code'], domains: [], goalIds: [1] })).toThrow();
  expect(() => sanitizeFocusExpectation({ processes: ['code'], domains: [], goalIds: ['bad id'] })).toThrow();
});
```

`electron/browserBridge.test.ts` 追加：

```ts
it('merges active goal expectation domains into tempAllow outside curfew only', async () => {
  const snap = makeSnap({ policy: { ...basePolicy, blockedDomains: ['mooc.example'], curfew: { enabled: true, weekdayStart: '00:00', weekendStart: '00:00', end: '23:59' } } });
  const bridge = new BrowserBridgeServer({
    sync: { getSnapshot: () => snap, serverOnline: true, recordBlockedAttempt: vi.fn(), requestGrace: vi.fn(), isPrivacyMode: () => false },
    enforcer: { isGraceActive: () => false, recordBrowserActivity: vi.fn(), activateGrace: vi.fn() },
    bridgeToken: 'paired', onFocusMain: vi.fn(), onOpenNegotiate: vi.fn(), onOpenEmergency: vi.fn(), onStatusChange: vi.fn(),
    getGoalExpectationAllowances: () => ({ apps: [], domains: ['mooc.example'] }),
  });
  // 用临时固定时间和非宵禁时分请求 /v1/browser/policy，断言 tempAllow 含 mooc.example；
  // 切到宵禁时间再请求，断言 tempAllow 不含 mooc.example。
});
```

（使用现有 `electron/desktop.test.ts` 中 `makeMockPolicy`/签名快照构造方式创建 `snap`；或用 `vi.useFakeTimers`/`vi.spyOn(Date, 'now')` 在非宵禁与宵禁时间各请求一次，参照 `electron/desktop.test.ts` 的 `tempAllow` 用例。）

`electron/desktop.test.ts` 或 `server/local-policy.test.mjs` 增加 `runtimePolicyInput(snap, true, false, { apps: ['steam'], domains: ['mooc.example'] })` 含 `goalExpectationAllowances` 的断言。

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run electron/focusMonitor.test.ts electron/browserBridge.test.ts`
Expected: FAIL（`classify`/`getGoalIds`/`getGoalExpectationAllowances` 未实现或行为不符）。

- [ ] **Step 3: Implement classifier plumbing and main wiring**

- `src/engine/focusExpectation.ts`：在 `sanitizeFocusExpectation` 中校验 `goalIds` 并始终返回 `goalIds`（旧测试/调用若做严格对象相等需补 `goalIds: []`，或让 `FocusPresenceMachine.cleanExpectation` 忽略它；更新 `electron/focusMonitor.test.ts` 中现有的 `toEqual` 断言）。
- `src/engine/focusPresence.ts`：按 Interfaces 注入 classifier。
- `electron/focusMonitor.ts`：deps 透传 `classify`；在 `setExpectation` 中先 `sanitizeFocusExpectation` 更新 `goalIds` 再 `machine.register` 与 `sample`；`clear()` 重置；`getGoalIds()`。
- `electron/main.ts`：
  - `readFocusForeground()` 返回增加 `title: enforcer.lastForeground?.title || ''`。
  - 定义 `activeGoalAllowance()`：`const snap = sync.getSnapshot(); const r = resolveGoalExpectationAllowances(snap, focusMonitor?.getGoalIds() ?? []); return r.active ? { apps: r.apps, domains: r.domains } : null;`（导入 `resolveGoalExpectationAllowances`）。
  - `DesktopEnforcer`/`BrowserBridgeServer` 构造 opts 传入 `getGoalExpectationAllowances: activeGoalAllowance`。
  - `FocusMonitor` 构造传入 `classify`：`watcherReady` 假或空/`unknown` 进程 → `unavailable`；`self` 或 `PROTECTED_SYSTEM_PROCS` → `neutral`；`!snap || !snap.onboardingDone || sync.isOutageDegraded?.() || sync.isAssistantContactVerified?.() === false` → `unavailable`；否则 `runtimePolicyInput(snap, sync.serverOnline, enforcer.isGraceActive(), activeGoalAllowance())` + `evaluatePolicyDesktop(snap.policy, { ...ctx, processName: proc, url: host ?? undefined, windowTitle: input.title, browserConnected: browserBridge?.isBrowserConnected?.(proc) ?? false })`，`verdict === 'ALLOW'` → `{ kind:'match' }`，否则 `{ kind:'offTarget', reason: RECOGNIZED_BROWSERS.has(proc) ? (host ? 'browser' : 'browser-unknown') : 'app' }`（需导入 `normalizeProcessName`/`PROTECTED_SYSTEM_PROCS`/`RECOGNIZED_BROWSERS`）。
  - `vigil:set-focus-expectation` handler 在 `focusMonitor.setExpectation(input)` 后调用 `enforcer?.evaluateCurrent()` 再返回结果。
- `electron/enforcer.ts`、`electron/browserBridge.ts`：按 Interfaces 接入。

- [ ] **Step 4: Run tests**

Run: `npx vitest run electron/focusMonitor.test.ts electron/browserBridge.test.ts electron/desktop.test.ts server/local-policy.test.mjs`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add server/limits.js src/types.ts src/engine/focusExpectation.ts src/engine/focusPresence.ts electron/focusMonitor.ts electron/enforcer.ts electron/browserBridge.ts electron/main.ts electron/focusMonitor.test.ts electron/browserBridge.test.ts electron/desktop.test.ts
git commit -m "feat: 主进程按有效策略判定自动暂停并接入目标预期放行"
```

---

### Task 6: 移除服务端与助手契约中的预期应用组

**Files:**
- Modify: `server/goal-expectation.js`
- Modify: `server/assistant-catalog.mjs`
- Modify: `server/companion.mjs`
- Modify: `server/goal-inbox.mjs`
- Test: `server/prompt-contract.test.mjs`、`server/goal-inbox.test.mjs`、`server/assistant-catalog.test.mjs`，以及 grep 到 `expectedAppGroupId` 的 server 测试

**Interfaces:**
- `goal-expectation.js`：新增 `legacyExpectedAppGroupIdRequested(input: unknown): boolean`（递归检查 `batch`/单条/`patch`/`children` 中是否出现自有属性 `expectedAppGroupId`）；`cleanExpectedAppGroupId`、`expectationGroups` 暂保留导出供渲染层在 Task 7 后删除，避免中间任务破坏构建。
- `server/assistant-catalog.mjs`：`mutable` 删除 `expectedAppGroupId`；更新 `expectedApps`/`expectedDomains`/`vigil_create_goal`/`vigil_update_goal` 描述（说明是可多个的预期应用/网站，专注本轮时同时作为允许范围与额外放行，不再支持预期应用组）。
- `server/companion.mjs`：删除 `expectationGroups` 导入与 `checkGroup`；在 `validateAction(input)`/`enqueue` 前若 `legacyExpectedAppGroupIdRequested(input)` 为真则 `requireValid(false, 400, '预期应用组已停用，请改用 expectedApps 或 expectedDomains')`。
- `server/goal-inbox.mjs`：`fields`、`cleanExpectationFields`、`itemExpectations`、`syncGoalVersions`、`submitGoal`/`list_goals`/`goal_status` 中移除 `expectedAppGroupId` 与 `expectedAppGroups` 目录；保留 `expectedApps`/`expectedDomains` 校验与返回。

- [ ] **Step 1: Update/add failing tests**

- `server/prompt-contract.test.mjs`：删除 `GOAL_EXPECTED_APP_GROUP_MAX_LENGTH` 断言；断言 `fields.expectedAppGroupId` 为 `undefined`；契约 token 列表改为 `['todayGoals','expectedApps','expectedDomains']`；保留 `expectedApps.maxItems === 16`、`expectedDomains` 上限断言。
- `server/goal-inbox.test.mjs`：删除/改写所有 `expectedAppGroupId` 用例，新增断言：带 `expectedAppGroupId` 的 `list_goals`/`items`/`set_goal_expectation` 不再被接受或返回该字段；`legacyExpectedAppGroupIdRequested` 对 `batch`/`patch`/`children` 为真、对仅 `expectedApps`/`expectedDomains` 为假。
- `server/assistant-catalog.test.mjs`：如断言工具字段，移除 `expectedAppGroupId`。

```js
// server/goal-inbox.test.mjs 追加（或新建 server/goal-expectation-legacy.test.mjs）
import { legacyExpectedAppGroupIdRequested } from './goal-expectation.js';
it('rejects legacy expectedAppGroupId anywhere in a goal write request', () => {
  expect(legacyExpectedAppGroupIdRequested({ action: 'vigil_update_goal', patch: { expectedAppGroupId: 'study' } })).toBe(true);
  expect(legacyExpectedAppGroupIdRequested({ action: 'vigil_create_goal', batch: [{ name: 'a', children: [{ name: 'b', expectedAppGroupId: 'x' }] }] })).toBe(true);
  expect(legacyExpectedAppGroupIdRequested({ action: 'vigil_update_goal', patch: { expectedApps: ['code'] } })).toBe(false);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run server/prompt-contract.test.mjs server/goal-inbox.test.mjs`
Expected: FAIL（旧字段/函数仍存在，或无迁移拒绝）。

- [ ] **Step 3: Implement removals and migration rejection**

按 Interfaces 修改三处；`server/companion.mjs` 中原 `expectationGroups`/`checkGroup` 删除后保留 `validateAction` 与 `precheckGoalExpectationCredentialRequest` 调用。`server/goal-inbox.mjs` 中 `cleanExpectationFields` 只用 `cleanExpectedApps`/`cleanExpectedDomains`。

- [ ] **Step 4: Run tests**

Run: `npx vitest run server/prompt-contract.test.mjs server/goal-inbox.test.mjs server/assistant-catalog.test.mjs server/connection.test.mjs server/companion-adapter.test.mjs server/route-a.test.mjs server/v22-architecture.test.mjs`
Expected: PASS（同时把仍引用 `expectedAppGroupId` 的 server 测试 fixture 改为 `expectedApps`/`expectedDomains`，断言新迁移错误）。

- [ ] **Step 5: Commit**

```bash
git add server/goal-expectation.js server/assistant-catalog.mjs server/companion.mjs server/goal-inbox.mjs server/*.test.mjs
git commit -m "refactor: 移除预期应用组并拒绝旧字段请求"
```

---

### Task 7: 移除目标模型/引擎/界面中的预期应用组并调整解析

**Files:**
- Modify: `server/limits.js`（删 `GOAL_EXPECTED_APP_GROUP_MAX_LENGTH`）
- Modify: `server/goal-expectation.js`（删 `cleanExpectedAppGroupId`、`expectationGroups`）
- Modify: `src/types.ts`（`FocusTask`/`GoalSuggestion`/`GoalEvent` 删除 `expectedAppGroupId`）
- Modify: `src/engine/focusExpectation.ts`
- Modify: `src/engine/focusStatus.ts`
- Modify: `src/engine/assistantMutations.ts`
- Modify: `src/engine/goalTree.ts`
- Modify: `src/engine/goals.ts`
- Modify: `src/engine/goalProjection.ts`
- Modify: `src/engine/assistantQuery.ts`
- Modify: `src/App.tsx`
- Modify: `src/components/TodayView.tsx`、`GoalBoard.tsx`、`GoalChanges.tsx`、`GoalExpectationDetails.tsx`
- Modify: `src/engine/devSimSchema.ts`、`src/components/DevAssistantPreview.tsx`、`src/components/DevInjectPanel.tsx`
- Test: 对应 `src/engine/*.test.ts`、`src/components/GoalExpectationDetails.test.ts`、`src/components/GoalChanges*.test.*`

**Interfaces:**
- `resolveExpectation(members: Array<Pick<FocusTask, 'expectedApps' | 'expectedDomains'>>): ResolvedExpectation`（删除 `policy` 参数；`ResolvedExpectation` 只含 `active/processes/domains/tooLarge/key`，删除 `groupLabels/missingGroups`）
- `resolveRoundExpectation(members, currentTasks): ResolvedExpectation`（删除 `policy` 参数）
- `describeGoalExpectation(task: Pick<FocusTask, 'expectedApps' | 'expectedDomains'>): { summary: string }`（删除 `appGroups` 参数与 `missingGroup`）
- `FocusExpectationRequest.goalIds` 在 `App.tsx` 注册时由 `roundTasksRef.current.map(t => t.id)` 传入；注册仍仅在 `focusing && expected.active && (timer.endsAt || timer.autoPaused)`。
- `src/components/TodayView.tsx` 不再调用 `expectationGroups(config)`（改用 `config.appGroups`）。

- [ ] **Step 1: Write/adjust failing tests**

- `src/engine/focusExpectation.test.ts`：删除 group helper/用例；新增：

```ts
it('resolves explicit expected apps and domains only, filtering browsers/system and applying caps', () => {
  const r = resolveExpectation([
    { expectedApps: ['Code.exe', 'chrome', 'explorer'], expectedDomains: ['https://www.MOOC.example/a', 'docs.example'] },
    { expectedApps: ['code'], expectedDomains: ['docs.example'] },
  ]);
  expect(r).toMatchObject({ active: true, processes: ['code'], domains: ['docs.example', 'mooc.example'], tooLarge: false });
  expect(r.key).toBe(JSON.stringify({ processes: ['code'], domains: ['docs.example', 'mooc.example'] }));
  expect(resolveExpectation([])).toEqual({ active: false, processes: [], domains: [], tooLarge: false, key: '' });
  const domains = Array.from({ length: 65 }, (_, i) => `site${i}.example`);
  expect(resolveExpectation([{ expectedDomains: domains }])).toMatchObject({ active: false, tooLarge: true, key: '' });
});
```

- `src/engine/focusStatus.test.ts`：删除预期应用组缺失/存在相关文案断言；保留并更新 `expectationTitle`/`expectationWarning`/`describeGoalExpectation` 断言（标题由应用名与域名组成；只在超限时警示）。
- `src/engine/goals.test.ts`/`goalTree.test.ts`/`goalProjection.test.ts`/`assistantMutations.test.ts`/`assistantQuery.test.ts`/`devSimSchema.test.ts`：把 `expectedAppGroupId` 字段移除，保留 `expectedApps`/`expectedDomains` 的规范化/投影/历史用例；补充一条断言：包含 `expectedAppGroupId` 的本地 `tree` edit patch 不会写入 `expectedAppGroupId`（或被 `editable` 校验拒绝，按实现保持与现有未知字段处理一致）。
- `src/components/GoalExpectationDetails.test.ts`（Task 8 再加状态测试）：保持 `expectationEditors` 断言，删除对组渲染的依赖。
- `electron/focusMonitor.test.ts` 中依赖 `resolveExpectation` 的用例改为显式 `expectedApps`/`expectedDomains`（并传入新 classifier 或使用默认成员判定）；`electron/desktop.test.ts` dev 注入相关断言同步。

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/engine/focusExpectation.test.ts src/engine/focusStatus.test.ts src/engine/goals.test.ts`
Expected: FAIL（旧签名/旧字段/旧文案）。

- [ ] **Step 3: Implement model/engine/UI simplifications**

- `server/limits.js`/`server/goal-expectation.js`：删除 `GOAL_EXPECTED_APP_GROUP_MAX_LENGTH`、`cleanExpectedAppGroupId`、`expectationGroups`。
- `focusExpectation.ts`：移除 `expectationGroups`/group 解析与字段；实现新 `resolveExpectation`/`resolveRoundExpectation`；保留 `evaluateForeground`/`isFocusAppProcess`（默认成员判定仍在无 classifier 时使用）。
- `focusStatus.ts`：`expectationTitle` 从 processes 格式化应用名（`formatAppLabel`，排除域重复）与 domains 合并；`expectationWarning` 只返回 `tooLarge` 的 `'预期范围过大，本轮不校验'`；`describeGoalExpectation(task)` 不接收 `appGroups`，summary 由 `expectedApps` 显示名 + domains 组成。
- `assistantMutations.ts`/`goals.ts`/`goalTree.ts`/`goalProjection.ts`/`assistantQuery.ts`/`devSimSchema.ts`：删除 `expectedAppGroupId` 相关字段、校验、持久化、投影、查询、回滚合并（`rollbackItems` 保留当前 expectedApps/expectedDomains 即可）。
- `App.tsx`：`resolveRoundExpectation(roundTasksRef.current, tasksRef.current)`；注册 `focusApi({ processes: expected!.processes, domains: expected!.domains, goalIds: roundTasksRef.current.map(t => t.id) })`；删除 dev 注入/`focusExpect`/patch 中的 `expectedAppGroupId`；`focusStatusFromPresence` 不变。
- `TodayView.tsx`/`GoalBoard.tsx`/`GoalChanges.tsx`/`GoalExpectationDetails.tsx`/`DevAssistantPreview.tsx`/`DevInjectPanel.tsx`：删除组行、组名、组参数；组件 copy 中不再出现「预期应用组」「仅按预期网站校验」等。

- [ ] **Step 4: Run tests**

Run: `npx vitest run src/engine/focusExpectation.test.ts src/engine/focusStatus.test.ts src/engine/goals.test.ts src/engine/goalTree.test.ts src/engine/goalProjection.test.ts src/engine/assistantMutations.test.ts src/engine/assistantQuery.test.ts src/engine/devSimSchema.test.ts src/components/GoalExpectationDetails.test.ts electron/focusMonitor.test.ts`
Expected: PASS（再全量 grep `expectedAppGroupId` 确认仅剩迁移测试/旧数据兼容提示与文档说明处）。

- [ ] **Step 5: Commit**

```bash
git add src/types.ts src/engine src/components src/App.tsx electron/focusMonitor.test.ts electron/desktop.test.ts
git commit -m "refactor: 目标预期改用显式应用与网站字段"
```

---

### Task 8: 放行状态、专注状态文案与开发模拟更新

**Files:**
- Modify: `src/engine/goalExpectationAllowances.ts`（新增 `describeGoalAllowance`）
- Modify: `src/engine/focusStatus.ts`（`buildRoundFocusView` 偏离/允许文案）
- Modify: `src/components/GoalExpectationDetails.tsx`、`GoalBoard.tsx`、`TodayView.tsx`、`App.tsx`（透传 `goalExpectationCredentials`）
- Modify: `src/engine/simulatedFocus.ts`、`src/engine/devDesktopSim.ts`、`src/engine/tourClient.ts`（classifier 与模拟样本）
- Modify: `src/engine/devSimPresets.ts`、`src/components/DevDesktopStage.tsx`（演示场景）
- Test: `src/engine/goalExpectationAllowances.test.ts`、`src/engine/focusStatus.test.ts`、`src/components/GoalExpectationDetails.test.ts`、`src/engine/devDesktopSim.test.ts`

**Interfaces:**
- `describeGoalAllowance(task: Pick<FocusTask, 'id' | 'expectedApps' | 'expectedDomains'>, credentials: GoalExpectationCredential[] | null | undefined): 'empty' | 'authorized' | 'unauthorized'`：无预期字段 → `empty`；按 `credential.goalId === task.id` 找到凭据且 `apps`/`domains` 规范化排序后与目标一致 → `authorized`，否则 `unauthorized`。
- `GoalExpectationDetails` props：`{ task: FocusTask; goal?: Goal; peers?: CompanionStatus; credentials?: GoalExpectationCredential[] }`（移除 `appGroups`）；渲染：
  - 无匹配凭据（`unauthorized`）显示 `<dt>放行</dt><dd>未授权：不产生额外放行，专注计时只在全局规则允许时继续；需助手重新设置预期后才会放行</dd>`
  - `authorized` 显示 `<dd>已授权：专注本轮时会在全局规则之上额外放行（宵禁仍生效）</dd>`
  - `empty` 不渲染放行行
  - 若 `(task as { expectedAppGroupId?: unknown }).expectedAppGroupId` 为真，显示 `<small>旧版预期应用组已停用，请让助手重新设置预期应用或预期网站</small>`（不显示为有效预期）
- 透传：`App.tsx` → `TodayView` prop `goalCredentials?: GoalExpectationCredential[]`（`snapshot.goalExpectationCredentials ?? []`）→ `GoalBoard` prop `goalCredentials` → `GoalExpectationDetails` `credentials`；`GoalChanges` 若不需要也移除 `appGroups` 传参。
- `buildRoundFocusView` 新文案（保持现有状态字段与隐私脱敏）：
  - `offTargetPaused` 有 label：`已暂停计时 · 当前：${label}（不在允许范围） · 回到允许的应用或网站后自动继续`；隐私/无 label：`已暂停计时 · 当前不在允许范围 · 回到允许范围后自动继续`
  - `offTargetPending` 有 label：`当前：${label}（不在允许范围，偏离 ${seconds} 秒）`；隐私：`当前不在允许范围（偏离 ${seconds} 秒）`
  - `match`：`当前：${label} ✓` / 隐私 `当前在允许范围内 ✓`
  - device/neutral/unavailable/未激活文案保持。
- `SimulatedFocusDeps` 增加 `classify?: ExpectationClassifier` 并传给 `FocusPresenceMachine`；`devDesktopSim.createFocusMonitor` 提供 classifier：缓存最近一次 `currentSnapshot()`/`replaceSnapshot` 的 `VerifiedServerSnapshot`（`DevSimStore` 字段 `latestSnapshot`），若缓存/`onboardingDone` 缺失返回 `unavailable`；`self`/受保护进程 → `neutral`；否则用 `src/engine/policy.ts` 的 `evaluatePolicy(snapshot.policy, { minuteOfDay, dayOfWeek, nowMs, curfewPass, emergencyActive, emergencyTarget, graceActive: false, activeGrant: snapshot.activeGrant, bonusGrant: snapshot.bonusGrant, tempGrants: snapshot.tempGrants, goalExpectationAllowances: expected ? { apps: expected.processes.filter(isFocusAppProcess), domains: expected.domains } : undefined, processName, url: host ?? undefined, browserConnected: true })`；仅 `ALLOW` → `match`，否则 `offTarget`（按浏览器/应用给 reason）。`SimulatedFocusMonitor.setExpectation` 仍用 `sanitizeFocusExpectation`（包含 goalIds）并保持旧测试契约。
- 开发演示样本：`devSimPresets`/`DevDesktopStage` 的预期样例只含 `expectedApps`/`expectedDomains`；演示场景覆盖：全局允许但不在预期继续计时、预期内但被全局拦截被放行并继续计时、被拦截且不在预期约 15 秒后暂停。

- [ ] **Step 1: Write failing tests**

`src/engine/goalExpectationAllowances.test.ts` 追加：

```ts
import { describeGoalAllowance } from './goalExpectationAllowances';
it('classifies goal expectation authorization status against verified credentials', () => {
  const task = { id: 'g1', expectedApps: ['code'], expectedDomains: ['mooc.example'] };
  expect(describeGoalAllowance(task, [])).toBe('unauthorized');
  expect(describeGoalAllowance(task, [cred('g1', ['code'], ['mooc.example'])])).toBe('authorized');
  expect(describeGoalAllowance(task, [cred('g1', ['code'], ['other.example'])])).toBe('unauthorized');
  expect(describeGoalAllowance({ id: 'g1' }, [])).toBe('empty');
});
```

`src/components/GoalExpectationDetails.test.ts` 追加（用 `React.createElement` + `renderToStaticMarkup`，或拆出纯函数 `goalAllowanceCopy(state)` 便于断言）：

```ts
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
const html = (props: Record<string, unknown>) => renderToStaticMarkup(React.createElement(GoalExpectationDetails as any, props));
expect(html({ task: { ...task, id: 'g1', expectedApps: ['code'] }, credentials: [] })).toContain('未授权');
expect(html({ task: { ...task, id: 'g1', expectedApps: ['code'] }, credentials: [cred('g1', ['code'], [])] })).toContain('已授权');
expect(html({ task: { ...task, id: 'g1', expectedAppGroupId: 'study' } })).toContain('旧版预期应用组已停用');
```

`src/engine/focusStatus.test.ts` 更新 offTarget/match 文案断言为新文案。

`src/engine/devDesktopSim.test.ts` 增加场景（在模拟快照中设置 `policy.blockedDomains: ['mooc.example']`、`policy.allowed: ['code', 'winword']`、whitelist 模式；注册 `{ processes: ['code'], domains: ['mooc.example'], goalIds: ['g1'] }`；设置前台 `mooc.example` → `match`/允许；设置前台 `winword`（全局允许但不在预期）→ 仍 `match`；设置前台 `bilibili`（被拦截且不在预期）→ 连续 15 秒后 `offTargetPaused`）。

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/engine/goalExpectationAllowances.test.ts src/engine/focusStatus.test.ts src/components/GoalExpectationDetails.test.ts src/engine/devDesktopSim.test.ts`
Expected: FAIL（`describeGoalAllowance`/新文案/模拟 classifier 未实现）。

- [ ] **Step 3: Implement UI status, copy, credential plumbing, and dev simulation**

按 Interfaces 实现；注意组件/容器 props 类型更新与所有调用点，`GoalChanges appGroups` 如仍被其它用途使用则保留但移除预期组展示。`devDesktopSim` 缓存快照并在 `applySnapshotPatch`/`replaceSnapshot` 相关路径同步刷新 `latestSnapshot`；无法取得缓存时只影响 dev 模拟，不抛错。

- [ ] **Step 4: Run tests**

Run: `npx vitest run src/engine/goalExpectationAllowances.test.ts src/engine/focusStatus.test.ts src/components/GoalExpectationDetails.test.ts src/engine/devDesktopSim.test.ts src/engine/devSimSchema.test.ts src/engine/tourClient.test.ts`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add src/engine/goalExpectationAllowances.ts src/engine/focusStatus.ts src/engine/*.test.ts src/engine/simulatedFocus.ts src/engine/devDesktopSim.ts src/engine/tourClient.ts src/engine/devSimPresets.ts src/components src/App.tsx
git commit -m "feat: 展示目标预期放行状态并更新专注文案与开发模拟"
```

---

### Task 9: 功能探索、助手提示词与文档同步

**Files:**
- Modify: `src/engine/exploration.ts`
- Modify: `src/engine/exploration.test.ts`
- Modify: `server/prompt-contract.test.mjs`（如 Task 6 未覆盖提示词 token）
- Modify: `server/companion.mjs`（邀请/连接提示词与 instructions 文案中的预期说明，若有）
- Modify: `README.md`、`README_EN.md`、`docs/goal-workflow.md`、`docs/WORKBENCH.md`、`docs/GUARDIAN_CHECKLIST.md`、`docs/PRIVACY.md`、`docs/external-agent-today-goals.md`、`docs/LOCAL_GUARDIAN.md`
- Modify: `scripts/check-hygiene.mjs`（如卫生检查含固定文案/字段）

**Interfaces:**
- `exploration.ts`：
  - `focusExpect` 简介/摘要/步骤/提示词与搜索词：去掉「预期应用组」「不限时应用」「生产/浏览器仅按预期网站匹配/该组没有可用于预期判定的应用/预期应用组已不存在」等过时文案；改为「预期应用/预期网站由有权限的助手写入；专注本轮时它们是允许范围与额外放行特例（宵禁仍生效）；全局规则允许或预期放行的项继续计时，被拦截且不在预期内约 15 秒后自动暂停；离开/锁屏/休眠恢复规则不变；用户只读」；搜索词保留/补充 `预期应用`、`预期网站`、`预期放行`、`允许范围`、`自动暂停`、`锁屏`。
  - `goalSyncPrompt`（约 141 行）：去掉 `expectedAppGroupId` 与长度说明；写明 `expectedApps`（应用进程名，可多个，≤16）、`expectedDomains`（域名，可多个，≤16）、数组整体替换、清空传 null、省略不变；专注本轮时预期的应用/网站会额外放行且作为允许范围；不再支持预期应用组。
  - 其它功能摘要（约 236 行 sync 摘要等）去掉「预期应用组」。
- 文档：按设计文档「界面与文案/跨层清单」更新；隐私文档说明目标预期字段本机保存、放行凭据签名与验签在本机、不新增逐应用明细分发；助手文档说明 `vigil_create_goal`/`vigil_update_goal` 使用 `expectedApps`/`expectedDomains`、不再支持 `expectedAppGroupId`、预期在专注轮次作为额外放行（不破宵禁）。

- [ ] **Step 1: Update failing contract/exploration tests**

- `src/engine/exploration.test.ts`：搜索词/提示词 token 断言加入 `expectedApps`、`expectedDomains`、`预期应用`、`预期网站`、`允许范围`；移除 `expectedAppGroupId`、`预期应用组`；保留 `focusExpect` 条目与步骤可体验断言。
- `server/prompt-contract.test.mjs`：断言工具描述/schema 包含 `expectedApps`/`expectedDomains`、不含 `expectedAppGroupId`；若提示词含「预期应用组」则失败。

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/engine/exploration.test.ts server/prompt-contract.test.mjs`
Expected: FAIL（旧文案/token 仍在）。

- [ ] **Step 3: Update exploration copy, prompts, docs and hygiene rules**

按 Interfaces 修改；grep 全仓「预期应用组」「expectedAppGroupId」「仅按预期网站校验」「预期应用组已不存在」清理剩余用户文案（测试中的迁移断言除外）。文档中「预期应用/网站」描述改为新语义；删除规则组入口说明。

- [ ] **Step 4: Run tests**

Run: `npx vitest run src/engine/exploration.test.ts server/prompt-contract.test.mjs && npm run check:hygiene`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add src/engine/exploration.ts src/engine/exploration.test.ts server/prompt-contract.test.mjs server/companion.mjs scripts/check-hygiene.mjs README.md README_EN.md docs
git commit -m "docs: 同步目标预期放行规则与提示词"
```

---

### Task 10: 全量验证与交付检查

**Files:** 无新增产品代码；必要时修复上述任务遗留测试/类型/lint 问题。

- [ ] **Step 1: Run full automated suite**

Run: `npm test`
Expected: 全部通过（0 failed）。

- [ ] **Step 2: Build and hygiene checks**

Run: `npm run build:web && npm run check:hygiene && git diff --check`
Expected: 全部通过无输出错误。

- [ ] **Step 3: Start dev server in this worktree and manually verify**

Run: `npm run dev`（读取 `.vigil-dev-server.json` 的实际端口，不要复用旧工作树服务）
按 AGENTS.md 在浏览器中验证：首次/已有数据/窄窗口下打开「今日专注 → 今日目标 → 预期」，确认不再出现预期应用组；载入或模拟含预期应用/网站的目标，开始专注，在开发预览任务栏切换全局允许（Word/VS Code）、预期内被拦截（mooc.example）、被拦截且不在预期（Bilibili），核对计时继续/约 15 秒暂停、状态文案与详情「放行」状态；探索与 Ctrl+K 搜索「预期应用」「预期网站」「预期放行」「允许范围」。记录无法在本环境实测的 Electron/扩展/真实助手范围。

- [ ] **Step 4: Commit any fixes**

```bash
git add <本次实际修改的文件路径>
git commit -m "chore: 完成目标预期放行验证修复"
```
（仅在有修复时提交；不得夹带无关改动。）
