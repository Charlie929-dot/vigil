import { acquireDirectory } from '../server/directory-lease';
import crypto from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { app, safeStorage } from 'electron';
import type { SafeStorageLike } from './trustStore';
import { cloudEndpoint, validCloudKey, serveOrigin } from '../server/guardian-endpoint';
import type { LocalGuardianConfig, LocalModelCandidate, StoredLlmConfig } from './sharedTypes';
import { isLoopbackHttpUrl } from './securityHelpers';

export const DEFAULT_LOCAL_GUARDIAN_CONFIG: LocalGuardianConfig = {
  enabled: false,
  url: 'http://127.0.0.1:11434/v1/chat/completions',
  model: '',
  dailyMinutes: 30,
  backgroundService: false,
  companionEnabled: false,
  companionPort: 47829,
  windowEvidence: {
    enabled: false,
    url: 'http://127.0.0.1:11434/v1/chat/completions',
    model: '',
  },
};

function isValidLoopbackModelUrl(raw: string, strictNoQueryHash = false): boolean {
  try {
    const u = new URL(String(raw || '').trim());
    if (u.protocol !== 'http:' || u.hostname !== '127.0.0.1' || !u.port) return false;
    if (u.username || u.password) return false;
    if (strictNoQueryHash && (u.search || u.hash)) return false;
    return u.origin === `http://127.0.0.1:${u.port}`;
  } catch {
    return false;
  }
}

export function validateLocalGuardianConfig(input: LocalGuardianConfig): LocalGuardianConfig {
  const enabled = Boolean(input?.enabled);
  const cloud = input?.inference === 'cloud' && enabled;
  if (enabled && input.inference && !cloud && input.inference !== 'local') throw new Error('未知审批方式');
  let url = String(input?.url ?? DEFAULT_LOCAL_GUARDIAN_CONFIG.url).trim();
  const model = String(input?.model ?? '').trim();
  const dailyMinutes = Number(input?.dailyMinutes ?? DEFAULT_LOCAL_GUARDIAN_CONFIG.dailyMinutes);
  const backgroundService = Boolean(input?.backgroundService);
  const companionEnabled = Boolean(input?.companionEnabled);
  const companionPort = Number(input?.companionPort ?? DEFAULT_LOCAL_GUARDIAN_CONFIG.companionPort);
  const we = input?.windowEvidence || DEFAULT_LOCAL_GUARDIAN_CONFIG.windowEvidence;
  const weEnabled = enabled && we.enabled === true;
  const sharedVision = weEnabled && we.useApprovalModel === true;
  const weUrl = String(we.url ?? DEFAULT_LOCAL_GUARDIAN_CONFIG.windowEvidence.url).trim();
  const weModel = String(we.model ?? '').trim();

  if (enabled) {
    if (cloud) {
      url = cloudEndpoint(url);
      if (input.cloudKey && !validCloudKey(input.cloudKey)) throw new Error('请检查云端审批 API Key');
    } else if (!isValidLoopbackModelUrl(url, false)) {
      throw new Error('本机模型地址必须为 http://127.0.0.1:<端口>/... 且不能包含账号密码');
    }
    if (!model || [...model].length > 200) {
      throw new Error('请填写有效的审批模型名称（1–200 字）');
    }
    if (!Number.isInteger(dailyMinutes) || dailyMinutes < 1 || dailyMinutes > 60) {
      throw new Error('每日额外额度必须为 1–60 的整数分钟');
    }
    if (!Number.isInteger(companionPort) || companionPort < 1 || companionPort > 65535) {
      throw new Error('Companion 监听端口必须为 1–65535 的整数');
    }
    if (weEnabled) {
      if (sharedVision && !cloud && !isValidLoopbackModelUrl(url, true))
        throw new Error('附图审核的本机接口不能包含查询参数或锚点');
      if (!sharedVision && !isValidLoopbackModelUrl(weUrl, true)) {
        throw new Error('单窗口视觉证据模型地址必须为 http://127.0.0.1:<端口>/... 且不能包含查询参数或锚点');
      }
      if (!sharedVision && (!weModel || [...weModel].length > 200)) {
        throw new Error('启用单窗口视觉证据时请填写有效的视觉模型名称（1–200 字）');
      }
    }
  }

  return {
    enabled,
    ...(cloud ? { inference: 'cloud' as const, hasCloudKey: true } : {}),
    url: !enabled && input.inference === 'cloud' ? DEFAULT_LOCAL_GUARDIAN_CONFIG.url : url || DEFAULT_LOCAL_GUARDIAN_CONFIG.url,
    model,
    dailyMinutes: Number.isInteger(dailyMinutes) && dailyMinutes >= 1 && dailyMinutes <= 60
      ? dailyMinutes
      : DEFAULT_LOCAL_GUARDIAN_CONFIG.dailyMinutes,
    backgroundService,
    companionEnabled,
    ...(input.tailscaleServeUrl !== undefined
      ? { tailscaleServeUrl: input.tailscaleServeUrl === '' ? '' : serveOrigin(input.tailscaleServeUrl) }
      : {}),
    companionPort: Number.isInteger(companionPort) && companionPort >= 1 && companionPort <= 65535
      ? companionPort
      : DEFAULT_LOCAL_GUARDIAN_CONFIG.companionPort,
    windowEvidence: {
      enabled: weEnabled,
      ...(sharedVision ? { useApprovalModel: true } : {}),
      url: sharedVision ? url : weUrl || DEFAULT_LOCAL_GUARDIAN_CONFIG.windowEvidence.url,
      model: sharedVision ? model : weModel,
    },
  };
}

