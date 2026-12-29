export const imageLimitMB = 10;
export const maxPhotoLength = 1_400_000;
export const photoPrefix = 'data:image/webp;base64,';

function isRaster(bytes: Uint8Array) {
  const starts = (...signature: number[]) => signature.every((b, i) => bytes[i] === b);
  return starts(71, 73, 70, 56, 55, 97) || starts(71, 73, 70, 56, 57, 97)
    || starts(0xff, 0xd8, 0xff) || starts(137, 80, 78, 71, 13, 10, 26, 10)
    || (starts(82, 73, 70, 70) && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP');
}

// Store a bounded, static raster without the original filename or EXIF metadata.
export async function prepareFocusImage(file: File, signal: AbortSignal) {
  if (file.size > imageLimitMB * 1024 * 1024) throw new Error(`请选择不超过 ${imageLimitMB} MB 的图片。`);
  const header = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  signal.throwIfAborted();
  if (!isRaster(header)) throw new Error('格式不支持，请选择 JPEG、PNG、WebP、GIF、MP4 或 WebM。');
  const url = URL.createObjectURL(file);
  const image = new Image();
  let rejectLoad: (reason: Error) => void;
  const loaded = new Promise<void>((resolve, reject) => {
    rejectLoad = reject;
    image.onload = () => resolve();
    image.onerror = () => reject(new Error('无法读取图片，请换一张再试。'));
  });
  const abort = () => {
    image.removeAttribute('src');
    rejectLoad(new Error('图片处理超时，请换一张再试。'));
  };
  signal.addEventListener('abort', abort);
  const timeout = window.setTimeout(abort, 15000);
  try {
    image.src = url;
    await loaded;
    signal.throwIfAborted();
    const { naturalWidth: w, naturalHeight: h } = image;
    if (!w || !h || w * h > 25_000_000) throw new Error('图片尺寸过大，请缩小到 2500 万像素以内。');
    await image.decode().catch(() => { throw new Error('无法读取图片，请换一张再试。'); });
    signal.throwIfAborted();
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, 1920 / Math.max(w, h));
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('无法处理图片，请稍后重试。');
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    for (const quality of [0.86, 0.65, 0.45]) {
      const data = canvas.toDataURL('image/webp', quality);
      if (data.startsWith(photoPrefix) && data.length <= maxPhotoLength) return data;
    }
    throw new Error('图片压缩后仍然过大，请换一张较小的图片。');
  } finally {
    window.clearTimeout(timeout);
    signal.removeEventListener('abort', abort);
    URL.revokeObjectURL(url);
  }
}
