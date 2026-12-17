import { useEffect, useState } from 'react';
import { Clock, Timer } from 'lucide-react';
import type { WarningBannerPayload } from '../types';

export function NativeWarningPill() {
  const [data, setData] = useState<WarningBannerPayload>({
    kind: 'warning',
    targetName: '应用',
    secondsLeft: 30,
    detail: '今日剩余额度即将用完',
  });

  useEffect(() => {
    document.documentElement.style.background = 'transparent';
    document.body.style.background = 'transparent';
    if (!window.vigilDesktop) return;
    return window.vigilDesktop.onWarningData((payload) => setData(payload));
  }, []);

  return (
    <div className="native-warning-root">
      <div className="native-warning-pill">
        {data.kind === 'grace' ? (
          <Timer size={15} style={{ color: '#4ec9a6', flexShrink: 0 }} />
        ) : (
          <Clock size={15} style={{ color: '#e0b76d', flexShrink: 0 }} />
        )}
        <span>
          <strong>{data.targetName}</strong> · {data.detail}
        </span>
        <span className="mono" style={{ color: data.kind === 'grace' ? '#4ec9a6' : '#e0b76d', fontWeight: 700 }}>
          {data.secondsLeft}s
        </span>
      </div>
    </div>
  );
}
