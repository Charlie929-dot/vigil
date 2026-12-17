import crypto from 'node:crypto';
import http from 'node:http';
import {
  activeTempApps,
  activeTempDomains,
  domainMatches,
  evaluatePolicyDesktop,
  extractHostname,
  isCurfewActiveAt,
  matchesAllowedProcess,
  runtimePolicyInput,
  sharedPoolBudget,
} from './policyEval';
import { extractRegistrableHost } from './privacy';
import type { DesktopEnforcer } from './enforcer';
import type { SyncEngine } from './sync';

export function isValidExtensionOrigin(originHeader: string | undefined): boolean {
  if (!originHeader || typeof originHeader !== 'string') return false;
  return /^(chrome-extension|moz-extension):\/\/[a-z0-9-]+$/i.test(originHeader.trim());
}

function timingSafeTokenMatch(provided: string, expected: string): boolean {
  const a = String(provided || '').trim();
  const b = String(expected || '').trim();
  if (!a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, origin?: string): void {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    Vary: 'Origin',
  };
  if (origin && isValidExtensionOrigin(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
    headers['Access-Control-Allow-Headers'] = 'Content-Type, X-Vigil-Bridge-Token';
  }
  res.writeHead(status, headers);
  res.end(JSON.stringify(body));
}

async function readBody(req: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 256 * 1024) throw new Error('Body too large');
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

function readHeaderToken(req: http.IncomingMessage): string {
  const raw = req.headers['x-vigil-bridge-token'];
  if (typeof raw === 'string') return raw.trim();
  if (Array.isArray(raw) && raw.length > 0) return String(raw[0] || '').trim();
  return '';
}

export class BrowserBridgeServer {
  private server: http.Server | null = null;
  private sync: Pick<
    SyncEngine,
    'getSnapshot' | 'serverOnline' | 'recordBlockedAttempt' | 'requestGrace' | 'isPrivacyMode'
  >;
  private enforcer: Pick<DesktopEnforcer, 'isGraceActive' | 'recordBrowserActivity' | 'activateGrace'>;
  private getBridgeToken: () => string;
  private onFocusMain: () => void;
  private onOpenNegotiate: (prefill: string) => void;
  private onOpenEmergency: () => void;
  private onStatusChange: () => void;

  public lastExtensionSeenAt = 0;

  constructor(opts: {
    sync: Pick<
      SyncEngine,
      'getSnapshot' | 'serverOnline' | 'recordBlockedAttempt' | 'requestGrace' | 'isPrivacyMode'
    >;
    enforcer: Pick<DesktopEnforcer, 'isGraceActive' | 'recordBrowserActivity' | 'activateGrace'>;
    bridgeToken: string | (() => string);
    onFocusMain: () => void;
    onOpenNegotiate: (prefill: string) => void;
    onOpenEmergency: () => void;
    onStatusChange: () => void;
  }) {
    this.sync = opts.sync;
    this.enforcer = opts.enforcer;
    this.getBridgeToken =
      typeof opts.bridgeToken === 'function' ? opts.bridgeToken : () => opts.bridgeToken as string;
    this.onFocusMain = opts.onFocusMain;
    this.onOpenNegotiate = opts.onOpenNegotiate;
    this.onOpenEmergency = opts.onOpenEmergency;
    this.onStatusChange = opts.onStatusChange;
  }

  public isExtensionConnected(): boolean {
    return this.lastExtensionSeenAt > 0 && Date.now() - this.lastExtensionSeenAt < 45_000;
  }

  private markExtensionAlive(): void {
    const wasConnected = this.isExtensionConnected();
    this.lastExtensionSeenAt = Date.now();
    if (!wasConnected) {
      this.onStatusChange();
    }
  }

  private isAuthorizedRequest(req: http.IncomingMessage, origin?: string): boolean {
    if (isValidExtensionOrigin(origin)) return true;
    const providedToken = readHeaderToken(req);
    const expectedToken = this.getBridgeToken();
    return timingSafeTokenMatch(providedToken, expectedToken);
  }

  private buildCompiledNavigationPolicy(browserName: string) {
    const snap = this.sync.getSnapshot();
    if (!snap || !snap.onboardingDone) {
      return {
        ok: true,
        v: 1,
        onboardingDone: false,
        mode: 'blacklist',
        browserFree: true,
        assistant: [] as string[],
        allow: [] as string[],
        deny: [] as string[],
        frames: [] as string[],
        access: 'open',
        agentName: snap?.agentName || 'Personal Agent',
        agentMessage: '',
        graceRemaining: 3,
        graceMinutes: 1,
        revision: snap?.signedPolicy?.revision || 0,
      };
    }

    const context = runtimePolicyInput(snap, this.sync.serverOnline, this.enforcer.isGraceActive());
    const curfewHit =
      !context.emergencyActive &&
      !context.curfewPass &&
      isCurfewActiveAt(snap.policy.curfew, context.minuteOfDay, context.dayOfWeek);

    const tempDomains = curfewHit ? [] : activeTempDomains(snap.tempGrants, context.nowMs);
    const tempApps = curfewHit ? [] : activeTempApps(snap.tempGrants, context.nowMs);
    const browserFree =
      snap.policy.allowed.some((entry) => matchesAllowedProcess(browserName, entry)) ||
      tempApps.some((a) => matchesAllowedProcess(browserName, a));
    const pool = sharedPoolBudget(snap.policy, snap.bonusGrant);
    let access: 'normal' | 'open' | 'curfew' | 'exhausted' = 'normal';
    if (curfewHit) {
      access = 'curfew';
    } else if (context.emergencyActive || context.graceActive || context.offline) {
      access = 'open';
    } else if (!browserFree && snap.policy.mode === 'whitelist' && pool.remainingMinutes <= 0) {
      access = 'exhausted';
    }

    const rawAssistant = (snap.policy as { assistantDomains?: string[] }).assistantDomains || [];
    const assistant = Array.from(
      new Set(
        rawAssistant
          .map((d) => String(d || '').trim().toLowerCase().replace(/\.+$/, ''))
          .filter(Boolean),
      ),
    );
    const assistantSet = new Set(assistant);

    const allow = Array.from(
      new Set([...(snap.policy.allowedDomains || []), ...tempDomains, ...assistant]),
    );
    const deny = (snap.policy.blockedDomains || []).filter((d) => {
      const norm = String(d || '').trim().toLowerCase().replace(/\.+$/, '');
      if (!norm) return false;
      if (assistantSet.has(norm)) return false;
      if (tempDomains.some((td) => domainMatches(norm, td))) return false;
      return true;
    });

    return {
      ok: true,
      v: 1,
      onboardingDone: true,
      sharedPool: true,
      mode: snap.policy.mode,
      browserFree,
      assistant,
      allow,
      deny,
      frames: snap.policy.allowedFrameDomains || [],
      access,
      agentName: snap.agentName || snap.policy.agentName,
      agentMessage: snap.policy.message || '',
      graceRemaining: Math.max(0, snap.policy.gracePerDay - snap.policy.graceUsedToday),
      graceMinutes: snap.policy.graceMinutes || 1,
      revision: snap.signedPolicy?.revision || 0,
      policyDigest: snap.signedPolicy?.digest || '',
    };
  }

  public start(port = 47821): Promise<void> {
    this.server = http.createServer(async (req, res) => {
      const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;

      // Reject arbitrary websites trying to talk to localhost bridge
      if (origin && !isValidExtensionOrigin(origin)) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', Vary: 'Origin' });
        res.end(JSON.stringify({ ok: false, error: 'Forbidden origin' }));
        return;
      }

      if (req.method === 'OPTIONS') {
        const headers: Record<string, string> = {
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, X-Vigil-Bridge-Token',
          Vary: 'Origin',
        };
        if (origin && isValidExtensionOrigin(origin)) {
          headers['Access-Control-Allow-Origin'] = origin;
        }
        res.writeHead(204, headers);
        res.end();
        return;
      }

      const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = urlObj.pathname;

      try {
        // Health endpoint: minimal payload only ({ ok, connected }), never exposes policy/agent info
        if (req.method === 'GET' && pathname === '/v1/health') {
          if (this.isAuthorizedRequest(req, origin)) {
            this.markExtensionAlive();
          }
          sendJson(
            res,
            200,
            {
              ok: true,
              connected: this.isExtensionConnected(),
            },
            origin,
          );
          return;
        }

        // All other /v1/* endpoints require EITHER valid extension Origin OR valid X-Vigil-Bridge-Token
        if (!this.isAuthorizedRequest(req, origin)) {
          sendJson(
            res,
            403,
            { ok: false, error: 'Forbidden: valid extension origin or X-Vigil-Bridge-Token required' },
            origin,
          );
          return;
        }

        // Minimal policy feed for MV3 declarativeNetRequest (no URLs/history cross this endpoint)
        if (req.method === 'GET' && pathname === '/v1/browser/policy') {
          this.markExtensionAlive();
          const browser = (urlObj.searchParams.get('browser') || 'chrome').toLowerCase();
          sendJson(res, 200, this.buildCompiledNavigationPolicy(browser), origin);
          return;
        }

        if (req.method === 'POST' && pathname === '/v1/browser/foreground') {
          this.markExtensionAlive();
          const body = await readBody(req);
          if (['chrome', 'msedge', 'opera', 'brave', 'firefox'].includes(body.browser)) {
            this.enforcer.recordBrowserActivity(body.browser, extractHostname(body.host) || '');
          }
          sendJson(res, 200, { ok: true }, origin);
          return;
        }

        if (req.method === 'POST' && pathname === '/v1/browser/check') {
          this.markExtensionAlive();
          const body = await readBody(req);
          const snap = this.sync.getSnapshot();
          if (!snap || !snap.onboardingDone) {
            sendJson(
              res,
              200,
              {
                ok: true,
                verdict: 'ALLOW',
                headline: '引导配置中，暂不拦截网页',
                reason: '',
                matchedRule: 'onboarding',
                agentName: snap?.agentName || 'Personal Agent',
                agentMessage: '',
                graceRemaining: 3,
                graceMinutes: 1,
              },
              origin,
            );
            return;
          }

          const evalRes = evaluatePolicyDesktop(snap.policy, {
            ...runtimePolicyInput(snap, this.sync.serverOnline, this.enforcer.isGraceActive()),
            processName: body.browser || 'chrome',
            url: body.url,
            isSubFrame: Boolean(body.isSubFrame),
          });

          if (evalRes.verdict === 'SHIELD' || evalRes.verdict === 'CURFEW') {
            const privacyOn = this.sync.isPrivacyMode();
            const host = privacyOn
              ? extractRegistrableHost(body.url) || 'site'
              : extractHostname(body.url) || String(body.url || 'site');
            this.sync.recordBlockedAttempt(`web:${host}`);
          }

          sendJson(
            res,
            200,
            {
              ok: true,
              verdict: evalRes.verdict,
              headline: evalRes.headline,
              reason: evalRes.reason,
              matchedRule: evalRes.matchedRule,
              agentName: snap.agentName || snap.policy.agentName,
              agentMessage: snap.policy.message,
              graceRemaining: Math.max(0, snap.policy.gracePerDay - snap.policy.graceUsedToday),
              graceMinutes: snap.policy.graceMinutes,
            },
            origin,
          );
          return;
        }

        if (req.method === 'POST' && pathname === '/v1/browser/action') {
          this.markExtensionAlive();
          const body = await readBody(req);
          const action = body.action;
          const targetUrl = String(body.url || '');
          const privacyOn = this.sync.isPrivacyMode();
          const host = privacyOn
            ? extractRegistrableHost(targetUrl) || '这个网页'
            : extractHostname(targetUrl) || targetUrl || '这个网页';

          if (action === 'negotiate') {
            this.onOpenNegotiate(`我需要访问 ${host} 查点资料，大概用 15 分钟`);
            sendJson(res, 200, { ok: true }, origin);
            return;
          }

          if (action === 'grace') {
            const r = await this.sync.requestGrace();
            if (r.granted && r.graceEndsAt) {
              this.enforcer.activateGrace(r.graceEndsAt);
            }
            sendJson(
              res,
              200,
              {
                ok: true,
                granted: r.granted,
                graceEndsAt: r.graceEndsAt,
                graceRemaining: r.graceRemaining,
              },
              origin,
            );
            return;
          }

          if (action === 'emergency') {
            this.onOpenEmergency();
            sendJson(res, 200, { ok: true }, origin);
            return;
          }

          sendJson(res, 400, { ok: false, error: 'Unknown action' }, origin);
          return;
        }

        if (req.method === 'POST' && pathname === '/v1/focus-app') {
          this.markExtensionAlive();
          this.onFocusMain();
          sendJson(res, 200, { ok: true }, origin);
          return;
        }

        sendJson(res, 404, { ok: false, error: 'Not found' }, origin);
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : 'Error' }, origin);
      }
    });

    return new Promise((resolve) => {
      this.server!.on('error', () => resolve());
      this.server!.listen(port, '127.0.0.1', () => resolve());
    });
  }

  public getPort(): number {
    const addr = this.server?.address();
    return typeof addr === 'object' && addr ? addr.port : 0;
  }

  public stop(): void {
    if (this.server) {
      this.server.close();
      this.server = null;
    }
  }
}
