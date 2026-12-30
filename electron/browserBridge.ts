import { DEFAULT_BROWSER_BRIDGE_PORT } from '../server/limits.js';
import crypto from 'node:crypto';
import http from 'node:http';
import {
  activeTempApps,
  activeTempDomains,
  evaluatePolicyDesktop,
  extractHostname,
  GLOBAL_EMERGENCY_TARGET,
  isCurfewActiveAt,
  matchesAllowedProcess,
  normalizeProcessName,
  normalizeDomainList,
  normalizeGuardianDomain,
  guardianEligibleDomain,
  guardianRequestableDomain,
  RECOGNIZED_BROWSERS,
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

// WHATWG Fetch rejects these ports even on loopback; Windows can allocate them for listen(0).
const RESTRICTED_DYNAMIC_PORTS = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566,
  6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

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

function normalizeBrowserName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const clean = normalizeProcessName(raw);
  if (clean === 'edge') return 'msedge';
  return clean;
}

function readHeaderToken(req: http.IncomingMessage): string {
  const raw = req.headers['x-vigil-bridge-token'];
  if (typeof raw === 'string') return raw.trim();
  if (Array.isArray(raw) && raw.length > 0) return String(raw[0] || '').trim();
  return '';
}

const HEARTBEAT_TTL_MS = 45_000;

export class BrowserBridgeServer {
  private server: http.Server | null = null;
  private sync: Pick<
    SyncEngine,
    'getSnapshot' | 'serverOnline' | 'recordBlockedAttempt' | 'requestGrace' | 'isPrivacyMode'
  > & { isAssistantContactVerified?: () => boolean };
  private enforcer: Pick<DesktopEnforcer, 'isGraceActive' | 'recordBrowserActivity' | 'activateGrace'>;
  private getBridgeToken: () => string;
  private getGoalExpectationAllowances?: () => { apps: string[]; domains: string[] } | null;
  private onFocusMain: () => void;
  private onOpenNegotiate: (prefill: string, targetApp?: string) => void;
  private onOpenEmergency: () => void;
  private onStatusChange: () => void;

  // One user-initiated request per supported Chromium browser, consumed on its next authenticated poll.
  private readonly managerRequests = new Map<string, (received: boolean) => void>();

  public requestExtensionManager(browser: 'chrome' | 'msedge'): Promise<boolean> {
    if (!this.server?.listening || this.managerRequests.has(browser)) return Promise.resolve(false);
    return new Promise(resolve => {
      const timer = setTimeout(() => finish(false), 5000);
      const finish = (received: boolean) => {
        clearTimeout(timer);
        this.managerRequests.delete(browser);
        resolve(received);
      };
      this.managerRequests.set(browser, finish);
    });
  }

  public lastExtensionSeenAt = 0;
  public bindError = '';
  private theme: 'day' | 'night' = 'day';

  public setTheme(theme: 'day' | 'night'): void {
    this.theme = theme === 'night' ? 'night' : 'day';
  }

  constructor(opts: {
    sync: Pick<
      SyncEngine,
      'getSnapshot' | 'serverOnline' | 'recordBlockedAttempt' | 'requestGrace' | 'isPrivacyMode'
    > & { isAssistantContactVerified?: () => boolean };
    enforcer: Pick<DesktopEnforcer, 'isGraceActive' | 'recordBrowserActivity' | 'activateGrace'>;
    bridgeToken: string | (() => string);
    getGoalExpectationAllowances?: () => { apps: string[]; domains: string[] } | null;
    onFocusMain: () => void;
    onOpenNegotiate: (prefill: string, targetApp?: string) => void;
    onOpenEmergency: () => void;
    onStatusChange: () => void;
  }) {
    this.sync = opts.sync;
    this.enforcer = opts.enforcer;
    this.getBridgeToken =
      typeof opts.bridgeToken === 'function' ? opts.bridgeToken : () => opts.bridgeToken as string;
    this.getGoalExpectationAllowances = opts.getGoalExpectationAllowances;
    this.onFocusMain = opts.onFocusMain;
    this.onOpenNegotiate = opts.onOpenNegotiate;
    this.onOpenEmergency = opts.onOpenEmergency;
    this.onStatusChange = opts.onStatusChange;
  }

