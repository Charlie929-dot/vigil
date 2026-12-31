export type ControlPhoto = {
  src: string;
  ratio: number;
  frame: number;
  zoom: number;
  x: number;
  y: number;
};

export const photoLimit = 180000;
export const maxControlPhotos = 24;

export function validPhoto(input: unknown): input is ControlPhoto {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const { src, ratio, frame, zoom, x, y } = input as ControlPhoto;
  return Object.keys(input).length === 6 && typeof src === 'string' && src.length <= photoLimit &&
    /^data:image\/(?:webp;base64,UklGR|jpeg;base64,\/9j\/)[A-Za-z0-9+/]+={0,2}$/.test(src) &&
    [ratio, frame, zoom, x, y].every(Number.isFinite) && ratio >= 0.001 && ratio <= 1000 &&
    frame >= 0.001 && frame <= 1000 && zoom >= 1 && zoom <= 6 && x >= 0 && x <= 100 && y >= 0 && y <= 100;
}

export function photoScale(p: ControlPhoto) {
  return { width: Math.max(1, p.ratio / p.frame) * p.zoom, height: Math.max(1, p.frame / p.ratio) * p.zoom };
}

export function photoStyle(p: ControlPhoto) {
  const { width, height } = photoScale(p);
  return {
    backgroundImage: 'url("' + p.src + '")',
    backgroundPosition: p.x + '% ' + p.y + '%',
    backgroundSize: width > height ? 'auto ' + height * 100 + '%' : width * 100 + '% auto',
    backgroundRepeat: 'no-repeat',
  };
}
