/**
 * Length-prefixed binary JPEG framing and single-slot latest-frame-wins
 * backpressure writer for low-latency Live Browser canvas streaming.
 *
 * Wire format: [4-byte uint32 big-endian length][raw JPEG bytes]
 */

export function encodeBinaryFrame(jpegBase64: string): Buffer {
  const payload = Buffer.from(jpegBase64, 'base64');
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(payload.byteLength, 0);
  return Buffer.concat([header, payload]);
}

export interface LatestFrameWriter {
  push(chunk: Buffer): void;
  close(): void;
}

export function createLatestFrameWriter(
  writeChunk: (chunk: Buffer) => boolean,
  onDrain: (cb: () => void) => void,
): LatestFrameWriter {
  let waitingDrain = false;
  let pending: Buffer | null = null;
  let closed = false;

  const flush = () => {
    if (closed) {
      pending = null;
      return;
    }
    waitingDrain = false;
    if (!pending) return;
    const next = pending;
    pending = null;
    const ok = writeChunk(next);
    if (!ok) {
      waitingDrain = true;
      onDrain(flush);
    }
  };

  return {
    push(chunk: Buffer) {
      if (closed) return;
      if (waitingDrain) {
        // Drop intermediate stale frames so the viewer always sees the newest frame.
        pending = chunk;
        return;
      }
      const ok = writeChunk(chunk);
      if (!ok) {
        waitingDrain = true;
        onDrain(flush);
      }
    },
    close() {
      closed = true;
      pending = null;
    },
  };
}
