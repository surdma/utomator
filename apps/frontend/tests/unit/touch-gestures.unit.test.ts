import { describe, expect, test } from 'vitest';
import { classifyTouchGesture } from '../../modules/connections/model/touch-gestures';

describe('classifyTouchGesture', () => {
  test('classifies short stationary touch as tap', () => {
    expect(
      classifyTouchGesture({
        startX: 100,
        startY: 200,
        endX: 104,
        endY: 203,
        durationMs: 120,
      }),
    ).toEqual({ kind: 'tap', x: 104, y: 203 });
  });

  test('classifies vertical drag >= 10px as wheel scroll', () => {
    expect(
      classifyTouchGesture({
        startX: 100,
        startY: 300,
        endX: 102,
        endY: 220,
        durationMs: 180,
      }),
    ).toEqual({ kind: 'scroll', deltaY: 112 });
  });

  test('classifies stationary hold >= 550ms as context-click', () => {
    expect(
      classifyTouchGesture({
        startX: 150,
        startY: 250,
        endX: 152,
        endY: 251,
        durationMs: 620,
      }),
    ).toEqual({ kind: 'context-click', x: 152, y: 251 });
  });
});
