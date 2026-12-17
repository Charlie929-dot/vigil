import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import type { StoredLlmConfig } from './sharedTypes';

export class LocalServerManager {
  private child: ChildProcess | null = null;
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

  public async isHealthy(): Promise<boolean> {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 900);
      const res = await fetch(`${this.getServerUrl()}/health`, { signal: ctrl.signal });
      clearTimeout(t);
      if (!res.ok) return false;
      const json = (await res.json()) as { ok?: boolean };
      return Boolean(json?.ok);
    } catch {
      return false;
    }
  }

  private buildLlmEnvOverrides(llm: StoredLlmConfig | null): Record<string, string> {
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
      VIGIL_LLM_API_KEY: llm.apiKey || '',
      VIGIL_LLM_MODEL: llm.model || '',
      VIGIL_LLM_PERSONA: llm.persona || 'clear',
      VIGIL_LLM_NAME: llm.guardianName || 'Vigil 助手',
    };
  }

  public async pushLlmConfigLive(
    llm: StoredLlmConfig,
  ): Promise<{ ok: boolean; snapshot?: any; error?: string }> {
    const adminToken = this.getAdminTokenFromDisk();
    if (!adminToken) {
      return { ok: false, error: '本机服务尚未初始化管理员令牌' };
    }
    if (!(await this.isHealthy())) {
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
    const llm = this.llmConfigProvider ? this.llmConfigProvider() : null;
    const alreadyUp = await this.isHealthy();
    if (alreadyUp) {
      if (llm) {
        await this.pushLlmConfigLive(llm).catch(() => {});
      }
      return { url: this.getServerUrl(), pairingCode: this.getPairingCodeFromDisk() };
    }

    const entry = this.getServerEntry();
    const dataDir = this.getDataDir();
    fs.mkdirSync(dataDir, { recursive: true });

    this.child = spawn(process.execPath, [entry], {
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

    this.child.on('exit', () => {
      this.child = null;
    });

    const deadline = Date.now() + 9000;
    while (Date.now() < deadline) {
      if (await this.isHealthy()) {
        if (llm) {
          await this.pushLlmConfigLive(llm).catch(() => {});
        }
        return { url: this.getServerUrl(), pairingCode: this.getPairingCodeFromDisk() };
      }
      await new Promise((r) => setTimeout(r, 150));
    }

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

  public wipeData(): void {
    this.stop();
    try {
      const dir = this.getDataDir();
      if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    } catch {
      // ignore cleanup error
    }
  }
}
