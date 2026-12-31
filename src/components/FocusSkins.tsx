import { createPortal } from 'react-dom';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { Check, ImagePlus, Palette, RefreshCw, Trash2, X } from 'lucide-react';
import { backgroundLimit, type Background, initial, loadChoice, subscribeChoice, prepareMedia, saveChoice, videoLimitMB, type Choice } from '../engine/focusMedia';
import { imageLimitMB } from '../engine/focusImage';
import {
  BUILTIN_THEME_PACK_VERSION,
  BUILTIN_THEME_SKINS,
  mergeThemePackSkins,
  skinCssClass,
  type ThemePackSkin,
  type ThemePackSnapshot,
} from '../engine/themePack';
import { closeDialog, showDialog } from './dialogLifecycle';
import { useDialogBackdrop } from './dialogBackdrop';
import './focusSkins.css';

const PREVIEW_EXTRA_SKIN: ThemePackSkin = {
  id: 'pine-smoke',
  name: '松烟',
  accent: '#dcebe4',
  ink: '#1a2a24',
  gradient: ['#26342e', '#1e2b26', '#17211d'],
  layers: [
    { d: 'M0 0H1600V320C1300 365 980 270 660 310C380 345 180 290 0 325Z', fill: '#30423b', opacity: 0.34 },
    { d: 'M0 570C310 520 620 565 940 595C1210 620 1430 565 1600 540V1000H0Z', fill: '#22312b', opacity: 0.62 },
    { d: 'M0 735C350 700 710 770 1070 742C1300 724 1470 700 1600 718V1000H0Z', fill: '#16201c', opacity: 0.86 },
  ],
};

const BUILTIN_SNAPSHOT: ThemePackSnapshot = {
  source: 'builtin',
  version: BUILTIN_THEME_PACK_VERSION,
  skins: BUILTIN_THEME_SKINS,
};

function skinColors(skin: ThemePackSkin): CSSProperties & Record<'--focus-accent' | '--focus-ink', string> {
  return { '--focus-accent': skin.accent, '--focus-ink': skin.ink };
}

function findSkin(skins: ThemePackSkin[], id: string): ThemePackSkin {
  return skins.find(s => s.id === id) ?? skins[0] ?? BUILTIN_THEME_SKINS[0];
}

function ThemeSkinArt({ skin }: { skin: ThemePackSkin }) {
  const [top, mid, bottom] = skin.gradient;
  const style: CSSProperties = {
    background: `linear-gradient(180deg, ${top} 0%, ${mid} 54%, ${bottom} 100%)`,
  };
  return (
    <svg
      className={skinCssClass(skin.id)}
      viewBox="0 0 1600 1000"
      preserveAspectRatio="xMidYMid slice"
      style={style}
      aria-hidden="true"
    >
      {skin.moon && (
        <circle
          cx={skin.moon.cx}
          cy={skin.moon.cy}
          r={skin.moon.r}
          fill={skin.moon.fill}
          fillOpacity={skin.moon.opacity}
        />
      )}
      {skin.layers?.map((layer, index) => (
        <path key={index} d={layer.d} fill={layer.fill} fillOpacity={layer.opacity} />
      ))}
      {skin.lines && (
        <g
          stroke={skin.lines.stroke}
          strokeOpacity={skin.lines.opacity}
          strokeWidth={skin.lines.width ?? 1.5}
          fill="none"
        >
          {skin.lines.paths.map((d, index) => (
            <path key={index} d={d} />
          ))}
        </g>
      )}
    </svg>
  );
}

