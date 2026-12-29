import { inTour, preferences } from './tourFrame';
import { imageLimitMB, maxPhotoLength, photoPrefix, prepareFocusImage } from './focusImage';

export type Media = { kind: 'gif' | 'video'; blob: Blob };
export type Background = { key: string; name: string; photo?: string; media?: Media; dim: number; still?: boolean };
export type Choice = { id: string; items: Background[]; index: number };
export const backgroundLimit = 12;
export const initial: Choice = { id: 'mist', items: [], index: 0 };
export const videoLimitMB = 60;
const legacy = 'vigil.focus.skin.v1';
let demo: Choice | undefined;
const subscribers = new Set<(choice: Choice) => void>();

export function subscribeChoice(listener: (choice: Choice) => void) {
  subscribers.add(listener);
  return () => { subscribers.delete(listener); };
}

// One record keeps the selection, static preview and local media atomic.
async function record(write?: Choice) {
  if (inTour) {
    if (write) demo = write;
    return demo;
  }
  return new Promise<Choice | undefined>((resolve, reject) => {
    const req = indexedDB.open('vigil-appearance', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('skins');
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      try {
        const tx = db.transaction('skins', write ? 'readwrite' : 'readonly');
        const store = tx.objectStore('skins');
        const read = write ? undefined : store.get('focus');
        if (write) store.put(write, 'focus');
        tx.oncomplete = () => resolve(read?.result);
        tx.onabort = () => reject(tx.error);
      } catch (error) { reject(error); }
      finally { db.close(); }
    };
  });
}

export async function saveChoice({ id, items, index }: Choice) {
  await record({ id, items, index });
  for (const listener of subscribers) listener({ id, items, index });
  try { preferences.removeItem(legacy); } catch { /* The new record takes precedence. */ }
}

export async function loadChoice(): Promise<Choice> {
  let value: unknown = await record();
  if (!value) {
    const raw = preferences.getItem(legacy);
    if (!raw) return initial;
    try { value = raw.startsWith('{') ? JSON.parse(raw) : { ...initial, id: raw }; }
    catch { return initial; }
  }
  return restoreChoice(value);
}

export function restoreChoice(value: unknown): Choice {
  if (!value || typeof value !== 'object') return initial;
  const { id, items, index } = value as Choice;
  // Older records kept the last upload alongside the built-in skin id.
  const entries = Array.isArray(items) ? items.slice(0, backgroundLimit) : [value];
  const selected = Number.isInteger(index) ? index : 0;
  const valid: Background[] = [];
  let current = -1;
  entries.forEach((entry, i) => {
    if (!entry || typeof entry !== 'object') return;
    const item = restoreBackground(entry as Background, i);
    if (!item) return;
    if (i === selected) current = valid.length;
    valid.push(item);
  });
  return {
    id: typeof id !== 'string' || (id === 'custom' && current < 0) ? initial.id : id,
    items: valid, index: Math.max(0, current),
  };
}

function restoreBackground({ key, name, dim, still, media, photo }: Background, index: number): Background | undefined {
  const image = typeof photo === 'string' && photo.length <= maxPhotoLength
    && photo.startsWith(photoPrefix) && /^[A-Za-z0-9+/]+=*$/.test(photo.slice(photoPrefix.length)) ? photo : undefined;
  const clip = media?.blob instanceof Blob && (
    (media.kind === 'video' && ['video/mp4','video/webm'].includes(media.blob.type) && media.blob.size <= videoLimitMB * 1048576)
    || (media.kind === 'gif' && ['image/gif','image/webp'].includes(media.blob.type) && image && media.blob.size <= imageLimitMB * 1048576)
  ) ? { kind: media.kind, blob: media.blob } : undefined;
  if (!clip && !image) return;
  return {
    key: typeof key === 'string' && /^[a-z0-9-]{1,64}$/.test(key) ? key : `legacy-${index}`,
    name: typeof name === 'string' && name ? name.slice(0, 100) : '自定义背景',
    photo: image, media: clip, still: still === true,
    dim: Number.isInteger(dim) && dim >= 20 && dim <= 80 ? dim : 45,
  };
}

async function checkVideo(blob: Blob, signal: AbortSignal) {
  const video = document.createElement('video');
  const url = URL.createObjectURL(blob);
  video.muted = true;
  video.preload = 'auto';
  try {
    await new Promise<void>((resolve, reject) => {
      const fail = () => { clear(); reject(new Error('视频无法播放，请检查编码或换用 WebM、MP4。')); };
      const timer = window.setTimeout(fail, 15000);
      const clear = () => {
        window.clearTimeout(timer);
        signal.removeEventListener('abort', fail);
      };
      video.onloadeddata = () => {
        clear();
        if (!Number.isFinite(video.duration) || !video.videoWidth || video.videoWidth * video.videoHeight > 8_847_360) {
          reject(new Error('请选择有效的视频，分辨率不超过 4K。'));
        } else resolve();
      };
      video.onerror = fail;
      signal.addEventListener('abort', fail, { once: true });
      video.src = url;
    });
  } finally {
    video.onerror = video.onloadeddata = null;
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(url);
  }
}

export async function prepareMedia(file: File, signal: AbortSignal): Promise<Pick<Background, 'photo' | 'media'>> {
  const bytes = new Uint8Array(await file.slice(0, 32).arrayBuffer());
  signal.throwIfAborted();
  const head = String.fromCharCode(...bytes);
  const videoType = head.slice(4, 8) === 'ftyp' ? 'video/mp4'
    : head.startsWith('\x1a\x45\xdf\xa3') ? 'video/webm' : '';
  if (videoType) {
    if (file.size > videoLimitMB * 1048576) throw new Error(`视频不能超过 ${videoLimitMB} MB。`);
    const blob = file.slice(0, file.size, videoType);
    await checkVideo(blob, signal);
    return { photo: undefined, media: { kind: 'video', blob } };
  }
  const gif = /^GIF8[79]a/.test(head);
  const animatedWebp = head.startsWith('RIFF') && head.slice(8, 16) === 'WEBPVP8X' && !!(bytes[20] & 2);
  const photo = await prepareFocusImage(file, signal);
  const media: Media | undefined = gif || animatedWebp
    ? { kind: 'gif', blob: file.slice(0, file.size, gif ? 'image/gif' : 'image/webp') } : undefined;
  return { photo, media };
}
