import { describe, expect, test } from 'vitest';
import {
  createLatestFrameWriter,
  encodeBinaryFrame,
} from '../../src/infrastructure/browser/stream-framing.js';

describe('browser binary stream framing', () => {
  test('encodeBinaryFrame writes exact 4-byte uint32BE length header followed by raw JPEG bytes', () => {
    const raw = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0x03, 0xff, 0xd9]);
    const encoded = encodeBinaryFrame(raw.toString('base64'));

    expect(encoded.byteLength).toBe(4 + raw.byteLength);
    expect(encoded.readUInt32BE(0)).toBe(raw.byteLength);
    expect(encoded.subarray(4).equals(raw)).toBe(true);
  });

  test('createLatestFrameWriter drops stale intermediate frames while backpressured', () => {
    const written: Buffer[] = [];
    let drainCb: (() => void) | null = null;
    let backpressure = false;

    const writer = createLatestFrameWriter(
      (chunk) => {
        written.push(chunk);
        return !backpressure;
      },
      (cb) => {
        drainCb = cb;
      },
    );

    const f1 = Buffer.from([1]);
    const f2 = Buffer.from([2]);
    const f3 = Buffer.from([3]);
    const f4 = Buffer.from([4]);

    // First frame writes immediately and signals backpressure
    backpressure = true;
    writer.push(f1);
    expect(written).toEqual([f1]);

    // While waiting for drain, f2 and f3 are superseded by f4
    writer.push(f2);
    writer.push(f3);
    writer.push(f4);
    expect(written).toEqual([f1]);

    // Drain flushes ONLY the latest frame (f4)
    backpressure = false;
    drainCb?.();
    expect(written).toEqual([f1, f4]);

    // After close, pushes are ignored
    writer.close();
    writer.push(Buffer.from([5]));
    expect(written).toEqual([f1, f4]);
  });
});