export function readLocalGuardianConfigFromFile(filePath: string): LocalGuardianConfig {
  if (!fs.existsSync(filePath)) {
    return structuredClone(DEFAULT_LOCAL_GUARDIAN_CONFIG);
  }
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return structuredClone(DEFAULT_LOCAL_GUARDIAN_CONFIG);
    }
    const we = raw.windowEvidence && typeof raw.windowEvidence === 'object' ? raw.windowEvidence : {};
    const daily = Number(raw.dailyMinutes);
    const port = Number(raw.companionPort);
    return {
      enabled: raw.enabled === true,
      ...(raw.inference === 'cloud' ? { inference: 'cloud' as const, hasCloudKey: !!raw.encryptedGuardianKey } : {}),
      url: typeof raw.url === 'string' && raw.url.trim() ? raw.url.trim() : DEFAULT_LOCAL_GUARDIAN_CONFIG.url,
      model: typeof raw.model === 'string' ? raw.model.trim() : '',
      dailyMinutes: Number.isInteger(daily) && daily >= 1 && daily <= 60 ? daily : DEFAULT_LOCAL_GUARDIAN_CONFIG.dailyMinutes,
      backgroundService: raw.backgroundService === true,
      companionEnabled: typeof raw.companionEnabled === 'boolean'
        ? raw.companionEnabled
        : Boolean(raw.companionPort || raw.companionToken || raw.tailscaleServeUrl),
      ...(typeof raw.tailscaleServeUrl === 'string' ? { tailscaleServeUrl: raw.tailscaleServeUrl } : {}),
      companionPort: Number.isInteger(port) && port >= 1 && port <= 65535 ? port : DEFAULT_LOCAL_GUARDIAN_CONFIG.companionPort,
      windowEvidence: {
        enabled: we.enabled === true,
        ...(we.useApprovalModel === true ? { useApprovalModel: true } : {}),
        url: typeof we.url === 'string' && we.url.trim() ? we.url.trim() : DEFAULT_LOCAL_GUARDIAN_CONFIG.windowEvidence.url,
        model: typeof we.model === 'string' ? we.model.trim() : '',
      },
    };
  } catch {
    return structuredClone(DEFAULT_LOCAL_GUARDIAN_CONFIG);
  }
}

type CloudCredential = { url: string; key: string };