  public isExtensionConnected(): boolean {
    const age = Date.now() - this.lastExtensionSeenAt;
    return this.lastExtensionSeenAt > 0 && age >= 0 && age < HEARTBEAT_TTL_MS;
  }

  private readonly browserSeen = new Map<string, { at: number; token: string }>();
  private retryTimer?: ReturnType<typeof setTimeout>;

  public isBrowserConnected(browser: string): boolean {
    const seen = this.browserSeen.get(normalizeBrowserName(browser));
    if (!seen) return false;
    const age = Date.now() - seen.at;
    return age >= 0 && age < HEARTBEAT_TTL_MS && timingSafeTokenMatch(seen.token, this.getBridgeToken());
  }

  private markExtensionAlive(browser = ''): void {
    if (RECOGNIZED_BROWSERS.has(browser)) {
      this.browserSeen.set(browser, { at: Date.now(), token: this.getBridgeToken() });
    }
    const wasConnected = this.isExtensionConnected();
    this.lastExtensionSeenAt = Date.now();
    if (!wasConnected) {
      this.onStatusChange();
    }
  }

  private isAuthorizedRequest(req: http.IncomingMessage): boolean {
    const providedToken = readHeaderToken(req);
    const expectedToken = this.getBridgeToken();
    return timingSafeTokenMatch(providedToken, expectedToken);
  }

