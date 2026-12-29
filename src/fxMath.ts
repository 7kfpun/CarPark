// Pure rules behind the visual effects (no three.js, so `npm run validate` can check them).

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

/**
 * Motion blur strength 0..1 from the car's speed. The cars top out at a few m/s, so the scale is
 * the vehicle's own top speed: nothing below a third of it, full at the limit. Reduced motion: none.
 */
export function motionBlurAmount(speed: number, maxSpeed: number, reduced: boolean): number {
  if (reduced || !(maxSpeed > 0)) return 0;
  const t = clamp01((Math.abs(speed) / maxSpeed - 0.33) / 0.67);
  return t * t * (3 - 2 * t);
}

/**
 * How much the headlight beams show, 0..1, from the scene's sky level (1 outdoors by day, lower under a
 * deck, near 0 underground) and whether it is dusk. Daylight: none.
 */
export function headlightLevel(sky: number, dusk: boolean): number {
  const dark = Math.max(1 - clamp01(sky), dusk ? 0.5 : 0);
  return clamp01(dark / 0.5);
}

export interface DustInput {
  /** Signed speed along the car (m/s). */
  v: number;
  /** Smoothed acceleration along the car (m/s²). */
  accel: number;
  /** Steering -1..1 (positive right), as an angle fraction of full lock. */
  steer: number;
  braking: boolean;
  handbrake: boolean;
  maxSpeed: number;
}

/** Tyre dust/smoke puffs per second (per car, split between the rear wheels): launches, hard braking, handbrake turns, lock at speed. */
export function dustRate(i: DustInput): number {
  const speed = Math.abs(i.v);
  const top = i.maxSpeed > 0 ? i.maxSpeed : 1;
  const f = clamp01(speed / top);
  let rate = 0;
  if (speed > 0.8) rate += 3 * f; // a light trail while rolling
  if (i.accel > 1.2 && speed < top * 0.7) rate += Math.min(16, i.accel * 6); // launching
  if (i.braking && speed > 1) rate += 14 * f; // hard stop
  if (i.handbrake && speed > 0.8) rate += 22 * f; // handbrake turn
  if (speed > 1.5) rate += 12 * clamp01(Math.abs(i.steer) / 0.6) * f; // scrubbing on lock
  return Math.min(40, rate);
}
