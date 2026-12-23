import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ensureServerIdentity } from './crypto.mjs';
import {
  buildGuardianSystemPrompt,
  buildSignedProposal,
  buildSignedProposalWithReason,
  DEFAULT_LLM_TIMEOUT_MS,
  MAX_PROPOSAL_SUMMARY_LENGTH,
  MAX_PROPOSAL_TITLE_LENGTH,
  negotiateWithGuardianServer,
  parseLlmGuardianOutput,
  resolveLlmTimeoutMs,
  tryLlmNegotiation,
} from './guardian.mjs';
import { createDeveloperFocusPolicy, createLightBlacklistPolicy } from './policy.mjs';
import { VigilStore } from './store.mjs';

describe('server/guardian.mjs — Dialogue Audit Fixes', () => {
  describe('1. parseLlmGuardianOutput: <think> stripping & balanced JSON extraction', () => {
    it('strips <think>...</think> blocks before parsing JSON and never leaks reasoning', () => {
      const raw =
        '<think>先分析一下规则：用户想看 {bilibili}，我应该返回 {"reply":"内部草稿"}</think>\n' +
        '{"reply":"先专心把这节看完，15 分钟后再休息。","proposal":null}';
      const parsed = parseLlmGuardianOutput(raw);
      expect(parsed).toEqual({
        reply: '先专心把这节看完，15 分钟后再休息。',
        proposal: null,
        parsedJson: true,
      });
    });

    it('strips multiple <think> blocks and case-insensitive tags', () => {
      const raw =
        '<THINK>step 1</THINK>\n前言\n<think lang="zh">step 2</think>\n' +
        '{"reply":"给你开 10 分钟临时放行。","proposal":{"type":"temp_grant","kind":"domain","targets":["bilibili.com"],"minutes":10}}';
      const parsed = parseLlmGuardianOutput(raw);
      expect(parsed?.parsedJson).toBe(true);
      expect(parsed?.reply).toBe('给你开 10 分钟临时放行。');
      expect(parsed?.proposal?.type).toBe('temp_grant');
    });

    it('handles unclosed truncated <think> block by stripping it instead of dumping raw reasoning', () => {
      expect(parseLlmGuardianOutput('<think>正在思考中，还没写完就被截断了...')).toBeNull();

      const partial = parseLlmGuardianOutput('先专注完成任务吧！<think>内部未闭合思考...');
      expect(partial).toEqual({
        reply: '先专注完成任务吧！',
        proposal: null,
        parsedJson: false,
      });
    });

    it('handles orphan closing </think> tag emitted when chat template injects opening <think>', () => {
      const raw =
        'Let me check policy mode and curfew status first...\n</think>\n' +
        '{"reply":"现在已经到宵禁时间了，早点休息吧。","proposal":null}';
      const parsed = parseLlmGuardianOutput(raw);
      expect(parsed).toEqual({
        reply: '现在已经到宵禁时间了，早点休息吧。',
        proposal: null,
        parsedJson: true,
      });
    });

    it('extracts balanced JSON object surrounded by prose containing stray braces and escaped quotes', () => {
      const raw =
        '参考组 {study} 和未闭合 { 提示：\n' +
        '{"reply":"代码里写 if (a) { return \\"}\\"; } 很正常，先专注 20 分钟。","proposal":{"type":"temp_grant","kind":"domain","targets":["docs.python.org"],"minutes":20}}\n' +
        '附注：{祝顺利}';
      const parsed = parseLlmGuardianOutput(raw);
      expect(parsed?.parsedJson).toBe(true);
      expect(parsed?.reply).toBe('代码里写 if (a) { return "}"; } 很正常，先专注 20 分钟。');
      expect(parsed?.proposal).toEqual({
        type: 'temp_grant',
        kind: 'domain',
        targets: ['docs.python.org'],
        minutes: 20,
      });
    });

    it('extracts JSON from fenced code blocks surrounded by prose and skips unrelated JSON objects', () => {
      const raw =
        '上下文快照 {"debug":true} 如下：\n```json\n' +
        '{"reply":"已为你准备加时提案。","proposal":{"type":"bonus_grant","extraMinutes":15,"reason":"完成作业"}}\n' +
        '```\n请点击下方卡片确认。';
      const parsed = parseLlmGuardianOutput(raw);
      expect(parsed?.parsedJson).toBe(true);
      expect(parsed?.reply).toBe('已为你准备加时提案。');
      expect(parsed?.proposal?.type).toBe('bonus_grant');
    });

    it('falls back to clean plain text with <think> removed when model omits JSON', () => {
      const raw = '<think>不需要提案，直接鼓励即可</think>\n加油，先把最后一题做完！';
      const parsed = parseLlmGuardianOutput(raw);
      expect(parsed).toEqual({
        reply: '加油，先把最后一题做完！',
        proposal: null,
        parsedJson: false,
      });
    });

    it('returns null instead of dumping raw JSON when schema JSON has empty reply', () => {
      expect(parseLlmGuardianOutput('{"reply":"","proposal":null}')).toBeNull();
      expect(parseLlmGuardianOutput('<think>hmm</think>\n```json\n{"reply":"   ","proposal":null}\n```')).toBeNull();
    });
  });

  describe('2. Timeout configuration & tryLlmNegotiation structured errors + 400/422 retry', () => {
    let mockServer;
    let mockBaseUrl;
    let requestLog = [];
    let handler = null;

    beforeAll(async () => {
      mockServer = http.createServer(async (req, res) => {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const raw = Buffer.concat(chunks).toString('utf8');
        const body = raw ? JSON.parse(raw) : {};
        requestLog.push({ headers: req.headers, body });

        if (!handler) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              model: body.model || 'qwen2.5:14b',
              choices: [{ message: { role: 'assistant', content: '{"reply":"ok","proposal":null}' } }],
            }),
          );
          return;
        }
        await handler(req, res, body);
      });
      await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
      const addr = mockServer.address();
      mockBaseUrl = `http://127.0.0.1:${addr.port}/v1`;
    });

    afterEach(() => {
      requestLog = [];
      handler = null;
      vi.restoreAllMocks();
    });

    afterAll(async () => {
      await new Promise((resolve) => mockServer.close(resolve));
    });

    const baseCtx = () => ({
      policy: createDeveloperFocusPolicy('Vigil', { assistantDomains: ['assistant.example'] }),
      stats: { todayFocusMinutes: 45, trustScore: 92 },
      curfewNow: false,
      pool: {
        baseMinutes: 30,
        baseLeftMinutes: 20,
        earnedMinutes: 10,
        earnedLeftMinutes: 10,
        earnedReason: '完成算法题',
        remainingMinutes: 30,
      },
      liveTempGrants: [],
      activeGrant: null,
      policyDigest: 'digest-1',
      tasks: ['写测试'],
      recentMessages: [],
      blockedTarget: 'bilibili.com',
      guardianName: 'Vigil 助手',
      persona: 'gentle',
      now: new Date(2026, 2, 18, 14, 30, 0),
    });

    it('defaults LLM timeout to 60s and supports config/env override', () => {
      expect(DEFAULT_LLM_TIMEOUT_MS).toBe(60_000);
      expect(resolveLlmTimeoutMs({}, {})).toBe(60_000);
      expect(resolveLlmTimeoutMs({ timeoutMs: 90_000 }, {})).toBe(90_000);
      expect(resolveLlmTimeoutMs({}, { VIGIL_LLM_TIMEOUT_MS: '120000' })).toBe(120_000);
      expect(resolveLlmTimeoutMs({ timeoutMs: 200 }, {})).toBe(1_000);
      expect(resolveLlmTimeoutMs({ timeoutMs: 999_999 }, {})).toBe(300_000);
    });

    it('returns structured config validation errors instead of null', async () => {
      const unconf = await tryLlmNegotiation('hi', baseCtx(), { configured: false, baseUrl: '' });
      expect(unconf.ok).toBe(false);
      expect(unconf.code).toBe('LLM_NOT_CONFIGURED');
      expect(unconf.httpStatus).toBe(400);

      const badUrl = await tryLlmNegotiation('hi', baseCtx(), {
        configured: true,
        baseUrl: 'ftp://example.com',
        apiKey: 'sk-123',
      });
      expect(badUrl.ok).toBe(false);
      expect(badUrl.code).toBe('LLM_INVALID_URL');

      const noKey = await tryLlmNegotiation('hi', baseCtx(), {
        configured: true,
        baseUrl: 'https://api.example.com/v1',
        apiKey: '',
      });
      expect(noKey.ok).toBe(false);
      expect(noKey.code).toBe('LLM_MISSING_API_KEY');
    });

    it('retries without response_format on BOTH HTTP 400 and HTTP 422', async () => {
      for (const rejectStatus of [400, 422]) {
        requestLog = [];
        handler = (_req, res, body) => {
          if (body.response_format) {
            res.writeHead(rejectStatus, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                detail: [{ msg: 'response_format json_object not supported' }],
              }),
            );
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              model: 'qwen2.5:14b',
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: '{"reply":"重试成功！","proposal":null}',
                  },
                },
              ],
            }),
          );
        };

        const res = await tryLlmNegotiation('你好', baseCtx(), {
          configured: true,
          baseUrl: mockBaseUrl,
          apiKey: '',
          model: 'qwen2.5:14b',
        });
        expect(res.ok).toBe(true);
        expect(res.reply).toBe('重试成功！');
        expect(res.retriedWithoutResponseFormat).toBe(true);
        expect(requestLog).toHaveLength(2);
        expect(requestLog[0].body.response_format).toEqual({ type: 'json_object' });
        expect(requestLog[1].body.response_format).toBeUndefined();
      }
    });

    it('returns diagnostic structured errors for 401, 404, 429, 500, invalid JSON, empty think-only reply, timeout, and network error', async () => {
      const llmCfg = { configured: true, baseUrl: mockBaseUrl, apiKey: 'sk-test', model: 'qwen2.5:14b' };

      // 401
      handler = (_req, res) => {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Incorrect API key provided' } }));
      };
      const r401 = await tryLlmNegotiation('hi', baseCtx(), llmCfg);
      expect(r401.ok).toBe(false);
      expect(r401.code).toBe('LLM_AUTH_ERROR');
      expect(r401.upstreamStatus).toBe(401);
      expect(r401.detail).toContain('Incorrect API key');
      expect(r401.retryable).toBe(false);

      // 404
      handler = (_req, res) => {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'model qwen2.5:14b not found' } }));
      };
      const r404 = await tryLlmNegotiation('hi', baseCtx(), llmCfg);
      expect(r404.ok).toBe(false);
      expect(r404.code).toBe('LLM_MODEL_NOT_FOUND');
      expect(r404.upstreamStatus).toBe(404);
      expect(r404.error).toContain('qwen2.5:14b');

      // 429
      handler = (_req, res) => {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Rate limit exceeded' } }));
      };
      const r429 = await tryLlmNegotiation('hi', baseCtx(), llmCfg);
      expect(r429.ok).toBe(false);
      expect(r429.code).toBe('LLM_RATE_LIMITED');
      expect(r429.httpStatus).toBe(429);
      expect(r429.retryable).toBe(true);

      // 503
      handler = (_req, res) => {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'Service overloaded' }));
      };
      const r503 = await tryLlmNegotiation('hi', baseCtx(), llmCfg);
      expect(r503.ok).toBe(false);
      expect(r503.code).toBe('LLM_UPSTREAM_ERROR');
      expect(r503.upstreamStatus).toBe(503);
      expect(r503.retryable).toBe(true);

      // Invalid non-JSON 200 response
      handler = (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><body>Bad Gateway Proxy</body></html>');
      };
      const rBadJson = await tryLlmNegotiation('hi', baseCtx(), llmCfg);
      expect(rBadJson.ok).toBe(false);
      expect(rBadJson.code).toBe('LLM_INVALID_RESPONSE');

      // Think-only truncated reply -> LLM_EMPTY_REPLY
      handler = (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: '<think>reasoning only truncated...' } }],
          }),
        );
      };
      const rEmpty = await tryLlmNegotiation('hi', baseCtx(), llmCfg);
      expect(rEmpty.ok).toBe(false);
      expect(rEmpty.code).toBe('LLM_EMPTY_REPLY');

      // Timeout
      handler = async (_req, res) => {
        await new Promise((resolve) => setTimeout(resolve, 1400));
        if (!res.writableEnded) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{}');
        }
      };
      const rTimeout = await tryLlmNegotiation('hi', baseCtx(), { ...llmCfg, timeoutMs: 1_000 });
      expect(rTimeout.ok).toBe(false);
      expect(rTimeout.code).toBe('LLM_TIMEOUT');
      expect(rTimeout.httpStatus).toBe(504);
      expect(rTimeout.retryable).toBe(true);

      // Network error (closed port)
      const rNet = await tryLlmNegotiation('hi', baseCtx(), {
        configured: true,
        baseUrl: 'http://127.0.0.1:1/v1',
        apiKey: '',
        model: 'qwen2.5:14b',
      });
      expect(rNet.ok).toBe(false);
      expect(rNet.code).toBe('LLM_NETWORK_ERROR');
      expect(rNet.retryable).toBe(true);
    });
  });

  describe('3. Prompt context completeness (mode, allowed, patterns, local time/weekday, prior proposals)', () => {
    it('injects policy.mode, policy.allowed, policy.patterns, local time & weekday, and prior proposals with statuses', () => {
      const policy = createLightBlacklistPolicy('Vigil', {
        blockedDomains: ['weibo.com'],
        assistantDomains: ['assistant.example'],
      });
      policy.allowed = ['code', 'wezterm'];
      policy.blockedApps = ['firefox'];
      policy.patterns = ['steam', 'genshin'];

      // 2026-03-18 is Wednesday (周三)
      const fixedNow = new Date(2026, 2, 18, 21, 5, 0);
      const recentMessages = [
        { role: 'user', text: '帮我开下 B 站' },
        {
          role: 'guardian',
          text: '好，先给你开 15 分钟。',
          proposal: {
            id: 'prop-1',
            title: '临时放行网站 · bilibili.com',
            status: 'applied',
            action: { type: 'temp_grant', kind: 'domain', targets: ['bilibili.com'], minutes: 15 },
          },
        },
        {
          role: 'guardian',
          text: '给你加 20 分钟奖励。',
          proposal: {
            id: 'prop-2',
            title: '共享池奖励 · +20 分钟',
            status: 'dismissed',
            action: { type: 'bonus_grant', extraMinutes: 20, reason: '完成作业' },
          },
        },
      ];

      const prompt = buildGuardianSystemPrompt({
        policy,
        stats: { todayFocusMinutes: 80, trustScore: 95 },
        curfewNow: false,
        pool: {
          baseMinutes: 45,
          baseLeftMinutes: 30,
          earnedMinutes: 0,
          earnedLeftMinutes: 0,
          earnedReason: '',
          remainingMinutes: 30,
        },
        liveTempGrants: [
          {
            id: 'tg-curfew',
            kind: 'app',
            targets: ['t3 code (beta)'],
            expiresAt: fixedNow.getTime() + 30 * 60_000,
            bypassCurfew: true,
          },
        ],
        activeGrant: null,
        policyDigest: 'abc',
        tasks: ['完成周报'],
        blockedTarget: 'weibo.com',
        guardianName: 'Vigil 助手',
        persona: 'clear',
        now: fixedNow,
        recentMessages,
      });

      expect(prompt).toContain('2026-03-18 21:05（周三）');
      expect(prompt).toContain('blacklist');
      expect(prompt).toContain('code, wezterm');
      expect(prompt).toContain('临时锁定应用（blockedApps）：[firefox]');
      expect(prompt).toContain('t3 code (beta)');
      expect(prompt).toContain('含宵禁');
      expect(prompt).toContain('steam, genshin');
      expect(prompt).toContain('bilibili.com');
      expect(prompt).toContain('状态:已生效');
      expect(prompt).toContain('状态:已取消');
    });
  });

  describe('4. allow_domain validation, title/summary clipping, and collision-proof IDs', () => {
    let tmpDir;
    let identity;
    let policy;

    beforeAll(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-guardian-unit-'));
      identity = ensureServerIdentity(tmpDir);
      policy = createDeveloperFocusPolicy('Vigil', { assistantDomains: ['assistant.example'] });
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    afterAll(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('validates allow_domain with isValidDomainHost (matching temp_grant)', async () => {
      const invalidCases = [
        'bad_host.com',
        'http://[::1]/path',
        'javascript:alert(1)',
        'chrome://settings',
        'foo..bar.com',
        '-leading-dash.com',
        'has space.com',
        '',
      ];
      for (const bad of invalidCases) {
        const res = await buildSignedProposalWithReason(identity, policy, {
          type: 'allow_domain',
          domain: bad,
        });
        expect(res.ok).toBe(false);
        expect(res.code).toBe('INVALID_DOMAIN');
        expect(await buildSignedProposal(identity, policy, { type: 'allow_domain', domain: bad })).toBeNull();
      }

      const okRes = await buildSignedProposalWithReason(identity, policy, {
        type: 'allow_domain',
        domain: 'https://docs.python.org/3/library/',
      });
      expect(okRes.ok).toBe(true);
      expect(okRes.proposal.action.domain).toBe('docs.python.org');

      // Spaced/parenthesized app names (e.g. t3 code (beta)) work in temp_grant proposals
      const spacedAppProp = await buildSignedProposalWithReason(identity, policy, {
        type: 'temp_grant',
        kind: 'app',
        targets: ['T3 Code (Beta).exe'],
        minutes: 30,
      });
      expect(spacedAppProp.ok).toBe(true);
      expect(spacedAppProp.proposal.action.targets).toEqual(['t3 code (beta)']);
    });

    it('sanitizes and clips overly long LLM-provided title and summary on proposals', async () => {
      const longTitle = `恶意标题\n\t${'A'.repeat(200)}`;
      const longSummary = `恶意摘要\r\n${'B'.repeat(500)}`;

      const prop = await buildSignedProposal(identity, policy, {
        type: 'temp_grant',
        kind: 'domain',
        targets: ['bilibili.com'],
        minutes: 15,
        title: longTitle,
        summary: longSummary,
      });

      expect(prop).not.toBeNull();
      expect(prop.title.length).toBeLessThanOrEqual(MAX_PROPOSAL_TITLE_LENGTH);
      expect(prop.summary.length).toBeLessThanOrEqual(MAX_PROPOSAL_SUMMARY_LENGTH);
      expect(prop.title).not.toMatch(/[\r\n\t]/);
      expect(prop.summary).not.toMatch(/[\r\n\t]/);
      expect(prop.title.endsWith('…')).toBe(true);
      expect(prop.summary.endsWith('…')).toBe(true);
    });

    it('generates collision-proof proposal IDs even within the same millisecond', async () => {
      vi.spyOn(Date, 'now').mockReturnValue(1_770_000_000_000);
      const ids = new Set();
      for (let i = 0; i < 20; i++) {
        const prop = await buildSignedProposal(identity, policy, {
          type: 'bonus_grant',
          extraMinutes: 10,
          reason: '专注',
        });
        expect(prop.id).toMatch(/^prop-1770000000000-[0-9a-f]{8}$/);
        ids.add(prop.id);
      }
      expect(ids.size).toBe(20);
    });
  });

  describe('5. negotiateWithGuardianServer: rejected proposal notice, history proposals, & unique message IDs', () => {
    let tmpDir;
    let store;
    let mockServer;
    let mockBaseUrl;
    let lastRequestBody = null;
    let nextReplyPayload = null;

    beforeAll(async () => {
      mockServer = http.createServer(async (req, res) => {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        lastRequestBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            model: 'mock-llm',
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: JSON.stringify(nextReplyPayload),
                },
              },
            ],
          }),
        );
      });
      await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
      mockBaseUrl = `http://127.0.0.1:${mockServer.address().port}/v1`;

      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vigil-guardian-neg-'));
      store = new VigilStore(tmpDir);
      store.state.policy = createDeveloperFocusPolicy('Vigil', {
        assistantDomains: ['assistant.example'],
        blockedDomains: ['bilibili.com'],
      });
      // Unit-test the proposal parser with an isolated mock backend.
      store._isLlmUsable = () => true;
      store.initLlmConfig({
        mode: 'llm',
        enabled: true,
        baseUrl: mockBaseUrl,
        apiKey: '',
        model: 'mock-llm',
        guardianName: 'Vigil 助手',
        persona: 'clear',
      });
    });

    afterEach(() => {
      vi.restoreAllMocks();
      lastRequestBody = null;
    });

    afterAll(async () => {
      await new Promise((resolve) => mockServer.close(resolve));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('appends a clear user-visible notice when LLM proposal is rejected (curfew, unknown group, whitelist legacy_unlock, invalid domain)', async () => {
      const cases = [
        {
          proposal: { type: 'temp_grant', kind: 'domain', targets: ['bilibili.com'], minutes: 15 },
          opts: { curfewNow: true },
          expectedCode: 'CURFEW_GUARDRAIL',
        },
        {
          proposal: { type: 'group_grant', groupId: 'nonexistent-group', extraMinutes: 15 },
          opts: { curfewNow: false },
          expectedCode: 'UNKNOWN_GROUP',
        },
        {
          proposal: { type: 'legacy_unlock', minutes: 15 },
          opts: { curfewNow: false },
          expectedCode: 'MODE_INCOMPATIBLE',
        },
        {
          proposal: { type: 'allow_domain', domain: 'bad_host!.example' },
          opts: { curfewNow: false },
          expectedCode: 'INVALID_DOMAIN',
        },
      ];

      for (const tc of cases) {
        nextReplyPayload = {
          reply: '好的，请点击下方确认卡片使其生效。',
          proposal: tc.proposal,
        };
        const res = await negotiateWithGuardianServer('请帮我处理', store, {
          ...tc.opts,
          currentUserMessageId: 'u-req-1',
        });
        expect(res.ok).toBe(true);
        expect(res.reply.proposal).toBeUndefined();
        expect(res.reply.receipt).toBeUndefined();
        expect(res.reply.replyTo).toBe('u-req-1');
        expect(res.proposalRejected).toBeTruthy();
        expect(res.proposalRejected.code).toBe(tc.expectedCode);
        expect(res.reply.text).toContain('好的，请点击下方确认卡片使其生效。');
        expect(res.reply.text).toContain('系统提示');
        expect(res.reply.text).toContain(res.proposalRejected.reason);
      }
    });

    it('includes prior proposal statuses in both system prompt and history messages and produces collision-proof guardian IDs', async () => {
      store.state.messages = [
        { id: 'u-1', role: 'user', text: '能放行 B 站吗', timestamp: 1000 },
        {
          id: 'g-1',
          role: 'guardian',
          text: '给你开了 15 分钟。',
          timestamp: 1001,
          proposal: {
            id: 'prop-prev',
            title: '临时放行网站 · bilibili.com',
            status: 'applied',
            action: { type: 'temp_grant', kind: 'domain', targets: ['bilibili.com'], minutes: 15 },
          },
        },
      ];

      nextReplyPayload = { reply: '之前已经放行过 15 分钟了，这次先专注吧。', proposal: null };
      const fixedNow = new Date(2026, 2, 19, 10, 15, 0); // Thursday (周四)
      vi.spyOn(Date, 'now').mockReturnValue(1_770_000_000_555);

      const res1 = await negotiateWithGuardianServer('再开一次 B 站', store, { now: fixedNow });
      const res2 = await negotiateWithGuardianServer('再开一次 B 站', store, { now: fixedNow });

      expect(res1.ok).toBe(true);
      expect(res2.ok).toBe(true);
      expect(res1.reply.id).toMatch(/^g-1770000000555-[0-9a-f]{8}$/);
      expect(res2.reply.id).toMatch(/^g-1770000000555-[0-9a-f]{8}$/);
      expect(res1.reply.id).not.toBe(res2.reply.id);

      const sysMsg = lastRequestBody.messages[0].content;
      expect(sysMsg).toContain('2026-03-19 10:15（周四）');
      expect(sysMsg).toContain('whitelist');
      expect(sysMsg).toContain('状态:已生效');

      const assistantHistory = lastRequestBody.messages.find((m) => m.role === 'assistant');
      expect(assistantHistory.content).toContain('附带提案');
      expect(assistantHistory.content).toContain('bilibili.com');
      expect(assistantHistory.content).toContain('状态:已生效');
    });
  });
});
