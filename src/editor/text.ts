import { type TextLayer } from './document';
import { bounds, corners, turnPoint, type Point } from './geometry';
import { context2D, makeCanvas, MAX_EDGE, MAX_PIXELS } from './raster';

export interface TextStyle {
  content: string;
  family: 'sans-serif' | 'serif' | 'monospace';
  size: number;
  color: string;
  bold: boolean;
  align: 'left' | 'center' | 'right';
}

export const defaultTextStyle: TextStyle = {
  content: '在这里输入文字', family: 'sans-serif', size: 48, color: '#26343c', bold: false, align: 'left',
};

export const MAX_TEXT_LENGTH = 2000;

interface TextImage { canvas: HTMLCanvasElement; width: number; height: number }
const images = new WeakMap<TextStyle, TextImage>();

export function textImage(style: TextStyle): TextImage {
  const existing = images.get(style);
  if (existing) return existing;
  const canvas = makeCanvas(1, 1);
  const measure = context2D(canvas);
  const font = (style.bold ? 'bold ' : '') + style.size + 'px ' + style.family;
  measure.font = font;
  const lines = style.content.split('\n');
  const metrics = lines.map(line => measure.measureText(line));
  const inset = Math.ceil(style.size * 0.25);
  const leading = Math.ceil(style.size * 1.3);
  const width = Math.ceil(Math.max(1, ...metrics.map(metric => Math.max(metric.width, metric.actualBoundingBoxRight)))) + 2 * inset;
  const height = leading * lines.length + 2 * inset;
  const scale = Math.min(1, MAX_EDGE / width, MAX_EDGE / height, Math.sqrt(MAX_PIXELS / (width * height)));
  canvas.width = Math.max(1, Math.floor(width * scale));
  canvas.height = Math.max(1, Math.floor(height * scale));
  const ctx = context2D(canvas);
  ctx.scale(canvas.width / width, canvas.height / height);
  ctx.font = font;
  ctx.fillStyle = style.color;
  ctx.textBaseline = 'alphabetic';
  for (let index = 0; index < lines.length; index++) {
    const room = width - 2 * inset - metrics[index].width;
    const offset = style.align === 'right' ? room : style.align === 'center' ? room / 2 : 0;
    ctx.fillText(lines[index], inset + offset, inset + style.size + index * leading);
  }
  const result = { canvas, width, height };
  images.set(style, result);
  return result;
}

export function textPoint(layer: TextLayer, point: Point): Point {
  const turned = turnPoint(point, layer.turn);
  return { x: layer.origin.x + turned.x, y: layer.origin.y + turned.y };
}

export function textBounds(layer: TextLayer) {
  const { width, height } = textImage(layer.style);
  return bounds(corners({ x: 0, y: 0, width, height }).map(point => textPoint(layer, point)));
}
