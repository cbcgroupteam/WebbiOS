/**
 * Issue #81 Part D (Addition 3.1): Browser-side JPEG copy converter (max width 1600px).
 * Works for both raster data URLs (PNG/JPEG/WebP) and sanitized SVG `data:image/svg+xml` URLs.
 * Core API always re-validates magic bytes and file size server-side and never trusts the browser.
 */

export async function convertImageDataUrlToJpegFile(
  dataUrl: string,
  options: { maxWidth?: number; quality?: number; filename?: string } = {}
): Promise<File> {
  const maxWidth = options.maxWidth ?? 1600;
  const quality = options.quality ?? 0.9;
  const filename = (options.filename || 'cover.jpg').replace(/\.[^.]+$/, '') + '.jpg';

  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('IMAGE_DECODE_FAILED'));
    el.src = dataUrl;
  });

  const naturalWidth = img.naturalWidth || img.width || 1024;
  const naturalHeight = img.naturalHeight || img.height || 1024;
  const scale = naturalWidth > maxWidth ? maxWidth / naturalWidth : 1;
  const targetWidth = Math.max(1, Math.round(naturalWidth * scale));
  const targetHeight = Math.max(1, Math.round(naturalHeight * scale));

  const canvas = document.createElement('canvas');
  canvas.width = targetWidth;
  canvas.height = targetHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('CANVAS_UNAVAILABLE');
  }
  // Fill white background for transparent PNG/SVG before JPEG encoding
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, targetWidth, targetHeight);
  ctx.drawImage(img, 0, 0, targetWidth, targetHeight);

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (b) => {
        if (b) resolve(b);
        else reject(new Error('JPEG_ENCODE_FAILED'));
      },
      'image/jpeg',
      quality
    );
  });

  return new File([blob], filename, { type: 'image/jpeg' });
}
