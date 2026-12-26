/**
 * How far the live simulation moves between pictures.
 *
 * The selected speed only decides how often steps run. The length of a step is
 * fixed, and the picture is refreshed before the storm time shown grows by more
 * than MAX_SHIFT of the map, so a machine that cannot hold the selected speed
 * runs slower instead of skipping ahead.
 */

/** Ground speed of a fast storm, m/s. */
const STORM_SPEED = 30;
/** Largest part of the map such a storm may cross between two pictures. */
const MAX_SHIFT = 0.005;

/** Most storm seconds that may pass between two pictures. */
export function pictureInterval(xExtent: number, yExtent: number): number {
  const sec = (MAX_SHIFT * Math.min(xExtent, yExtent)) / STORM_SPEED;
  return Math.min(60, Math.max(2, sec));
}

/** Storm seconds in one step at a speed: about ten steps a second while it is slow enough. */
export function stepLength(rate: number, interval: number): number {
  return Math.min(interval, Math.max(0.15, rate * 0.1));
}

/** The next step would leave the picture more than one interval behind. */
export function pictureOwed(sinceView: number, step: number, interval: number): boolean {
  return sinceView > 0 && sinceView + step > interval * 1.001;
}
