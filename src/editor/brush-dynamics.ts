import { parseCurvePoints } from './curves';
import { clamp, type Point } from './geometry';

export function parsePressureCurve(value: unknown): Point[] {
  const points = parseCurvePoints(value);
  if (points[0].y !== 0 || points.at(-1)!.y !== 1 ||
      points.some((point, index) => index > 0 && point.y < points[index - 1].y)) {
    throw new Error('压感曲线的输出必须单调递增，并从 0 到 100%。');
  }
  return points;
}

interface StabilizedPoint extends Point { preserveCorner?: boolean }

function smoothStep(value: number, low: number, high: number) {
  const t = clamp((value - low) / (high - low), 0, 1);
  return t * t * (3 - 2 * t);
}

export class StrokeStabilizer {
  private previous: {
    input: Point; output: Point; vx: number; vy: number; meanSpeed: number; alignedSteps: number; time?: number;
  } | undefined;
  private readonly reach: number;

  constructor(private strength: number, diameter: number) {
    this.reach = clamp(diameter * .35, 2, 9) * strength;
  }

  add(input: Point, time?: number): StabilizedPoint {
    const previous = this.previous;
    if (!previous) {
      this.previous = { input, output: input, vx: 0, vy: 0, meanSpeed: 0, alignedSteps: 0, time };
      return input;
    }
    // Proposed paths have no device timestamps. Treat their points as samples one frame apart.
    const elapsed = time === undefined || previous.time === undefined ? 16 : clamp(time - previous.time, 1, 45);
    const stepX = input.x - previous.input.x;
    const stepY = input.y - previous.input.y;
    const movement = Math.hypot(stepX, stepY);
    const speed = movement / elapsed;
    const vx = stepX / elapsed;
    const vy = stepY / elapsed;
    const priorSpeed = Math.hypot(previous.vx, previous.vy);
    const dot = vx * previous.vx + vy * previous.vy;
    const headingScale = speed * priorSpeed;
    const preserveCorner = previous.alignedSteps >= 2 && movement >= Math.max(3, this.reach) && speed >= .22 &&
      priorSpeed >= .18 && priorSpeed >= .86 * previous.meanSpeed && dot < .45 * headingScale;
    const starting = previous.meanSpeed === 0;
    const gain = preserveCorner || starting ? 1 : -Math.expm1(-elapsed / 24);
    const nextVx = previous.vx + gain * (vx - previous.vx);
    const nextVy = previous.vy + gain * (vy - previous.vy);
    const meanSpeed = previous.meanSpeed + gain * (speed - previous.meanSpeed);
    const advance = Math.hypot(nextVx, nextVy);
    // Speed alone also rises when a pen jitters in place. Use sustained motion
    // in the same direction to let a fast stroke catch up to the nib.
    const coherence = meanSpeed > 0 ? advance / meanSpeed : 0;
    const follow = preserveCorner ? 1 : starting
      ? smoothStep(movement, Math.max(3, this.reach), Math.max(6, this.reach * 1.65)) * smoothStep(speed, .26, .44)
      : smoothStep(advance, .19, .43) * smoothStep(coherence, .82, .98);
    const response = this.strength * (24 + this.strength * 78) / (1 + speed / .4) * (1 - .8 * follow);
    const retain = Math.exp(-elapsed / response);
    const origin = preserveCorner ? previous.input : previous.output;
    const dx = origin.x - input.x;
    const dy = origin.y - input.y;
    const distance = Math.hypot(dx, dy);
    const weight = distance > 0 ? Math.min(retain, this.reach * (1 - .88 * follow) / distance) : 0;
    const output = { x: input.x + dx * weight, y: input.y + dy * weight, preserveCorner };
    const alignedSteps = preserveCorner || starting ? 1
      : headingScale > 0 && dot > .82 * headingScale ? Math.min(3, previous.alignedSteps + 1) : 0;
    this.previous = { input, output, vx: nextVx, vy: nextVy, meanSpeed, alignedSteps, time };
    return output;
  }
}