function protectedStorage(storage: SafeStorageLike) {
  if (!storage?.isEncryptionAvailable() ||
      (storage === safeStorage && process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')) {
    throw new Error('系统安全存储不可用，未保存云端审批凭证');
  }
  return storage;
}

export function unlockGuardianCredential(raw: Record<string, unknown>, storage: SafeStorageLike = safeStorage): CloudCredential {
  try {
    const value = JSON.parse(protectedStorage(storage).decryptString(Buffer.from(String(raw.encryptedGuardianKey), 'base64')));
    if (value.url === cloudEndpoint(raw.url) && validCloudKey(value.key)) return { url: value.url, key: value.key };
  } catch { /* Do not put secret-bearing data in IPC errors. */ }
  throw new Error('审批接口已变更或凭证不可用，请重新输入云端审批 API Key');
}

export function writeLocalGuardianConfigToFile(filePath: string, input: LocalGuardianConfig, storage: SafeStorageLike = safeStorage): LocalGuardianConfig {
  const normalized = validateLocalGuardianConfig(input);
  let existing: Record<string, unknown> = {};
  if (fs.existsSync(filePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>;
      }
    } catch {
      existing = {};
    }
  }
  const merged: Record<string, unknown> = {
    ...existing,
    enabled: normalized.enabled,
    url: normalized.url,
    model: normalized.model,
    dailyMinutes: normalized.dailyMinutes,
    backgroundService: normalized.backgroundService,
    companionEnabled: normalized.companionEnabled,
    companionPort: normalized.companionPort,
    windowEvidence: {
      ...(existing.windowEvidence && typeof existing.windowEvidence === 'object'
        ? (existing.windowEvidence as Record<string, unknown>)
        : {}),
      enabled: normalized.windowEvidence.enabled,
      useApprovalModel: normalized.windowEvidence.useApprovalModel,
      url: normalized.windowEvidence.url,
      model: normalized.windowEvidence.model,
    },
  };
  if (normalized.tailscaleServeUrl !== undefined) merged.tailscaleServeUrl = normalized.tailscaleServeUrl || undefined;
  delete merged.cloudKey;
  delete merged.hasCloudKey;
  if (normalized.inference === 'cloud') {
    merged.inference = 'cloud';
    if (input.cloudKey) {
      const payload = JSON.stringify({ url: normalized.url, key: input.cloudKey });
      merged.encryptedGuardianKey = protectedStorage(storage).encryptString(payload).toString('base64');
    } else {
      unlockGuardianCredential(merged, storage);
    }
  } else {
    delete merged.inference;
    delete merged.encryptedGuardianKey;
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(merged, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } catch {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // ignore
    }
    fs.writeFileSync(filePath, JSON.stringify(merged, null, 2) + '\n', { mode: 0o600 });
  }
  return readLocalGuardianConfigFromFile(filePath);
}

const LOCAL_MODEL_ENDPOINTS = [
  { provider: 'Ollama', origin: 'http://127.0.0.1:11434' },
  { provider: 'LM Studio', origin: 'http://127.0.0.1:1234' },
  { provider: 'llama.cpp', origin: 'http://127.0.0.1:8080' },
] as const;

export async function probeLocalModelEndpoints(
  fetchImpl: typeof fetch = fetch,
): Promise<LocalModelCandidate[]> {
  const results = await Promise.all(
    LOCAL_MODEL_ENDPOINTS.map(async ({ provider, origin }): Promise<LocalModelCandidate | null> => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 1500);
      try {
        const res = await fetchImpl(`${origin}/v1/models`, {
          redirect: 'error',
          signal: ctrl.signal,
        });
        if (!res.ok) return null;
        const json = (await res.json()) as {
          data?: Array<{ id?: string }>;
          models?: Array<{ id?: string; name?: string }>;
        };
        const list = Array.isArray(json?.data)
          ? json.data.map((m) => String(m?.id || '').trim()).filter(Boolean)
          : Array.isArray(json?.models)
            ? json.models.map((m) => String(m?.id || m?.name || '').trim()).filter(Boolean)
            : [];
        return {
          provider,
          url: `${origin}/v1/chat/completions`,
          models: Array.from(new Set(list)),
        };
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
      }
    }),
  );
  return results.filter((item): item is LocalModelCandidate => item !== null);
}

