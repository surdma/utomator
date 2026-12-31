import { describe, expect, test } from 'vitest';
import { resolveViewportPreset } from '../../modules/connections/model/viewport-preset';

describe('resolveViewportPreset', () => {
  test('selects mobile viewport (430x780) below 768px', () => {
    expect(resolveViewportPreset(390)).toEqual({
      preset: 'mobile',
      width: 430,
      height: 780,
    });
    expect(resolveViewportPreset(767)).toEqual({
      preset: 'mobile',
      width: 430,
      height: 780,
    });
  });

  test('selects desktop viewport (1366x850) at or above 768px', () => {
    expect(resolveViewportPreset(768)).toEqual({
      preset: 'desktop',
      width: 1366,
      height: 850,
    });
    expect(resolveViewportPreset(1440)).toEqual({
      preset: 'desktop',
      width: 1366,
      height: 850,
    });
  });

  test('honors explicit user override regardless of screen width', () => {
    expect(resolveViewportPreset(1440, 'mobile')).toEqual({
      preset: 'mobile',
      width: 430,
      height: 780,
    });
    expect(resolveViewportPreset(390, 'desktop')).toEqual({
      preset: 'desktop',
      width: 1366,
      height: 850,
    });
  });
});