  private buildCompiledNavigationPolicy(browserName: string) {
    const normalizedBrowser = normalizeBrowserName(browserName) || 'chrome';
    const snap = this.sync.getSnapshot();
    if (!snap || !snap.onboardingDone) {
      return {
        ok: true,
        v: 1,
        onboardingDone: false,
        mode: 'blacklist',
        browserFree: true,
        assistant: [] as string[],
        tempAllow: [] as string[],
        allow: [] as string[],
        deny: [] as string[],
        frames: [] as string[],
        access: 'open',
        agentName: snap?.agentName || 'Personal Agent',
        agentMessage: '',
        graceRemaining: 3,
        graceMinutes: 1,
        revision: snap?.signedPolicy?.revision || 0,
        theme: this.theme,
      };
    }

    if (this.sync.isAssistantContactVerified?.() === false) {
      return {
        ok: true,
        v: 1,
        onboardingDone: true,
        sharedPool: false,
        mode: 'blacklist',
        browserFree: true,
        assistant: [],
        emergencyHost: '',
        tempAllow: [],
        curfewAllow: [],
        curfewBypass: [],
        allow: [],
        deny: [],
        frames: [],
        access: 'open',
        agentName: snap.agentBrain?.localGuardian ? 'Guardian' : snap.agentName || snap.policy.agentName || 'Personal Agent',
        agentMessage: '外部助手未连通，当前仅自律模式，不强制拦截网站。',
        graceRemaining: 0,
        graceMinutes: snap.policy.graceMinutes || 1,
        revision: snap.signedPolicy?.revision || 0,
        policyDigest: snap.signedPolicy?.digest || '',
        theme: this.theme,
      };
    }

    const goalAllowance = this.getGoalExpectationAllowances?.() ?? null;
    const context = runtimePolicyInput(snap, this.sync.serverOnline, this.enforcer.isGraceActive(), goalAllowance);
    const globalEmergency = context.emergencyActive && context.emergencyTarget === GLOBAL_EMERGENCY_TARGET;
    const emergencyHost = context.emergencyActive && context.emergencyTarget &&
      context.emergencyTarget !== GLOBAL_EMERGENCY_TARGET && !context.emergencyTarget.endsWith('.exe')
      ? context.emergencyTarget
      : '';
    const curfewHit =
      !globalEmergency &&
      !context.curfewPass &&
      isCurfewActiveAt(snap.policy.curfew, context.minuteOfDay, context.dayOfWeek);

    const bypassCurfewGrants = (snap.tempGrants || []).filter((g) => g.bypassCurfew);
    const bypassCurfewDomains = activeTempDomains(bypassCurfewGrants, context.nowMs);
    const bypassCurfewApps = activeTempApps(bypassCurfewGrants, context.nowMs);
    const goalDomains = !curfewHit && Array.isArray(goalAllowance?.domains)
      ? normalizeDomainList(goalAllowance.domains).filter((domain) => guardianRequestableDomain(snap.policy, domain))
      : [];
    const tempDomains = Array.from(new Set([
      ...(curfewHit ? bypassCurfewDomains : activeTempDomains(snap.tempGrants, context.nowMs)),
      ...goalDomains,
    ]));
    const tempApps = curfewHit ? bypassCurfewApps : activeTempApps(snap.tempGrants, context.nowMs);

    const browserTempExempt = tempApps.some((a) => matchesAllowedProcess(normalizedBrowser, a));
    const browserBlocked =
      !browserTempExempt &&
      Array.isArray(snap.policy.blockedApps) &&
      snap.policy.blockedApps.some((a) => matchesAllowedProcess(normalizedBrowser, a));

    const browserFree =
      !browserBlocked &&
      (snap.policy.allowed.some((entry) => matchesAllowedProcess(normalizedBrowser, entry)) ||
        browserTempExempt);
    const pool = sharedPoolBudget(snap.policy, snap.bonusGrant);
    let access: 'normal' | 'open' | 'curfew' | 'exhausted' = 'normal';
    if (browserTempExempt || globalEmergency) {
      access = 'open';
    } else if (curfewHit) {
      access = 'curfew';
    } else if (context.graceActive) {
      access = 'open';
    } else if (browserBlocked) {
      access = 'exhausted';
    } else if (
      !browserFree &&
      snap.policy.mode === 'whitelist' &&
      pool.remainingMinutes <= 0
    ) {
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

    const effectiveTempDomains = browserBlocked ? [] : tempDomains;
    const curfewBypass = !curfewHit || browserBlocked ? [] : bypassCurfewDomains;
    const curfewAllow =
      !curfewHit || browserBlocked
        ? []
        : Array.from(new Set([...(snap.policy.allowedDomains || []), ...assistant]));

    const allow = browserBlocked
      ? assistant
      : Array.from(new Set([...(snap.policy.allowedDomains || []), ...assistant]));
    // Dynamic rules survive restarts. Keep allow and deny independent of temporary grants.
    const deny = (snap.policy.blockedDomains || []).filter((d) => {
      const norm = String(d || '').trim().toLowerCase().replace(/\.+$/, '');
      if (!norm) return false;
      if (assistantSet.has(norm)) return false;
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
      emergencyHost,
      tempAllow: effectiveTempDomains,
      curfewAllow,
      curfewBypass,
      allow,
      deny,
      // Never grant sub_frame exceptions while the browser is locked or the shared pool is
      // exhausted: the session DNR curtain blocks sub_frames and frame rules would override it.
      frames: browserBlocked || access === 'exhausted' ? [] : snap.policy.allowedFrameDomains || [],
      access,
      agentName: snap.agentBrain?.localGuardian ? 'Guardian' : snap.agentName || snap.policy.agentName,
      agentMessage: snap.policy.message || '',
      graceRemaining: snap.agentBrain?.localGuardian ? 0 : Math.max(0, snap.policy.gracePerDay - snap.policy.graceUsedToday),
      graceMinutes: snap.policy.graceMinutes || 1,
      revision: snap.signedPolicy?.revision || 0,
      policyDigest: snap.signedPolicy?.digest || '',
      theme: this.theme,
    };
  }

  public start(port = DEFAULT_BROWSER_BRIDGE_PORT): Promise<void> {
    this.stop();
    const server = http.createServer(async (req, res) => {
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

      try {
        const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
        const pathname = urlObj.pathname;

        // Health endpoint: minimal payload only ({ ok, connected }), never exposes policy/agent info
        if (req.method === 'GET' && pathname === '/v1/health') {
          if (this.isAuthorizedRequest(req)) {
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

        // All other /v1/* endpoints require a valid X-Vigil-Bridge-Token (Origin is CORS-only)
        if (!this.isAuthorizedRequest(req)) {
          sendJson(
            res,
            403,
            { ok: false, error: 'Forbidden: valid X-Vigil-Bridge-Token required' },
            origin,
          );
          return;
        }

        // Minimal policy feed for MV3 declarativeNetRequest (accepts both GET and POST)
        if ((req.method === 'GET' || req.method === 'POST') && pathname === '/v1/browser/policy') {
          let browserRaw = urlObj.searchParams.get('browser') || '';
          if (req.method === 'POST') {
            const body = await readBody(req);
            if (typeof body?.browser === 'string' && body.browser.trim()) {
              browserRaw = body.browser;
            }
          }
          if (server !== this.server || !this.isAuthorizedRequest(req)) return sendJson(res, 403, { ok: false }, origin);
          const browser = normalizeBrowserName(browserRaw);
          this.markExtensionAlive(browser);
          const policy = this.buildCompiledNavigationPolicy(browser);
          const request = req.method === 'POST' && urlObj.searchParams.get('manager') === '1'
            ? this.managerRequests.get(browser) : undefined;
          sendJson(res, 200, request ? { ...policy, openManager: true } : policy, origin);
          request?.(true);
          return;
        }

        if (req.method === 'POST' && pathname === '/v1/browser/foreground') {
          const body = await readBody(req);
          if (server !== this.server || !this.isAuthorizedRequest(req)) return sendJson(res, 403, { ok: false }, origin);
          const browser = normalizeBrowserName(body?.browser);
          this.markExtensionAlive(browser);
          if (browser && RECOGNIZED_BROWSERS.has(browser)) {
            this.enforcer.recordBrowserActivity(browser, extractHostname(body?.host) || '');
          }
          sendJson(res, 200, { ok: true }, origin);
          return;
        }

        if (req.method === 'POST' && pathname === '/v1/browser/check') {
          const body = await readBody(req);
          if (server !== this.server || !this.isAuthorizedRequest(req)) return sendJson(res, 403, { ok: false }, origin);
          const identifiedBrowser = normalizeBrowserName(body?.browser);
          this.markExtensionAlive(identifiedBrowser);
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
                theme: this.theme,
              },
              origin,
            );
            return;
          }

          if (this.sync.isAssistantContactVerified?.() === false) {
            sendJson(
              res,
              200,
              {
                ok: true,
                verdict: 'ALLOW',
                headline: '外部助手未连通 · 仅自律模式',
                reason: '当前无法确认外部助手可达，暂不强制拦截网站。',
                matchedRule: 'assistant_unavailable',
                agentName: snap.agentBrain?.localGuardian ? 'Guardian' : snap.agentName || snap.policy.agentName || 'Personal Agent',
                agentMessage: snap.policy.message || '',
                graceRemaining: 0,
                graceMinutes: snap.policy.graceMinutes || 1,
              },
              origin,
            );
            return;
          }

          const browser = identifiedBrowser || 'chrome';
          const evalRes = evaluatePolicyDesktop(snap.policy, {
            ...runtimePolicyInput(
              snap,
              this.sync.serverOnline,
              this.enforcer.isGraceActive(),
              this.getGoalExpectationAllowances?.() ?? null,
            ),
            processName: browser,
            url: body?.url,
            browserConnected: this.isBrowserConnected(identifiedBrowser),
            isSubFrame: Boolean(body?.isSubFrame),
          });

          if (!body?.probe && (evalRes.verdict === 'SHIELD' || evalRes.verdict === 'CURFEW')) {
            const privacyOn = this.sync.isPrivacyMode();
            const host = privacyOn
              ? extractRegistrableHost(body?.url) || 'site'
              : extractHostname(body?.url) || String(body?.url || 'site');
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
              agentName: snap.agentBrain?.localGuardian ? 'Guardian' : snap.agentName || snap.policy.agentName,
              agentMessage: snap.policy.message,
              graceRemaining: snap.agentBrain?.localGuardian ? 0 : Math.max(0, snap.policy.gracePerDay - snap.policy.graceUsedToday),
              graceMinutes: snap.policy.graceMinutes,
              theme: this.theme,
            },
            origin,
          );
          return;
        }

        if (req.method === 'POST' && pathname === '/v1/browser/action') {
          const body = await readBody(req);
          if (server !== this.server || !this.isAuthorizedRequest(req)) return sendJson(res, 403, { ok: false }, origin);
          this.markExtensionAlive(normalizeBrowserName(body?.browser));
          const action = body?.action;
          const targetUrl = String(body?.url || '');
          const privacyOn = this.sync.isPrivacyMode();
          const host = privacyOn
            ? extractRegistrableHost(targetUrl) || '这个网页'
            : extractHostname(targetUrl) || targetUrl || '这个网页';

          if (action === 'negotiate') {
            const snap = this.sync.getSnapshot();
            if (snap?.agentBrain?.localGuardian) {
              // Never forward a URL path or widen a private subdomain to its parent.
              const domain = normalizeGuardianDomain(targetUrl);
              const eligible = guardianEligibleDomain(snap.policy, domain) &&
                (!privacyOn || domain === normalizeGuardianDomain(host));
              this.onOpenNegotiate('', eligible ? 'web:' + domain : undefined);
              sendJson(res, 200, { ok: true }, origin);
              return;
            }
            const browser = normalizeBrowserName(body?.browser) || undefined;
            this.onOpenNegotiate(`我需要访问 ${host} 查点资料，大概用 15 分钟`, browser);
            sendJson(res, 200, { ok: true }, origin);
            return;
          }

          if (action === 'grace') {
            const snap = this.sync.getSnapshot();
            if (snap?.onboardingDone) {
              const ctx = runtimePolicyInput(snap, this.sync.serverOnline, this.enforcer.isGraceActive());
              const curfewHit =
                !ctx.curfewPass &&
                isCurfewActiveAt(snap.policy.curfew, ctx.minuteOfDay, ctx.dayOfWeek);
              if (curfewHit) {
                sendJson(
                  res,
                  200,
                  {
                    ok: false,
                    granted: false,
                    reason: 'curfew_active',
                    graceRemaining: snap.agentBrain?.localGuardian ? 0 : Math.max(0, snap.policy.gracePerDay - snap.policy.graceUsedToday),
                  },
                  origin,
                );
                return;
              }
            }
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
        const msg = err instanceof Error ? err.message : 'Error';
        const status =
          err instanceof SyntaxError || err instanceof TypeError || msg === 'Body too large'
            ? msg === 'Body too large'
              ? 413
              : 400
            : 500;
        sendJson(res, status, { ok: false, error: msg }, origin);
      }
    });

    this.bindError = '';
    this.server = server;
    return new Promise<void>((resolve) => {
      let retries = 0;
      let dynamicRetries = 0;
      const listen = () => {
        if (this.server !== server) return;
        server.once('error', onError);
        server.listen(port, '127.0.0.1', onListening);
      };
      const onListening = () => {
        server.off('error', onError);
        if (this.server !== server) {
          server.close();
          resolve();
          return;
        }
        const addr = server.address();
        const actual = typeof addr === 'object' && addr ? addr.port : 0;
        if (port === 0 && (actual < 1024 || RESTRICTED_DYNAMIC_PORTS.has(actual))) {
          if (dynamicRetries < 8) {
            dynamicRetries++;
            server.close(() => {
              if (this.server === server) listen();
              else resolve();
            });
            server.closeAllConnections?.();
            return;
          }
          this.bindError = 'No Fetch-compatible dynamic HTTP port available';
          this.server = null;
          server.close();
          server.closeAllConnections?.();
          resolve();
          return;
        }
        this.bindError = '';
        if (retries) this.onStatusChange();
        resolve();
      };
      const onError = (err: NodeJS.ErrnoException) => {
        server.off('listening', onListening);
        if (this.server === server) {
          this.bindError = err.message || 'Failed to bind browser bridge port';
          if (err.code === 'EADDRINUSE' && retries < 8) {
            this.retryTimer = setTimeout(listen, Math.min(500 * 2 ** retries++, 5000));
          } else {
            this.server = null;
          }
        }
        // Don't stall desktop startup while an old instance releases the fixed port.
        resolve();
      };
      listen();
    });
  }

  public getPort(): number {
    const addr = this.server?.address();
    return typeof addr === 'object' && addr ? addr.port : 0;
  }

  public stop(): void {
    clearTimeout(this.retryTimer);
    this.browserSeen.clear();
    this.lastExtensionSeenAt = 0;
    for (const finish of this.managerRequests.values()) finish(false);
    if (this.server) {
      try {
        this.server.close();
        this.server.closeAllConnections?.();
      } catch {
        // ignore
      }
      this.server = null;
    }
  }
}