export function useFocusSkin() {
  const [choice, setChoice] = useState<Choice>(initial);
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [pack, setPack] = useState<ThemePackSnapshot>(BUILTIN_SNAPSHOT);

  useEffect(() => {
    let active = true;
    const desktopPack = window.vigilDesktop?.getThemePack;
    if (desktopPack) {
      desktopPack().then(next => {
        if (active && next?.skins?.length) setPack(next);
      }, () => { /* Fallback to built-in skins silently. */ });
    }
    let changed = false;
    const unsubscribe = subscribeChoice(next => {
      changed = true;
      setChoice(next);
      setStatus('ready');
    });
    loadChoice().then(next => {
      if (changed) return;
      if (!active) return;
      setChoice(next);
      setStatus('ready');
    }, () => { if (active && !changed) setStatus('failed'); });
    return () => { active = false; unsubscribe(); };
  }, []);

  const refreshPack = useCallback(async (): Promise<ThemePackSnapshot> => {
    const refresh = window.vigilDesktop?.refreshThemePack;
    if (refresh) {
      const next = await refresh();
      if (next?.skins?.length) setPack(next);
      return next;
    }
    const simulated: ThemePackSnapshot = {
      source: 'preview',
      version: '1.0.1-preview',
      skins: mergeThemePackSkins([PREVIEW_EXTRA_SKIN]),
    };
    setPack(simulated);
    return simulated;
  }, []);

  const activeSkin = findSkin(pack.skins, choice.id);
  const resolvedChoice = {
    ...choice,
    id: choice.id === 'custom' ? 'custom' : activeSkin.id,
    colors: skinColors(activeSkin),
  };

  return [resolvedChoice, setChoice, status, pack, refreshPack] as const;
}

interface CachedBlobUrl {
  url: string;
  refs: number;
  revokeTimer?: ReturnType<typeof setTimeout>;
}

const blobUrlCache = new WeakMap<Blob, CachedBlobUrl>();
const BLOB_REVOKE_GRACE_MS = 1000;

function acquireBlobUrl(blob: Blob): string {
  const existing = blobUrlCache.get(blob);
  if (existing) {
    if (existing.revokeTimer !== undefined) {
      clearTimeout(existing.revokeTimer);
      existing.revokeTimer = undefined;
    }
    existing.refs += 1;
    return existing.url;
  }
  const url = URL.createObjectURL(blob);
  blobUrlCache.set(blob, { url, refs: 1 });
  return url;
}

function releaseBlobUrl(blob: Blob): void {
  const entry = blobUrlCache.get(blob);
  if (!entry) return;
  entry.refs = Math.max(0, entry.refs - 1);
  if (entry.refs > 0) return;
  entry.revokeTimer = setTimeout(() => {
    if (entry.refs > 0) return;
    blobUrlCache.delete(blob);
    URL.revokeObjectURL(entry.url);
  }, BLOB_REVOKE_GRACE_MS);
}

function LocalMedia({ skin }: { skin: Background }) {
  const media = skin.media;
  const activeBlob = media && !(skin.still && media.kind === 'gif') ? media.blob : null;
  const [url, setUrl] = useState(() => (activeBlob ? (blobUrlCache.get(activeBlob)?.url ?? '') : ''));
  useLayoutEffect(() => {
    if (!activeBlob) {
      setUrl('');
      return;
    }
    const source = acquireBlobUrl(activeBlob);
    setUrl(source);
    return () => releaseBlobUrl(activeBlob);
  }, [activeBlob]);
  const style = { opacity: 1 - skin.dim / 100 };
  return <div className="focus-photo-base" aria-hidden="true">
    {media?.kind === 'video'
      ? url && <video key={url} className="focus-photo" style={style} src={url} muted loop playsInline
          autoPlay={!skin.still} disablePictureInPicture disableRemotePlayback />
      : <img className="focus-photo" alt="" src={url || skin.photo} style={style} />}
  </div>;
}

export function SkinBackground({ skin, skins = BUILTIN_THEME_SKINS }: { skin: Choice; skins?: ThemePackSkin[] }) {
  const item = skin.items[skin.index];
  if (skin.id === 'custom' && item) return <LocalMedia skin={item} />;
  return <ThemeSkinArt skin={findSkin(skins, skin.id)} />;
}

type PickerProps = {
  skin: Choice;
  pack: ThemePackSnapshot;
  onSelect: (value: Choice) => void;
  onRefreshPack: () => Promise<ThemePackSnapshot>;
};

export function SkinPicker(props: PickerProps & { status: 'loading' | 'ready' | 'failed' }) {
  const [open, setOpen] = useState(false);
  const name = props.skin.id === 'custom' ? '我的背景' : findSkin(props.pack.skins, props.skin.id).name;
  return <>
    <button type="button" className="ag-more-item focus-skin-picker" title={`背景皮肤 · ${name}`}
      disabled={props.status === 'loading'} aria-label="背景皮肤" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)} data-tool="command">
      <Palette size={17} />背景皮肤
    </button>
    {open && createPortal(<SkinDialog {...props} readFailed={props.status === 'failed'} close={() => setOpen(false)} />, document.body)}
  </>;
}

