import { useEffect, useRef } from 'react';
import type { CompanionStatus } from '../types';
import { inTour } from './tourFrame';

type Request = {
  id: string; peerId: string; action: string; fingerprint: string;
  lease: string; expires: number; [key:string]: unknown;
};
type Manage = (input: unknown) => Promise<CompanionStatus>;
type Run = (request: Request, authorized: () => boolean, recheck: () => Promise<boolean>) => Promise<Record<string,unknown>>;

export async function deliverAssistantRequest(request: Request, manage: Manage, run: Run, active: () => boolean) {
  const {id,peerId,lease,expires} = request;
  const valid = () => active() && Date.now() < expires;
  const recheck = async () => {
    if (!valid()) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const checked = await Promise.race([
        manage({action:'assistant_check',id,peerId,lease}),
        new Promise<null>(resolve => {
          timer = setTimeout(() => resolve(null), Math.min(5000,expires-Date.now()));
        }),
      ]);
      if (!checked) throw Error('LEASE_TIMEOUT');
      return valid() && (checked as {confirmed?:boolean}).confirmed === true;
    } finally { clearTimeout(timer); }
  };
  if (!await recheck()) return;
  const reply: Record<string,unknown> = {action:'assistant_finish',id,peerId,lease};
  try {
    reply.result = await run(request,valid,recheck);
  } catch (error) {
    const code = error instanceof Error ? error.message : '';
    if (code==='REVISION_CONFLICT' && error instanceof Error && 'currentRevision' in error && 'revisionField' in error) {
      reply.currentRevision = error.currentRevision;
      if ('rootId' in error) reply.rootId = error.rootId;
      reply.revisionField = error.revisionField;
      if ('latestSnapshot' in error && error.latestSnapshot && typeof error.latestSnapshot === 'object' && !Array.isArray(error.latestSnapshot)) {
        reply.latestSnapshot = error.latestSnapshot;
      }
    }
    reply.error = /^[A-Z_]{2,80}$/.test(code) ? code : 'DESKTOP_REJECTED';
  }
  if (valid()) await manage(reply);
}

export function useAssistantDelivery(peers: CompanionStatus | undefined, manage: Manage | undefined, run: Run) {
  const request = (peers as {assistantRequest?:Request} | undefined)?.assistantRequest;
  const runner = useRef(run);
  useEffect(() => { runner.current = run; },[run]);
  const lease = request?.lease;
  useEffect(() => {
    if (inTour || !manage || !request || !lease) return;
    let stopped = false;
    let timer: number | undefined;
    const attempt = async () => {
      try {
        await deliverAssistantRequest(request,manage,runner.current,()=>!stopped);
      } catch {
        if (!stopped && Date.now()+5000 < request.expires) timer = window.setTimeout(attempt,5000);
      }
    };
    void attempt();
    return () => { stopped=true; window.clearTimeout(timer); };
    // Repeated snapshots of the same lease must not interrupt a running transaction.
  },[lease,manage]);
}
