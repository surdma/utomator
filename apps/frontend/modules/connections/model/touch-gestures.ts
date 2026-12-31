/**
 * Pure touch gesture classifier for mobile/tablet remote browser canvases.
 */

export type TouchGestureInput = {
  startX: number;
  startY: number;
  endX: number;
  endY: number;
  durationMs: number;
};

export type TouchGestureResult =
  | { kind: 'tap'; x: number; y: number }
  | { kind: 'scroll'; deltaY: number }
  | { kind: 'context-click'; x: number; y: number };

const TAP_MAX_DISTANCE_PX = 10;
const LONG_PRESS_MIN_MS = 550;
const SCROLL_MULTIPLIER = 1.4;

export function classifyTouchGesture(input: TouchGestureInput): TouchGestureResult {
  const dx = input.endX - input.startX;
  const dy = input.endY - input.startY;
  const dist = Math.hypot(dx, dy);

  if (dist >= TAP_MAX_DISTANCE_PX) {
    return {
      kind: 'scroll',
      deltaY: Math.round(-dy * SCROLL_MULTIPLIER),
    };
  }

  if (input.durationMs >= LONG_PRESS_MIN_MS) {
    return { kind: 'context-click', x: Math.round(input.endX), y: Math.round(input.endY) };
  }

  return { kind: 'tap', x: Math.round(input.endX), y: Math.round(input.endY) };
}
