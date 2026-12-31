import { Check } from 'lucide-react';
import './copySuccess.css';

export const COPY_SUCCESS_MS = 1800;

export function CopySuccess() {
  return <span className="copy-success" role="status"><Check size={14} aria-hidden="true" />已复制</span>;
}
