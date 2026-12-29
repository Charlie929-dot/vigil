import { createPortal } from 'react-dom';
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ComponentType } from 'react';
import { Check, ImagePlus, Palette, Trash2, X } from 'lucide-react';
import { initial, loadChoice, prepareMedia, saveChoice, videoLimitMB, type Choice } from '../engine/focusMedia';
import { imageLimitMB } from '../engine/focusImage';
import { closeDialog, showDialog } from './dialogLifecycle';
import { useDialogBackdrop } from './dialogBackdrop';
import './focusSkins.css';

type Skin = {
  id: string;
  name: string;
  Background: ComponentType;
  colors: CSSProperties & Record<'--focus-accent' | '--focus-ink', string>;
};

function Alpine() {
  return (
    <svg className="focus-landscape" viewBox="0 0 600 600" preserveAspectRatio="none" aria-hidden="true">
      <path fill="#447584" d="M0 316 58 365 94 350 220 431 350 419 522 308 550 322 600 275V600H0Z"/>
      <path fill="#255264" d="M0 338 132 427 207 442 345 432 456 398 600 324V600H0Z"/>
      <path fill="#163748" d="M0 389Q130 474 330 475T600 393V600H0Z"/>
      <path fill="#0a2031" d="M0 448Q170 525 332 500T600 430V600H0Z"/>
    </svg>
  );
}

function Ink() {
  return <div className="focus-ink" aria-hidden="true" />;
}

const skins: Skin[] = [
  { id: 'mist', name: '雾灰', Background: Mist,
    colors: { '--focus-accent': '#e1ecea', '--focus-ink': '#223336' } },
  { id: 'alpine', name: '青山月夜', Background: Alpine,
    colors: { '--focus-accent': '#b9f4e5', '--focus-ink': '#103635' } },
  { id: 'ink', name: '静谧墨蓝', Background: Ink,
    colors: { '--focus-accent': '#d5dfff', '--focus-ink': '#182344' } },
];

function Mist() {
  return <div className="focus-mist" aria-hidden="true" />;
}

const builtin = (id: string) => skins.find(s => s.id === id) ?? skins[0];

export function useFocusSkin() {
  const [choice, setChoice] = useState<Choice>(initial);
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading');
  useEffect(() => {
    let active = true;
    loadChoice().then(next => {
      if (!active) return;
      setChoice({ ...next, id: next.id === 'custom' ? next.id : builtin(next.id).id });
      setStatus('ready');
    }, () => { if (active) setStatus('failed'); });
    return () => { active = false; };
  }, []);
  return [{ ...choice, colors: builtin(choice.id).colors }, setChoice, status] as const;
}

function LocalMedia({ skin }: { skin: Choice }) {
  const [url, setUrl] = useState('');
  const media = skin.media;
  useLayoutEffect(() => {
    if (!media || (skin.still && media.kind === 'gif')) {
      setUrl('');
      return;
    }
    const source = URL.createObjectURL(media.blob);
    setUrl(source);
    return () => URL.revokeObjectURL(source);
  }, [media, skin.still]);
  const style = { opacity: 1 - skin.dim / 100 };
  return <div className="focus-photo-base" aria-hidden="true">
    {media?.kind === 'video'
      ? url && <video key={url} className="focus-photo" style={style} src={url} muted loop playsInline
          autoPlay={!skin.still} disablePictureInPicture disableRemotePlayback />
      : <img className="focus-photo" alt="" src={url || skin.photo} style={style} />}
  </div>;
}

export function SkinBackground({ skin }: { skin: Choice }) {
  const { Background } = builtin(skin.id);
  return skin.id === 'custom' ? <LocalMedia skin={skin} /> : <Background />;
}

type PickerProps = { skin: Choice; onSelect: (value: Choice) => void };

export function SkinPicker(props: PickerProps & { status: 'loading' | 'ready' | 'failed' }) {
  const [open, setOpen] = useState(false);
  const name = props.skin.id === 'custom' ? '我的背景' : builtin(props.skin.id).name;
  return <>
    <button type="button" className="ag-more-item focus-skin-picker" title={`背景皮肤 · ${name}`}
      disabled={props.status === 'loading'} aria-label="背景皮肤" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
      <Palette size={17} />背景皮肤
    </button>
    {open && createPortal(<SkinDialog {...props} readFailed={props.status === 'failed'} close={() => setOpen(false)} />, document.body)}
  </>;
}