function SkinDialog({
  skin,
  pack,
  onSelect,
  onRefreshPack,
  close,
  readFailed,
}: PickerProps & { readFailed: boolean; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const job = useRef<AbortController | null>(null);
  const [draft, setDraft] = useState(skin);
  const [error, setError] = useState(readFailed ? '未能读取本机背景，请检查存储权限并重新打开页面。' : '');
  const [packNote, setPackNote] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState(false);
  const dismiss = () => { if (!saving) close(); };
  const backdrop = useDialogBackdrop(dismiss);
  useLayoutEffect(() => {
    const el = dialog.current;
    showDialog(el);
    el?.querySelector<HTMLButtonElement>('[aria-pressed=true]')?.focus();
    return () => {
      job.current?.abort();
      closeDialog(el);
    };
  }, []);

  async function load(file: File) {
    job.current?.abort();
    const { signal } = job.current = new AbortController();
    setBusy(true);
    setError('');
    try {
      const content = await prepareMedia(file, signal);
      if (signal.aborted) return;
      const item = { ...content, key: crypto.randomUUID(), name: file.name.slice(0, 100), dim: 45,
        still: window.matchMedia('(prefers-reduced-motion: reduce)').matches };
      setDraft(prev => ({ id: 'custom', items: [...prev.items, item], index: prev.items.length }));
    } catch (e) {
      if (!signal.aborted) setError(e instanceof Error ? e.message : '图片读取失败，请重试。');
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }

  async function checkPackUpdate() {
    if (refreshing || saving) return;
    setRefreshing(true);
    setError('');
    setPackNote('');
    try {
      const next = await onRefreshPack();
      if (!dialog.current?.open) return;
      if (next.error) {
        setError(next.error);
      } else if (next.source === 'preview') {
        setPackNote(`已同步壁纸包 v${next.version}（共 ${next.skins.length} 张），无需重启立即生效。`);
      } else {
        setPackNote(`已同步签名壁纸包 v${next.version}（共 ${next.skins.length} 张），无需重启立即生效。`);
      }
    } catch (e) {
      if (dialog.current?.open) {
        setError(e instanceof Error ? e.message : '检查壁纸包更新失败，请稍后重试。');
      }
    } finally {
      if (dialog.current?.open) setRefreshing(false);
    }
  }

  async function save() {
    setSaving(true);
    try {
      await saveChoice(draft);
      if (dialog.current?.open) { onSelect(draft); close(); }
    }
    catch { if (dialog.current?.open) { setSaving(false); setError('无法保存，请检查本机存储空间和权限后重试。'); } }
  }

  const content = draft.items[draft.index];
  const removed = skin.items.some(old => !draft.items.some(item => item.key === old.key));
  function adjust(change: Partial<Background>) {
    const items = draft.items.slice();
    items[draft.index] = { ...content, ...change };
    setDraft({ ...draft, id: 'custom', items });
  }
  const packTag = pack.source === 'preview'
    ? `已同步 v${pack.version}`
    : pack.source === 'remote' || pack.source === 'cached'
      ? `已同步 v${pack.version}`
      : `内置 v${pack.version}`;

  const activeColors = skinColors(findSkin(pack.skins, draft.id));

  return (
    <dialog ref={dialog} className="skin-dialog" style={activeColors} aria-label="背景皮肤" onCancel={e => { e.preventDefault(); dismiss(); }} {...backdrop}>
      <header><h2>背景皮肤</h2>
        <button type="button" aria-label="关闭背景皮肤" disabled={saving} onClick={dismiss} data-tool="command"><X size={18} /></button>
      </header>
      <div className="skin-body">
        <div className="skin-pack-bar">
          <strong>专注壁纸 <small>{packTag}</small></strong>
          <button
            type="button"
            className="skin-pack-refresh"
            disabled={busy || saving || refreshing}
            onClick={() => void checkPackUpdate()} data-tool="command"
          >
            <RefreshCw size={13} className={refreshing ? 'is-spinning' : undefined} />
            {refreshing ? '检查中…' : '检查壁纸更新'}
          </button>
        </div>
        <div className="skin-grid">
          {pack.skins.map((item) => (
            <button type="button" key={item.id} aria-pressed={draft.id === item.id} disabled={busy || saving}
              onClick={() => { setDraft({ ...draft, id: item.id }); setError(''); }} data-tool="command">
              <span className="skin-art"><ThemeSkinArt skin={item} />{draft.id === item.id && <Check size={15} />}</span>
              {item.name}
            </button>
          ))}
        </div>
        {packNote && <p className="skin-pack-note" role="status">{packNote}</p>}
        <div className="skin-subhead">
          <strong>我的背景 · {draft.items.length}/{backgroundLimit}</strong>
          {content && <>
            <button type="button" disabled={busy || saving || draft.items.length >= backgroundLimit} onClick={() => input.current?.click()} data-tool="command"><ImagePlus size={15} />添加背景</button>
            <button type="button" disabled={busy || saving} aria-label="移除背景" title="移除背景"
              onClick={() => {
                setError('');
                const items = draft.items.filter((_, i) => i !== draft.index);
                setDraft({ items, index: Math.max(0, Math.min(draft.index, items.length - 1)),
                  id: !items.length && draft.id === 'custom' ? initial.id : draft.id });
              }} data-tool="command"><Trash2 size={15} /></button>
          </>}
        </div>
        <input hidden type="file" ref={input} accept="image/jpeg,image/png,image/webp,image/gif,video/mp4,video/webm" onChange={e => {
          const file = e.currentTarget.files?.[0];
          e.currentTarget.value = '';
          if (file) void load(file);
        }} data-tool="protected" />
        {content ? <>
          <div className="skin-library">
            {draft.items.map((item, i) => (
              <button key={item.key} type="button" disabled={busy || saving} title={item.name}
                aria-pressed={i === draft.index} onClick={() => {
                  setDraft({ ...draft, id: 'custom', index: i });
                  setError('');
                }} data-tool="command">
                {item.photo ? <img alt="" src={item.photo} /> : <span>视频</span>}
                <span>{item.name}</span>
              </button>
            ))}
          </div>
          <button type="button" className="skin-art skin-preview" disabled={busy || saving} aria-label="使用我的背景"
            aria-pressed={draft.id === 'custom'} onClick={() => setDraft({ ...draft, id: 'custom' })} data-tool="command">
            <LocalMedia skin={content} />
            <span aria-hidden="true">25:00</span>
            {draft.id === 'custom' && <Check size={15} />}
          </button>
          {content.media && <label className="skin-dim">
            <input type="checkbox" checked={!content.still} disabled={busy || saving}
              onChange={e => adjust({ still: !e.target.checked })} data-tool="settings" />
            播放动态背景
          </label>}
          <label className="skin-dim">背景暗度
            <input type="range" min="20" max="80" step="5" disabled={busy || saving} value={content.dim}
              onChange={e => adjust({ dim: Number(e.target.value) })} data-tool="settings" />
            <output>{content.dim}%</output>
          </label>
        </> : <button type="button" disabled={busy || saving} className="skin-upload" onClick={() => input.current?.click()} data-tool="command">
          <ImagePlus size={23} />选择图片、动图或视频
          <small>JPG / PNG / WebP / GIF ≤ {imageLimitMB} MB · MP4 / WebM ≤ {videoLimitMB} MB</small>
        </button>}
        <p role="status">{busy ? '正在处理背景…' : removed ? '应用后将移除本机副本，原文件不受影响。'
          : draft.items.length >= backgroundLimit ? '已达上限，移除一张后可继续添加。'
          : '点「应用」保存到本机。视频静音循环，动态文件保留原始内容。'}</p>
        {error && <p role="alert">{error}</p>}
      </div>
      <footer>
        <button type="button" disabled={saving} onClick={dismiss} data-tool="command">取消</button>
        <button type="button" disabled={busy || saving || readFailed} onClick={save} data-tool="command">应用{removed ? '并移除背景' : ''}</button>
      </footer>
    </dialog>
  );
}
