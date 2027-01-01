import { useCallback, useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import type { Desk } from '../../engine/guardianDesk';
import { ruleChanges, rulePatch } from '../../engine/ruleChanges';
import { ruleSignPrompt } from '../RuleInbox';
import type { DesktopRuntimeStatus, PolicyConfig } from '../../types';
import { getDirtyCategories } from './rulesModel';
import type { RulesDraft } from './rulesModel';

export interface UsePolicyDraftOptions {
  live: PolicyConfig;
  policyDigest?: string;
  isRemoteManaged: boolean;
  localGuardian?: boolean;
  runtime: DesktopRuntimeStatus;
  ruleDesk?: Desk;
  onUpdateConfig: (next: PolicyConfig, auditTitle: string, auditDetail: string) => Promise<void>;
  onCopyText: (text: string) => Promise<void>;
  pageRoot: RefObject<HTMLDivElement | null>;
  onCommitted?: () => void;
  onReset?: () => void;
}

export function usePolicyDraft(options: UsePolicyDraftOptions) {
  const {
    live,
    policyDigest,
    isRemoteManaged,
    localGuardian,
    runtime,
    ruleDesk,
    onUpdateConfig: sign,
    onCopyText,
    pageRoot,
    onCommitted,
    onReset,
  } = options;

  const [draft, setDraftState] = useState<RulesDraft>();
  const draftRef = useRef(draft);
  const [review, setReview] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [chosenPeer, selectPeer] = useState('');
  const [signed, setSigned] = useState(false);
  const [autoCopiedProposal, setAutoCopiedProposal] = useState('');
  const [invalid, setInvalid] = useState<{ field: string; message: string }>();

  const collaborators =
    ruleDesk?.data?.rulePartners ?? ruleDesk?.peers?.active.filter((p) => p.rules) ?? [];
  const signer =
    collaborators.find((p) => p.id === chosenPeer) ??
    (collaborators.length === 1 ? collaborators[0] : undefined);
  const waiting = ruleDesk?.data?.ruleProposals?.some(
    (p) => p.status === 'pending' && p.from === 'device' && p.peerId === signer?.id,
  );

  const reject = useCallback((field: string, message: string) => {
    setInvalid({ field, message });
  }, []);

  useEffect(() => {
    if (!signed) return;
    const timer = window.setTimeout(() => setSigned(false), 3200);
    return () => window.clearTimeout(timer);
  }, [signed]);

  const stale = Boolean(draft && (draft.digest !== policyDigest || isRemoteManaged));
  const config = !stale && draft ? draft.steps[draft.steps.length - 1] : live;
  const changes = draft && !stale ? ruleChanges(draft.base, config) : [];
  const dirtyCategories: [boolean, boolean, boolean] =
    draft && !stale ? getDirtyCategories(draft.base, config) : [false, false, false];
  const canSign = Boolean(runtime.signatureValid && policyDigest && !stale && !saving && changes.length);

  const configRef = useRef(config);
  configRef.current = config;

  const syncDraft = useCallback(
    (next: RulesDraft | undefined) => {
      draftRef.current = next;
      const nextStale = Boolean(next && (next.digest !== policyDigest || isRemoteManaged));
      configRef.current = !nextStale && next ? next.steps[next.steps.length - 1] : live;
      setDraftState(next);
    },
    [isRemoteManaged, live, policyDigest],
  );

  const resetDraft = useCallback(() => {
    setInvalid(undefined);
    syncDraft(undefined);
    setReview(false);
    setError('');
    onReset?.();
  }, [onReset, syncDraft]);

  const undoStep = useCallback(() => {
    const current = draftRef.current;
    if (!current || current.steps.length <= 1) {
      resetDraft();
      return;
    }
    syncDraft({ ...current, steps: current.steps.slice(0, -1) });
    setError('');
  }, [resetDraft, syncDraft]);

  const stage = useCallback(
    (next: PolicyConfig) => {
      const currentDraft = draftRef.current;
      const currentStale = Boolean(
        currentDraft && (currentDraft.digest !== policyDigest || isRemoteManaged),
      );
      if (saving || currentStale || isRemoteManaged) return;
      setInvalid(undefined);
      setSigned(false);
      const base = currentDraft?.base ?? live;
      if (!ruleChanges(base, next).length) {
        setInvalid(undefined);
        syncDraft(undefined);
        setReview(false);
        setError('');
        return;
      }
      setError('');
      syncDraft({
        base,
        digest: policyDigest,
        steps: [...(currentDraft?.steps ?? []).slice(-49), next],
      });
    },
    [isRemoteManaged, live, policyDigest, saving, syncDraft],
  );
  const stageRef = useRef(stage);
  stageRef.current = stage;

  const restoreConfig = useCallback(
    (target: PolicyConfig) => {
      const currentDraft = draftRef.current;
      const currentStale = Boolean(
        currentDraft && (currentDraft.digest !== policyDigest || isRemoteManaged),
      );
      if (!currentDraft || currentStale) return;
      setInvalid(undefined);
      setError('');
      if (!ruleChanges(currentDraft.base, target).length) {
        syncDraft(undefined);
        setReview(false);
        return;
      }
      syncDraft({
        base: currentDraft.base,
        digest: policyDigest,
        steps: [...currentDraft.steps.slice(-49), target],
      });
    },
    [isRemoteManaged, policyDigest, syncDraft],
  );

  const applyExternalDraft = useCallback(
    (nextPolicy: PolicyConfig) => {
      syncDraft({
        base: live,
        digest: policyDigest,
        steps: [nextPolicy],
      });
    },
    [live, policyDigest, syncDraft],
  );

  const commit = useCallback(async () => {
    if (!canSign) return;
    setSaving(true);
    setError('');
    try {
      if (localGuardian) {
        if (!draft || !ruleDesk?.request || !signer || ruleDesk.busy || waiting) return;
        const input = {
          action: 'propose_rules',
          baseDigest: draft.digest,
          peerId: signer.id,
          patch: rulePatch(draft.base, config),
        };
        let proposalId = '';
        await ruleDesk.run(
          () => ruleDesk.request!(input),
          (result) => {
            const row = result.ruleProposals?.find(
              (r) => r.from === 'device' && r.peerId === signer.id && r.status === 'pending',
            );
            if (!row) {
              throw new Error('未确认提案状态，请刷新后核对。草稿已保留。');
            }
            proposalId = row.id;
            pageRoot.current?.scrollIntoView({ block: 'start', behavior: 'instant' });
            resetDraft();
            onCommitted?.();
          },
        );
        if (proposalId) {
          setAutoCopiedProposal('');
          await onCopyText(ruleSignPrompt(proposalId)).then(
            () => setAutoCopiedProposal(proposalId),
            () => undefined,
          );
        }
      } else {
        await sign(config, '守护规则已重新签名', changes.join(' · '));
        resetDraft();
        onCommitted?.();
        setSigned(true);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : '签名失败，请重试';
      setError(
        runtime.connectionMode === 'remote' && message.includes('远程数字家长托管')
          ? '当前规则受保护，草稿已保留。'
          : message,
      );
    } finally {
      setSaving(false);
    }
  }, [
    canSign,
    changes,
    config,
    draft,
    localGuardian,
    onCommitted,
    onCopyText,
    pageRoot,
    resetDraft,
    ruleDesk,
    runtime.connectionMode,
    sign,
    signer,
    waiting,
  ]);

  const success = signed && !draft && runtime.signatureValid && Boolean(policyDigest);
  const expanded = Boolean(review && !stale && draft);

  return {
    draft,
    setDraft: syncDraft,
    config,
    configRef,
    stale,
    changes,
    dirtyCategories,
    canSign,
    review,
    setReview,
    expanded,
    saving,
    error,
    setError,
    signed,
    success,
    autoCopiedProposal,
    invalid,
    setInvalid,
    reject,
    collaborators,
    signer,
    waiting,
    chosenPeer,
    selectPeer,
    stage,
    stageRef,
    restoreConfig,
    resetDraft,
    undoStep,
    applyExternalDraft,
    commit,
  };
}

export type PolicyDraftController = ReturnType<typeof usePolicyDraft>;
