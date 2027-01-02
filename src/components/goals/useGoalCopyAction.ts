import { useCallback, useEffect, useRef, useState } from 'react';
import { COPY_SUCCESS_MS } from '../CopySuccess';
import { copyGoalText } from '../../engine/goalClipboard';
import {
  fetchGoalAttachmentsByNode,
  fetchGoalAttachmentsByRoot,
  type CopyField,
} from '../../engine/goalCopy';

type AttachmentFetcher = Parameters<typeof fetchGoalAttachmentsByRoot>[1];

const ATTACHMENT_ERROR = '附件读取失败，请检查文件后重试';
const CLIPBOARD_ERROR = '无法访问剪贴板，请检查权限';

export interface GoalCopyExecution {
  fields: CopyField[];
  rootIds?: string[];
  nodeTargets?: Array<{ goalId: string; nodeId: string }>;
  fetchAttachments?: AttachmentFetcher;
  buildText: (attachmentsByRoot?: Map<string, string[]>) => string;
  onSuccess?: () => void;
  onError?: (message: string) => void;
}

export async function runGoalCopyFlow(
  opts: GoalCopyExecution,
  isAlive: () => boolean,
  writeClipboard: (text: string) => Promise<void> = copyGoalText,
): Promise<{ ok: true } | { ok: false; aborted?: boolean; error?: string }> {
  let errMsg = ATTACHMENT_ERROR;
  try {
    let attachmentsByRoot: Map<string, string[]> | undefined;
    if (opts.fields.includes('附件名称和路径') && opts.fetchAttachments) {
      if (opts.nodeTargets?.length) {
        attachmentsByRoot = await fetchGoalAttachmentsByNode(
          opts.nodeTargets,
          opts.fetchAttachments,
          isAlive,
        );
      } else if (opts.rootIds?.length) {
        attachmentsByRoot = await fetchGoalAttachmentsByRoot(
          opts.rootIds,
          opts.fetchAttachments,
          isAlive,
        );
      }
      if (!isAlive()) return { ok: false, aborted: true };
    }
    const text = opts.buildText(attachmentsByRoot);
    errMsg = CLIPBOARD_ERROR;
    await writeClipboard(text);
    if (!isAlive()) return { ok: false, aborted: true };
    return { ok: true };
  } catch {
    if (!isAlive()) return { ok: false, aborted: true };
    return { ok: false, error: errMsg };
  }
}

export function useGoalCopyAction() {
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');
  const mountedRef = useRef(false);
  const busyRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => {
      if (mountedRef.current) setCopied(false);
    }, COPY_SUCCESS_MS);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const resetStatus = useCallback(() => {
    setError('');
    setCopied(false);
  }, []);

  const execute = useCallback(async (opts: GoalCopyExecution): Promise<boolean> => {
    if (busyRef.current) return false;
    busyRef.current = true;
    setBusy(true);
    setError('');
    setCopied(false);
    try {
      const outcome = await runGoalCopyFlow(opts, () => mountedRef.current);
      if (!mountedRef.current) return false;
      if (outcome.ok) {
        setCopied(true);
        opts.onSuccess?.();
        return true;
      }
      if (outcome.aborted) return false;
      const message = outcome.error ?? CLIPBOARD_ERROR;
      setError(message);
      opts.onError?.(message);
      return false;
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  }, []);

  return { busy, copied, error, resetStatus, execute };
}
