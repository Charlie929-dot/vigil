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

  private async probeHealth(): Promise<{ ok: boolean; service?: string; localTrial?: boolean }> {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 900);
    try {
      const res = await fetch(`${this.getServerUrl()}/health`, { signal: ctrl.signal });
      if (!res.ok) return { ok: false };
      const json = (await res.json()) as { ok?: boolean; service?: string; localTrial?: boolean };
      return {
        ok: Boolean(json?.ok && json?.service === 'vigil-digital-parent'),
        service: json?.service,
        localTrial: Boolean(json?.localTrial),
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

  private async doEnsureStarted(): Promise<{ url: string; pairingCode?: string }> {
    const llm = this.llmConfigProvider ? this.llmConfigProvider() : null;
    const existing = await this.probeHealth();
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
        ...this.buildLlmEnvOverrides(llm),
      },
      stdio: 'ignore',
      windowsHide: true,
    });
    this.child = child;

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
      if (exited) {
        throw new Error(
          spawnErrMessage
            ? `本机守护服务启动失败：${spawnErrMessage}`
            : '本机守护服务异常退出（端口可能已被占用）',
        );
      }
      if (await this.isHealthy()) {
        if (llm) {
          for (let attempt = 0; attempt < 5; attempt++) {
            const pushed = await this.pushLlmConfigLive(llm).catch(() => ({ ok: false }));
            if (pushed.ok) break;
            if (this.getAdminTokenFromDisk()) break;
            await new Promise((r) => setTimeout(r, 120));
          }
        }
        return { url: this.getServerUrl(), pairingCode: this.getPairingCodeFromDisk() };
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

  public async wipeData(): Promise<void> {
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
    }
    try {
      const dir = this.getDataDir();
      if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    } catch {
      // ignore cleanup error
    }
  }
}
