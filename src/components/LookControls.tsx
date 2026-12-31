import { ChevronDown } from 'lucide-react';
import { useLayoutEffect, useRef } from 'react';
import { freshTimer } from '../engine/focusTimer';
import { launcherLook, palettes, resolvedLook, shapes, type Area, type Prefs, type Look } from '../engine/themePresets';
import type { LauncherArea } from '../engine/themeOptions';
import { customStyle, ballStyle, LauncherPanel, MiniDial, surfaceLook } from './LauncherPanel';

export function LauncherPreview({ prefs, area, select }: { prefs: Prefs; area: Area; select: (area: LauncherArea) => void }) {
  const sample = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (sample.current?.closest('.look-editor')) sample.current.scrollIntoView({ block: 'nearest' });
  }, []);
  const look = launcherLook(prefs);
  const timer = freshTimer('focus');
  const attrs = (part: 'ball' | 'panel') => {
    const style = surfaceLook(look, part);
    return { 'data-palette': style['data-palette'] ?? 'jade', 'data-shape': style['data-shape'] ?? 'normal' };
  };
  return <div ref={sample} className="launcher-preview" data-selected={area}>
    <small>点选小球、面板、表盘或计时按钮。预览不会启动计时。</small>
    <div className="launcher-samples">
      <button type="button" className="ball-sample" aria-label="编辑小悬浮球" {...attrs('ball')}
        onClick={() => select('ball')} data-tool="command">
        <span className="ball-frame">
          <span className="desktop-launcher timing" style={ballStyle(look.ball)}><MiniDial timer={timer} seconds={812} compact/></span>
          <span className="desktop-launcher-tag" style={customStyle(look.ball)}>已暂停 <ChevronDown size={11}/></span>
        </span>
      </button>
      <div {...attrs('panel')} className="panel-sample" onClickCapture={event => {
        event.preventDefault();
        event.stopPropagation();
        const target = event.target as Element;
        select(target.closest('.quick-action') ? 'panelButton' : target.closest('.mini-dial') ? 'panelDial' : 'panel');
      }}>
        <LauncherPanel state={{ ...look, timer, status: '守护中', tone: 'normal', modal: true,
          focus: 25, tasks: 4, remaining: null, local: true, night: false }}
          seconds={timer.seconds} send={() => {}}/>
      </div>
    </div>
  </div>;
}

export function LookControls({ prefs, area, change }: { prefs: Prefs; area: Area; change: (patch: Look) => void }) {
  const { palette = 'jade', shape = 'normal' } = resolvedLook(prefs, area);
  return <>
    <div className="look-options">
      {(Object.keys(palettes) as Array<keyof typeof palettes>).map(id =>
        <button type="button" key={id} data-palette={id} aria-pressed={id === palette}
          onClick={() => change({ palette: id })} data-tool="command"><i />{palettes[id]}</button>)}
    </div>
    <div className="look-line">
      <span>圆角</span>
      {area === 'panelDial' ? <small>表盘保持圆形</small> : <div className="look-shapes">
        {(Object.keys(shapes) as Array<keyof typeof shapes>).map(id =>
          <button type="button" key={id} aria-pressed={id === shape}
            onClick={() => change({ shape: id })} data-tool="command">{shapes[id]}</button>)}
      </div>}
    </div>
  </>;
}
