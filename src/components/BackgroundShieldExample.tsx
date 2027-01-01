import { useState } from 'react';
import { ChevronRight } from 'lucide-react';

export function BackgroundShieldExample() {
  const [covered, setCovered] = useState(65);
  return <details className="rule-disclosure">
    <summary data-tool="command">
      <ChevronRight size={14} className="rule-disclosure-chevron" aria-hidden="true" />
      后台窗口遮罩 · 分屏演示
      <small>模拟窗口</small>
    </summary>
    <div className="rule-disclosure-body">
      <p>Windows 会把遮罩附着在受限窗口上，随它移动和缩放；上层普通窗口直接盖住遮罩，遮罩本身不抢焦点，也不额外计时；点击被遮住的窗口会恢复拦截页。下方是模拟窗口。网页按浏览器扩展规则处理。</p>
      <div className="shield-demo" aria-hidden="true">
        <div className="shield-demo-back">后台受限窗口 · 已遮挡</div>
        <div className="shield-demo-front" style={{ width: covered + '%' }}>前台笔记</div>
      </div>
      <label className="shield-demo-range">
        <span>前台窗口覆盖 <output>{covered}%</output> · 受限窗口的遮罩仍附着在原窗口上</span>
        <input type="range" min="1" max="100" value={covered} style={{ '--range-fill': `${((covered - 1) / 99) * 100}%` } as React.CSSProperties}
          onChange={e => setCovered(e.currentTarget.valueAsNumber)} data-tool="settings" />
      </label>
    </div>
  </details>;
}
