import { useState } from 'react';

export function BackgroundShieldExample() {
  const [covered, setCovered] = useState(65);
  return <details style={{ marginBlock: 10 }}>
    <summary style={{ cursor: 'pointer' }} data-tool="command">后台窗口遮罩 · 分屏演示</summary>
    <p className="lg-subtext">Windows 会把遮罩附着在受限窗口上，随它移动和缩放；上层普通窗口直接盖住遮罩，遮罩本身不抢焦点，也不额外计时；点击被遮住的窗口会恢复拦截页。下方是模拟窗口。网页按浏览器扩展规则处理。</p>
    <div style={{ height: 84, position: 'relative', overflow: 'hidden', borderRadius: 8, background: '#253832' }}>
      <div style={{ position: 'absolute', inset: 0, color: '#fff', textAlign: 'center', lineHeight: '84px' }}>后台受限窗口 · 已遮挡</div>
      <div style={{ position: 'absolute', inset: 0, width: covered + '%', overflow: 'hidden', whiteSpace: 'nowrap',
        background: '#d1dfd8', color: '#253832', textAlign: 'center', lineHeight: '84px' }}>前台笔记</div>
    </div>
    <label>前台窗口覆盖 {covered}% · 受限窗口的遮罩仍附着在原窗口上
      <input type="range" min="1" max="100" value={covered} style={{ width: '100%' }}
        onChange={e => setCovered(e.currentTarget.valueAsNumber)} data-tool="settings" />
    </label>
  </details>;
}
