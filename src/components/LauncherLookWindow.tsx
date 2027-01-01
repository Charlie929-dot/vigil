import { useEffect, useRef, useState } from 'react';
import type { LauncherArea, LauncherEdit, Look } from '../engine/themeOptions';
import type { Prefs } from '../engine/themePresets';
import { ThemeStudio } from './ThemeStudio';

type Snapshot = { frame?: { width: number; height: number; radius: string }; colors: Record<string, string>; area: LauncherArea; prefs: Prefs; night: boolean };
declare global {
  interface Window {
    launcherEditor?: {
      read(): Promise<Snapshot | false>;
      preview(look: Look | undefined, area: LauncherArea): Promise<boolean>;
      save(looks: Partial<Record<LauncherArea, Look | undefined>>): Promise<boolean>;
      onSwitch?(listener: () => void): () => void;
    };
  }
}

function update(edits?: LauncherEdit[]) {
  for (const { area, look } of edits ?? []) void window.launcherEditor?.preview(look, area).catch(() => window.close());
}

export function LauncherLookWindow() {
  const [initial, setInitial] = useState<Snapshot>();
  const opened = useRef(new Set<LauncherArea>());
  useEffect(() => {
    let mounted = true;
    const read = () => void window.launcherEditor!.read().then(snapshot => {
      if (!mounted) return;
      if (!snapshot) return window.close();
      document.documentElement.dataset.theme = snapshot.night ? 'night' : 'day';
      document.documentElement.dataset.palette = snapshot.prefs.orbit?.palette ?? 'jade';
      opened.current.add(snapshot.area);
      setInitial(snapshot);
    }).catch(() => { if (mounted) window.close(); });
    read();
    const stop = window.launcherEditor!.onSwitch?.(read);
    return () => { mounted = false; stop?.(); };
  }, []);
  return <div className="launcher-edit-window">{initial &&
    <ThemeStudio standalone initialFrame={initial.frame} initialColors={initial.colors} prefs={initial.prefs} launch={initial.area} onPicking={() => {}} onLive={update}
      save={async prefs => {
        const looks = Object.fromEntries([...opened.current].map(area => [area, prefs[area]]));
        if (!await window.launcherEditor!.save(looks)) throw Error('Save failed');
      }}/>}
  </div>;
}
