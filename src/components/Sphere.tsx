import type { LauncherMood } from '../engine/launcher';

export function Sphere({ mood }: { mood?: LauncherMood }) {
  return <span className="sphere" data-mood={mood && mood !== 'calm' ? mood : undefined} aria-hidden="true">
    <span className="eyes"><i/><i/></span>
  </span>;
}
