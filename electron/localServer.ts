import { acquireDirectory } from '../server/directory-lease';
import crypto from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import type { StoredLlmConfig } from './sharedTypes';
import { isLoopbackHttpUrl } from './securityHelpers';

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

  private async probeHealth(): Promise<{ ok: boolean; service?: string; localTrial?: boolean; localGuardian?: boolean; background?: boolean }> {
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
    if (health.localGuardian) return { ok: false, error: "本地审批模式不加载聊天配置" };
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

  private readGuardianConfig(): { enabled?: boolean; backgroundService?: boolean } | null {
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

    const child = spawn(process.execPath, [entry], {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        VIGIL_HOST: '127.0.0.1',
        VIGIL_PORT: String(this.port),
        VIGIL_DATA_DIR: dataDir,
        VIGIL_LOCAL_TRIAL: '1',
        VIGIL_QUIET_TOKENS: '1',
        VIGIL_REQUIRE_BACKGROUND: independent ? '1' : '0',
        ...this.buildLlmEnvOverrides(llm),
      },
      detached: independent,
      stdio: 'ignore',
      windowsHide: true,
    });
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
