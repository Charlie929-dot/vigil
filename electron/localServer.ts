import { acquireDirectory } from '../server/directory-lease';
import crypto from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import { serveOrigin } from '../server/serve-origin';
import {
  DEFAULT_SERVER_PORT,
  GUARDIAN_DAILY_DEFAULT_MINUTES,
  GUARDIAN_DAILY_MAX_MINUTES,
  GUARDIAN_DAILY_UNLIMITED,
} from '../server/limits.js';
import type { LocalGuardianConfig } from './sharedTypes';

export const DEFAULT_LOCAL_GUARDIAN_CONFIG: LocalGuardianConfig = {
  enabled: false,
  dailyMinutes: GUARDIAN_DAILY_DEFAULT_MINUTES,
  backgroundService: false,
  companionEnabled: false,
  companionPort: 47829,
};

const validDailyMinutes = (n: number) =>
  Number.isInteger(n) && (n === GUARDIAN_DAILY_UNLIMITED || (n >= 1 && n <= GUARDIAN_DAILY_MAX_MINUTES));

export function validateLocalGuardianConfig(input: LocalGuardianConfig): LocalGuardianConfig {
  const enabled = Boolean(input?.enabled);
  const dailyMinutes = Number(input?.dailyMinutes ?? DEFAULT_LOCAL_GUARDIAN_CONFIG.dailyMinutes);
  const backgroundService = Boolean(input?.backgroundService);
  const companionEnabled = Boolean(input?.companionEnabled);
  const companionPort = Number(input?.companionPort ?? DEFAULT_LOCAL_GUARDIAN_CONFIG.companionPort);
  if (enabled && !validDailyMinutes(dailyMinutes)) {
    throw new Error(`每日额外额度必须为 0（不限）或 1–${GUARDIAN_DAILY_MAX_MINUTES} 的整数分钟`);
  }
  if (enabled && (!Number.isInteger(companionPort) || companionPort < 1 || companionPort > 65535)) {
    throw new Error('Companion 监听端口必须为 1–65535 的整数');
  }
  return {
    enabled,
    dailyMinutes: validDailyMinutes(dailyMinutes)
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
    const daily = Number(raw.dailyMinutes);
    const port = Number(raw.companionPort);
    return {
      enabled: raw.enabled === true,
      dailyMinutes: validDailyMinutes(daily) ? daily : DEFAULT_LOCAL_GUARDIAN_CONFIG.dailyMinutes,
      backgroundService: raw.backgroundService === true,
      companionEnabled: typeof raw.companionEnabled === 'boolean'
        ? raw.companionEnabled
        : Boolean(raw.companionPort || raw.companionToken || raw.tailscaleServeUrl),
      ...(typeof raw.tailscaleServeUrl === 'string' ? { tailscaleServeUrl: raw.tailscaleServeUrl } : {}),
      companionPort: Number.isInteger(port) && port >= 1 && port <= 65535 ? port : DEFAULT_LOCAL_GUARDIAN_CONFIG.companionPort,
    };
  } catch {
    return structuredClone(DEFAULT_LOCAL_GUARDIAN_CONFIG);
  }
}

export function writeLocalGuardianConfigToFile(filePath: string, input: LocalGuardianConfig): LocalGuardianConfig {
  const normalized = validateLocalGuardianConfig(input);
  const merged: Record<string, unknown> = {
    enabled: normalized.enabled,
    dailyMinutes: normalized.dailyMinutes,
    backgroundService: normalized.backgroundService,
    companionEnabled: normalized.companionEnabled,
    companionPort: normalized.companionPort,
  };
  if (normalized.tailscaleServeUrl !== undefined) merged.tailscaleServeUrl = normalized.tailscaleServeUrl || undefined;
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

export class LocalServerManager {
  private child: ChildProcess | null = null;
  private startPromise: Promise<{ url: string; pairingCode?: string }> | null = null;
  constructor(private readonly port = DEFAULT_SERVER_PORT) {}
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
    const existing = await this.probeHealth();
    if (existing.ok && existing.background !== independent) {
      throw new Error('运行中的服务模式已变更，请先安全停止旧服务再重开');
    }
    if (existing.ok && existing.localTrial && this.getAdminTokenFromDisk()) {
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
