import { useEffect, useState } from 'react';
import type { LauncherArea, LauncherEdit, Look } from '../engine/themeOptions';
import type { Prefs } from '../engine/themePresets';
import { ThemeStudio } from './ThemeStudio';

type Snapshot = { frame?: { width: number; height: number; radius: string }; colors: Record<string, string>; area: LauncherArea; prefs: Prefs; night: boolean };
declare global {
  interface Window {
    launcherEditor?: {
      read(): Promise<Snapshot | false>;
      preview(look?: Look): Promise<boolean>;
      save(look?: Look): Promise<boolean>;
    };
  }
}

function update(value?: LauncherEdit) {
  if (value) void window.launcherEditor?.preview(value.look).catch(() => window.close());
}

export function LauncherLookWindow() {
  const [initial, setInitial] = useState<Snapshot>();
  useEffect(() => {
    let mounted = true;
    void window.launcherEditor!.read().then(snapshot => {
      if (!mounted) return;
      if (!snapshot) return window.close();
      document.documentElement.dataset.theme = snapshot.night ? 'night' : 'day';
      document.documentElement.dataset.palette = snapshot.prefs.orbit?.palette ?? 'jade';
      setInitial(snapshot);
    }).catch(() => { if (mounted) window.close(); });
    return () => { mounted = false; };
  }, []);
  return <div className="launcher-edit-window">{initial &&
    <ThemeStudio standalone initialFrame={initial.frame} initialColors={initial.colors} prefs={initial.prefs} launch={initial.area} onPicking={() => {}} onLive={update}
      save={async prefs => {
        if (!await window.launcherEditor!.save(prefs[initial.area])) throw Error('Save failed');
      }}/>}
  </div>;
}