function SkinDialog({ skin, onSelect, close, readFailed }: PickerProps & { readFailed: boolean; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const job = useRef<AbortController | null>(null);
  const [draft, setDraft] = useState(skin);
  const [error, setError] = useState(readFailed ? '未能读取本机背景，请检查存储权限并重新打开页面。' : '');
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
      if (!signal.aborted) setDraft(prev => ({ ...prev, id: 'custom', ...content, still: window.matchMedia('(prefers-reduced-motion: reduce)').matches }));
    } catch (e) {
      if (!signal.aborted) setError(e instanceof Error ? e.message : '图片读取失败，请重试。');
    } finally {
      if (!signal.aborted) setBusy(false);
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

  const content = draft.media ?? draft.photo;
  const saved = skin.media ?? skin.photo;
  const removed = saved && !content;
  return (
    <dialog ref={dialog} className="skin-dialog" aria-label="背景皮肤" onCancel={e => { e.preventDefault(); dismiss(); }} {...backdrop}>
      <header><h2>背景皮肤</h2>
        <button type="button" aria-label="关闭背景皮肤" disabled={saving} onClick={dismiss}><X size={18} /></button>
      </header>
      <div className="skin-body">
        <div className="skin-grid">
          {skins.map(({ id, name, Background }) => (
            <button type="button" key={id} aria-pressed={draft.id === id} disabled={busy || saving}
              onClick={() => { setDraft({ ...draft, id }); setError(''); }}>
              <span className="skin-art"><Background />{draft.id === id && <Check size={15} />}</span>
              {name}
            </button>
          ))}
        </div>
        <div className="skin-subhead">
          <strong>我的背景</strong>
          {content && <>
            <button type="button" disabled={busy || saving} onClick={() => input.current?.click()}>替换背景</button>
            <button type="button" disabled={busy || saving} aria-label="移除背景" title="移除背景"
              onClick={() => {
                setError('');
                setDraft({ ...draft, photo: undefined, media: undefined, id: draft.id === 'custom' ? initial.id : draft.id });
              }}><Trash2 size={15} /></button>
          </>}
        </div>
        <input hidden type="file" ref={input} accept="image/jpeg,image/png,image/webp,image/gif,video/mp4,video/webm" onChange={e => {
          const file = e.currentTarget.files?.[0];
          e.currentTarget.value = '';
          if (file) void load(file);
        }} />
        {content ? <>
          <button type="button" className="skin-art skin-preview" disabled={busy || saving} aria-label="使用我的背景"
            aria-pressed={draft.id === 'custom'} onClick={() => setDraft({ ...draft, id: 'custom' })}>
            <SkinBackground skin={{ ...draft, id: 'custom' }} />
            <span aria-hidden="true">25:00</span>
            {draft.id === 'custom' && <Check size={15} />}
          </button>
          {draft.media && <label className="skin-dim">
            <input type="checkbox" checked={!draft.still} disabled={saving}
              onChange={e => setDraft({ ...draft, still: !e.target.checked, id: 'custom' })} />
            播放动态背景
          </label>}
          <label className="skin-dim">背景暗度
            <input type="range" min="20" max="80" step="5" value={draft.dim}
              onChange={e => setDraft({ ...draft, id: 'custom', dim: Number(e.target.value) })} />
            <output>{draft.dim}%</output>
          </label>
        </> : <button type="button" disabled={busy || saving} className="skin-upload" onClick={() => input.current?.click()}>
          <ImagePlus size={23} />选择图片、动图或视频
          <small>JPG / PNG / WebP / GIF ≤ {imageLimitMB} MB · MP4 / WebM ≤ {videoLimitMB} MB</small>
        </button>}
        <p role="status">{busy ? '正在处理背景…' : removed ? '应用后将移除本机副本，原文件不受影响。'
          : content && content !== saved && saved ? '应用后将替换已保存的背景，原文件不受影响。'
          : '仅保存在本机。视频静音循环，动态文件保留原始内容。'}</p>
        {error && <p role="alert">{error}</p>}
      </div>
      <footer>
        <button type="button" disabled={saving} onClick={dismiss}>取消</button>
        <button type="button" disabled={busy || saving || readFailed} onClick={save}>应用{removed ? '并移除背景' : ''}</button>
      </footer>
    </dialog>
  );
}
