import { useState } from 'react';
import { exposedWindows } from '../engine/exposedWindows';

export function BackgroundShieldExample() {
  const [covered, setCovered] = useState(65);
  const area = { x: 0, y: 0, width: 100, height: 100 };
  const pieces = exposedWindows(area, [
    { hwnd: 1, pid: 1, process: 'notes', rect: { ...area, width: covered } },
    { hwnd: 2, pid: 2, process: 'video', rect: area },
  ], w => w.hwnd === 2);
  return <details style={{ marginBlock: 10 }}>
    <summary style={{ cursor: 'pointer' }}>后台窗口遮罩 · 分屏演示</summary>
    <p className="lg-subtext">Windows 会遮住受限应用露出的部分，不抢焦点，不额外计时。下方是模拟窗口。网页按浏览器扩展规则处理。</p>
    <div style={{ height: 84, position: 'relative', overflow: 'hidden', borderRadius: 8, background: '#d1dfd8' }}>
      <div style={{ width: covered + '%', overflow: 'hidden', whiteSpace: 'nowrap', color: '#253832', textAlign: 'center', lineHeight: '84px' }}>前台笔记</div>
      {pieces.map(r => <div key={r.x} style={{ position: 'absolute', left: r.x + '%', top: 0, height: '100%',
        width: r.width + '%', background: '#253832', color: '#fff', overflow: 'hidden', whiteSpace: 'nowrap',
        textAlign: 'center', lineHeight: '84px' }}>已遮挡</div>)}
    </div>
    <label>前台窗口覆盖 {covered}% · {pieces.length ? '后台露出区域已遮挡' : '完全覆盖，遮罩已撤下'}
      <input type="range" min="1" max="100" value={covered} style={{ width: '100%' }}
        onChange={e => setCovered(e.currentTarget.valueAsNumber)} />
    </label>
  </details>;
}
