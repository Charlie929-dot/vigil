import { palettes, resolvedLook, shapes, type Area, type Prefs, type Look } from '../engine/themePresets';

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
