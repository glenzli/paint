import { clamp, type Point } from './geometry';

export type MediaPreset = 'pencil' | 'ink' | 'airbrush' | 'dry';

export function isMediaPreset(preset: string | undefined): preset is MediaPreset {
  return preset === 'pencil' || preset === 'ink' || preset === 'airbrush' || preset === 'dry';
}

// Deterministic tooth in document space, shared by every layer and by saved proposals.
export function paperGrain(x: number, y: number) {
  function noise(col: number, row: number) {
    const seed = Math.imul(col, 374761393) ^ Math.imul(row, 668265263);
    const mixed = Math.imul(seed ^ (seed >>> 13), 1274126177);
    return ((mixed ^ (mixed >>> 16)) >>> 0) / 0xffffffff;
  }
  return .8 * noise(Math.floor(x), Math.floor(y)) + .2 * noise(Math.floor(x / 3), Math.floor(y / 3));
}

interface TipSettings {
  preset: MediaPreset;
  radius: number;
  pressure: number;
  hardness: number;
  flow: number;
  tangent: Point;
  charge: number;
  paper: (x: number, y: number) => number;
}

export function tipCoverage({ preset, radius, pressure, hardness, flow, tangent, charge, paper }: TipSettings) {
  const fade = Math.max(.75, radius * (1 - hardness));
  const edge = (distance: number) => clamp((radius + .5 - distance) / fade, 0, 1);
  switch (preset) {
    case 'pencil':
      return (dx: number, dy: number, x: number, y: number) => {
        const shape = edge(Math.sqrt(dx * dx + dy * dy));
        if (shape === 0) return 0;
        const tooth = clamp((paper(x, y) - (.48 - .31 * pressure)) * 2.3, 0, 1);
        return shape * tooth * flow * (.22 + .78 * pressure);
      };
    case 'ink':
      return (dx: number, dy: number) => edge(Math.sqrt(dx * dx + dy * dy)) * flow;
    case 'airbrush': {
      const inverseRadiusSquared = 1 / (radius * radius);
      const core = 1 - .55 * hardness;
      const deposit = flow * (.35 + .65 * pressure);
      return (dx: number, dy: number) => {
        const halo = clamp((1 - (dx * dx + dy * dy) * inverseRadiusSquared) / core, 0, 1);
        return deposit * halo * halo;
      };
    }
    case 'dry': {
      const bristles = Math.max(3, Math.min(28, Math.round(radius * .85)));
      return (dx: number, dy: number, x: number, y: number) => {
        const along = (dx * tangent.x + dy * tangent.y) / .45;
        const across = dx * -tangent.y + dy * tangent.x;
        const shape = edge(Math.sqrt(along * along + across * across));
        if (shape === 0) return 0;
        const strand = Math.floor((across / radius + 1) * bristles);
        const ridge = .6 * paperGrain(strand, 28) + .4 * paper(x, y);
        const scratch = clamp((ridge - (.54 - .27 * pressure)) * 3, 0, 1);
        return shape * scratch * flow * charge * (.4 + .6 * pressure);
      };
    }
  }
}
