const mimeByExtension: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  jfif: 'image/jpeg',
  svg: 'image/svg+xml',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  gif: 'image/gif',
  bmp: 'image/bmp',
  dib: 'image/bmp',
  webp: 'image/webp',
  avif: 'image/avif',
  apng: 'image/apng',
  ico: 'image/x-icon',
  pdf: 'application/pdf',
};

export function mediaMimeTypeForPath(path: string): string | undefined {
  const name = path.split(/[\\/]/).at(-1) ?? path;
  const extension = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : name.toLowerCase();
  return mimeByExtension[extension];
}

export function isTiffMimeType(mimeType: string): boolean {
  return /^image\/(?:x-)?tiff$/i.test(mimeType);
}