export class LocalServerManager {
  private child: ChildProcess | null = null;
  private startPromise: Promise<{ url: string; pairingCode?: string }> | null = null;
  private port = 47820;
  private llmConfigProvider: (() => StoredLlmConfig | null) | null = null;

  public setLlmConfigProvider(provider: () => StoredLlmConfig | null): void {
    this.llmConfigProvider = provider;
  }

  public getDataDir(): string {
    return path.join(app.getPath('userData'), 'local-server');
  }

  public getServerUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  public getPairingCodeFromDisk(): string | undefined {
    try {
      const statePath = path.join(this.getDataDir(), 'state.json');
      if (!fs.existsSync(statePath)) return undefined;
      const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      return raw?.pairing?.code;
    } catch {
      return undefined;
    }
  }

  public getAdminTokenFromDisk(): string | undefined {
    try {
      const statePath = path.join(this.getDataDir(), 'state.json');
      if (!fs.existsSync(statePath)) return undefined;
      const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      return raw?.adminToken;
    } catch {
      return undefined;
    }
  }

  private getServerEntry(): string {
    if (app.isPackaged) {
      return path.join(process.resourcesPath, 'server', 'index.mjs');
    }
    return path.join(app.getAppPath(), 'server', 'index.mjs');
  }

  private async probeHealth(): Promise<{ ok: boolean; service?: string; localTrial?: boolean; localGuardian?: boolean; background?: boolean; boot?: string }> {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 900);
    try {
      const challenge = crypto.randomUUID();
      const res = await fetch(`${this.getServerUrl()}/health?challenge=${challenge}`, {
        redirect: 'error', signal: ctrl.signal,
      });
      if (!res.ok) return { ok: false };
      const json = (await res.json()) as { runtime?: { proof: string; boot: string; background: boolean }; agentBrain?: { localGuardian?: boolean }; ok?: boolean; service?: string; localTrial?: boolean };
      const secret = this.getAdminTokenFromDisk();
      const runtime = json.runtime;
      if (!secret || !runtime || runtime.proof !== crypto.createHmac('sha256', secret)
        .update(`status:${challenge}:${runtime.boot}:${runtime.background}`).digest('hex')) return { ok: false };
      return {
        background: runtime.background,
        boot: runtime.boot,
        ok: Boolean(json?.ok && json?.service === 'vigil-digital-parent'),
        service: json?.service,
        localTrial: Boolean(json?.localTrial),
        localGuardian: json?.agentBrain?.localGuardian,
      };
    } catch {
      return { ok: false };
    } finally {
      clearTimeout(t);
    }
  }

  public async isHealthy(): Promise<boolean> {
    const health = await this.probeHealth();
    return health.ok;
  }

  private buildLlmEnvOverrides(llm: StoredLlmConfig | null): Record<string, string> {
    // Never pass plaintext VIGIL_LLM_API_KEY via OS process environment variables;
    // secrets are injected into server memory over loopback via pushLlmConfigLive().
    const hasCredentials = Boolean(
      llm && llm.mode === 'llm' && llm.baseUrl && (llm.apiKey || isLoopbackHttpUrl(llm.baseUrl)),
    );
    if (!llm || llm.mode !== 'llm') {
      return {
        VIGIL_LLM_BASE_URL: '',
        VIGIL_LLM_API_KEY: '',
        VIGIL_LLM_MODEL: '',
        VIGIL_LLM_PERSONA: '',
        VIGIL_LLM_NAME: '',
      };
    }
    return {
      VIGIL_LLM_BASE_URL: llm.baseUrl || '',
      VIGIL_LLM_API_KEY: '',
      VIGIL_LLM_MODEL: llm.model || '',
      VIGIL_LLM_PERSONA: llm.persona || 'clear',
      VIGIL_LLM_NAME: hasCredentials ? llm.guardianName || 'Vigil 助手' : '',
    };
  }

  public async pushLlmConfigLive(
    llm: StoredLlmConfig,
  ): Promise<{ ok: boolean; snapshot?: any; error?: string }> {
    const adminToken = this.getAdminTokenFromDisk();
    if (!adminToken) {
      return { ok: false, error: '本机服务尚未初始化管理员令牌' };
    }
    const health = await this.probeHealth();
    if (health.localGuardian) return { ok: false, error: "内部审批模式不加载聊天配置" };
    if (!health.ok) {
      return { ok: false, error: '本机服务未运行' };
    }

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    try {
      const isLlmMode = llm.mode === 'llm';
      const res = await fetch(`${this.getServerUrl()}/api/admin/llm/config`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          mode: llm.mode,
          enabled: isLlmMode,
          provider: llm.provider,
          baseUrl: llm.baseUrl,
          apiKey: isLlmMode ? llm.apiKey : '',
          clearApiKey: !isLlmMode || !llm.apiKey,
          model: llm.model,
          guardianName: llm.guardianName,
          persona: llm.persona,
        }),
        signal: ctrl.signal,
      });
      const data = (await res.json()) as { ok?: boolean; snapshot?: any; error?: string };
      if (!res.ok || !data?.ok) {
        return { ok: false, error: data?.error || `HTTP ${res.status}` };
      }
      return { ok: true, snapshot: data.snapshot };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : '注入本机服务失败' };
    } finally {
      clearTimeout(timer);
    }
  }

  public async ensureStarted(): Promise<{ url: string; pairingCode?: string }> {
    if (this.startPromise) {
      return this.startPromise;
    }
    this.startPromise = this.doEnsureStarted().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private readGuardianConfig(): Record<string, unknown> | null {
    const file = path.join(this.getDataDir(), 'guardian.json');
    if (!fs.existsSync(file)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as { enabled?: boolean; backgroundService?: boolean })
        : null;
    } catch {
      return null;
    }
  }

  private async doEnsureStarted(): Promise<{ url: string; pairingCode?: string }> {
    const config = this.readGuardianConfig();
    const independent = config?.enabled === true && config.backgroundService === true;
    const llm = config?.enabled ? null : this.llmConfigProvider?.() ?? null;
    const existing = await this.probeHealth();
    if (existing.ok && existing.background !== independent) {
      throw new Error('运行中的服务模式已变更，请先安全停止旧服务再重开');
    }
    if (existing.ok && existing.localTrial && this.getAdminTokenFromDisk()) {
      if (llm) {
        await this.pushLlmConfigLive(llm).catch(() => {});
      }
      return { url: this.getServerUrl(), pairingCode: this.getPairingCodeFromDisk() };
    }

    const entry = this.getServerEntry();
    const dataDir = this.getDataDir();
    fs.mkdirSync(dataDir, { recursive: true });

    let exited = false;
    let spawnErrMessage = '';

    const credential = config?.enabled && config.inference === 'cloud' ? unlockGuardianCredential(config) : null;
    const child = spawn(process.execPath, [entry], {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        VIGIL_HOST: '127.0.0.1',
        VIGIL_PORT: String(this.port),
        VIGIL_DATA_DIR: dataDir,
        VIGIL_LOCAL_TRIAL: '1',
        VIGIL_QUIET_TOKENS: '1',
        VIGIL_GUARDIAN_PIPE: credential ? '1' : '0',
        VIGIL_REQUIRE_BACKGROUND: independent ? '1' : '0',
        ...this.buildLlmEnvOverrides(llm),
      },
      detached: independent,
      stdio: [credential ? 'pipe' : 'ignore', 'ignore', 'ignore'],
      windowsHide: true,
    });
    if (credential && child.stdin) {
      child.stdin.on('error', () => { spawnErrMessage = '无法向守护服务传递审批凭证'; });
      child.stdin.end(JSON.stringify(credential));
    }
    // Detached services are not owned by this UI's quit handler.
    if (independent) child.unref();
    else this.child = child;

    child.on('error', (err) => {
      spawnErrMessage = err?.message || String(err);
      exited = true;
      if (this.child === child) this.child = null;
    });

    child.on('exit', () => {
      exited = true;
      if (this.child === child) this.child = null;
    });

    const deadline = Date.now() + 9000;
    while (Date.now() < deadline) {
      const health = await this.probeHealth();
      if (health.ok && health.localTrial && health.background === independent) {
        if (llm && !health.localGuardian) {
          for (let attempt = 0; attempt < 5; attempt++) {
            const pushed = await this.pushLlmConfigLive(llm).catch(() => ({ ok: false }));
            if (pushed.ok) break;
            await new Promise((r) => setTimeout(r, 120));
          }
        }
        return { url: this.getServerUrl(), pairingCode: this.getPairingCodeFromDisk() };
      }
      if (exited && (!independent || spawnErrMessage)) {
        throw new Error(
          spawnErrMessage
            ? `本机守护服务启动失败：${spawnErrMessage}`
            : '本机守护服务异常退出（端口可能已被占用）',
        );
      }
      await new Promise((r) => setTimeout(r, 150));
    }

    this.stop();
    throw new Error('本机守护服务启动超时');
  }

  public readLocalGuardianConfig(): LocalGuardianConfig {
    return readLocalGuardianConfigFromFile(path.join(this.getDataDir(), 'guardian.json'));
  }

  public async probeLocalModels(): Promise<LocalModelCandidate[]> {
    return probeLocalModelEndpoints();
  }

  public async stopAsync(): Promise<void> {
    const child = this.child;
    if (child && !child.killed) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 2500);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
        try {
          child.kill();
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
      if (this.child === child) {
        this.child = null;
      }
    } else {
      this.stop();
    }

    const health = await this.probeHealth();
    if (health.ok && health.background && health.boot) {
      const secret = this.getAdminTokenFromDisk();
      if (secret) {
        const stopToken = crypto.createHmac('sha256', secret).update(`stop:${health.boot}`).digest('hex');
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 3000);
        try {
          await fetch(`${this.getServerUrl()}/api/guardian/stop`, {
            method: 'POST',
            redirect: 'error',
            headers: { Authorization: `Bearer ${stopToken}` },
            signal: ctrl.signal,
          });
        } catch {
          // ignore if server closes connection immediately during shutdown
        } finally {
          clearTimeout(timer);
        }
      }
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        if (!(await this.probeHealth()).ok) break;
        await new Promise((r) => setTimeout(r, 150));
      }
    }
  }

  public async saveLocalGuardianConfig(config: LocalGuardianConfig): Promise<LocalGuardianConfig> {
    const file = path.join(this.getDataDir(), 'guardian.json');
    const hadPrev = fs.existsSync(file);
    const prevRaw = hadPrev ? fs.readFileSync(file, 'utf8') : null;
    const saved = writeLocalGuardianConfigToFile(file, config);
    try {
      await this.stopAsync();
      await this.ensureStarted();
      return saved;
    } catch (err) {
      try {
        if (hadPrev && prevRaw !== null) {
          fs.writeFileSync(file, prevRaw, { mode: 0o600 });
        } else if (fs.existsSync(file)) {
          fs.unlinkSync(file);
        }
        await this.ensureStarted().catch(() => {});
      } catch {
        // best-effort rollback
      }
      throw err;
    }
  }

  public stop(): void {
    if (this.child && !this.child.killed) {
      try {
        this.child.kill();
      } catch {
        // ignore
      }
      this.child = null;
    }
  }

  public async assertResetAllowed(): Promise<void> {
    const config = this.readGuardianConfig();
    if ((config?.enabled && config.backgroundService === true) || (await this.probeHealth()).background) {
      throw new Error('独立审批服务启用期间不可重置。请先停止服务并关闭独立模式。');
    }
  }

  public async wipeData(): Promise<void> {
    await this.assertResetAllowed();
    const child = this.child;
    if (child && !child.killed) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 2000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
        try {
          child.kill();
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
      if (this.child === child) {
        this.child = null;
      }
    } else {
      this.stop();
      const health = await this.probeHealth();
      if (health.ok) {
        throw new Error('仍有外部启动的本机守护服务正在运行，请先关闭该服务进程后再重置');
      }
    }
    const dir = this.getDataDir();
    let release: () => Promise<void>;
    try {
      release = await acquireDirectory(dir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EADDRINUSE') {
        throw new Error('本机守护服务目录正被其他进程占用，请先关闭正在运行的服务后再重置');
      }
      throw err;
    }
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } finally {
      await release();
    }
  }
}
