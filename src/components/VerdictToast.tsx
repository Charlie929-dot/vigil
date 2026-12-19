import { AlertTriangle, CheckCircle2, Info, ShieldAlert } from 'lucide-react';
import type { VerdictToastItem } from '../types';

interface VerdictToastProps {
  toasts: VerdictToastItem[];
  onDismiss: (id: string) => void;
}

export function VerdictToast({ toasts, onDismiss }: VerdictToastProps) {
  const active = toasts[0];
  if (!active) return null;

  return (
    <div className="toast-pill-anchor" role="status" aria-live="polite">
      <button
        key={active.id}
        type="button"
        className={`verdict-pill tone-${active.tone}`}
        onClick={() => { active.undo?.(); onDismiss(active.id); }}
        title={active.undo ? '撤销删除' : '点击关闭提示'}
      >
        {active.tone === 'crimson' ? (
          <ShieldAlert size={15} />
        ) : active.tone === 'amber' ? (
          <AlertTriangle size={15} />
        ) : active.tone === 'slate' ? (
          <Info size={15} />
        ) : (
          <CheckCircle2 size={15} />
        )}
        <span className="verdict-pill-title">{active.title}</span>
        {active.detail && <span className="verdict-pill-detail">· {active.detail}</span>}
        {active.undo && <strong style={{ color: 'var(--accent)' }}>撤销</strong>}
      </button>
    </div>
  );
}
