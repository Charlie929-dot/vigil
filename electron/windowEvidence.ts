import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { isValidGrantApp, normalizeProcessName } from '../server/policy';
import type { VisibleWindowInfo } from './sharedTypes';

export interface Application {
  id: string;
  action: 'submit';
  app: string;
  minutes: number;
  reason: string;
}
type Model = { model: string; url: string; cloud?: boolean };
type Prepared = {
  handle: string;
  application: Application;
  evidence: Model & { id: string; app: string; png: string; expires: number };
};

export function validateSelection(input: Application, apps: string[], windows: VisibleWindowInfo[], hwnd: number, pid: number) {
  if (input?.action !== 'submit' || typeof input.id !== 'string' || !/^[a-zA-Z0-9_-]{4,80}$/.test(input.id) ||
      !Number.isInteger(input.minutes) || input.minutes < 1 || input.minutes > 60 ||
      typeof input.reason !== 'string' || !input.reason.trim() || [...input.reason].length > 200 ||
      typeof input.app !== 'string' || !isValidGrantApp(input.app) ||
      !apps.some(app => normalizeProcessName(app) === input.app) ||
      !Number.isSafeInteger(hwnd) || !hwnd || !Number.isSafeInteger(pid) || pid <= 0 ||
      !windows.some(w => w.hwnd === hwnd && w.pid === pid && w.process === input.app)) {
    throw new Error('请重新选择当前受限应用的可见窗口');
  }
}

export function decodeFrame(frame: Buffer) {
  if (frame.length < 12) throw new Error('窗口预览为空');
  const width = frame.readUInt32LE(0);
  const height = frame.readUInt32LE(4);
  if (!width || !height || width > 384 || height > 384 || frame.length !== 8 + width * height * 4) {
    throw new Error('窗口预览格式无效');
  }
  return { width, height, pixels: frame.subarray(8) };
}

export function captureWindow(exe: string, hwnd: number, pid: number, app: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(exe, ['--guardian-window', String(hwnd), String(pid), app],
      { encoding: 'buffer', timeout: 45000, windowsHide: true, maxBuffer: 8 + 384 * 384 * 4 },
      (error, frame) => {
        // Never forward child diagnostics or raw output to logs, IPC errors or a file.
        if (error) reject(new Error('已取消或无法获取指定窗口，可继续无图申请'));
        else resolve(frame);
      });
  });
}

export class EvidencePreview {
  private current?: Prepared;
  private timer?: NodeJS.Timeout;

  discard(handle?: string) {
    if (handle && this.current?.handle !== handle) return;
    clearTimeout(this.timer);
    this.current = undefined;
  }

  prepare(application: Application, vision: Model, png: Buffer) {
    this.discard();
    if (!png.length || png.length > 512000) throw new Error('截图大小超限');
    const expires = Date.now() + 60000;
    const handle = randomUUID();
    const evidence = { url: vision.url, model: vision.model, cloud: vision.cloud === true, id: application.id, app: application.app,
      expires, png: png.toString('base64') };
    this.current = { application: { ...application }, evidence, handle };
    this.timer = setTimeout(() => this.discard(handle), 60000);
    this.timer.unref();
    return { handle, expires, destination: { ...vision }, src: 'data:image/png;base64,' + evidence.png };
  }

  take(handle: string) {
    const value = this.current;
    if (!value || value.handle !== handle || value.evidence.expires <= Date.now()) throw new Error('预览已过期');
    this.discard();
    return value;
  }
}
