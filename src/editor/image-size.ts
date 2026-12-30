export const MAX_EDGE = 8192;
export const MAX_PIXELS = 64_000_000;

export function checkImageSize(width: number, height: number) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
      width > MAX_EDGE || height > MAX_EDGE || width * height > MAX_PIXELS) {
    throw new Error('画布最大边长为 8192 px，且总像素数须在 6400 万以内。');
  }
}
