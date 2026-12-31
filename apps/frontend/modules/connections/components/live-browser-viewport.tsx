'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { browserRuntimeApi, type ProfileMode } from '../api/browser-runtime-api';
import { classifyTouchGesture } from '../model/touch-gestures';

export interface LiveStreamState {
  mode: ProfileMode;
  activePlatform: string;
  googleBrowserSignedIn?: boolean;
  accessBlocked?: boolean;
  detectedPlatforms: string[];
}

const DEFAULT_VIEWPORT_WIDTH = 1366;
const DEFAULT_VIEWPORT_HEIGHT = 850;
const CLICK_BATCH_WINDOW_MS = 160;
const KEY_BATCH_WINDOW_MS = 18;
const IMMEDIATE_KEYS = new Set(['Enter', 'Tab', 'Escape', 'Backspace']);

function appendBytes(existing: Uint8Array, incoming: Uint8Array): Uint8Array {
  if (existing.byteLength === 0) return incoming;
  const merged = new Uint8Array(existing.byteLength + incoming.byteLength);
  merged.set(existing, 0);
  merged.set(incoming, existing.byteLength);
  return merged;
}

/**
 * Mobile-ready GPU <canvas> remote browser viewport consuming length-prefixed
 * binary JPEG frames ([uint32BE length][jpeg bytes]) with off-main-thread
 * createImageBitmap decoding, latest-frame-wins skipping, atomic batched input,
 * touch gesture translation (tap / drag-scroll / long-press), and an IME-safe
 * native mobile soft-keyboard bridge.
 */
export default function LiveBrowserViewport({
  profileKey,
  interactive,
  viewportWidth = DEFAULT_VIEWPORT_WIDTH,
  viewportHeight = DEFAULT_VIEWPORT_HEIGHT,
  loadingLabel = 'Starting browser view...',
  focusKeyboardSignal = 0,
  onState,
  onRequestControl,
  className = '',
}: {
  profileKey: string;
  interactive: boolean;
  viewportWidth?: number;
  viewportHeight?: number;
  loadingLabel?: string;
  focusKeyboardSignal?: number;
  onState?: (state: LiveStreamState) => void;
  onRequestControl?: () => void;
  className?: string;
}) {
  const isPortrait = viewportWidth < viewportHeight;
  const [hasFrame, setHasFrame] = useState(false);
  const hasFrameRef = useRef(false);
  hasFrameRef.current = hasFrame;

  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const mobileInputRef = useRef<HTMLInputElement>(null);
  const inputQueueRef = useRef<Promise<void>>(Promise.resolve());
  const lastMoveAtRef = useRef(0);
  const lastWheelAtRef = useRef(0);
  const onStateRef = useRef(onState);
  onStateRef.current = onState;

  const pendingDownRef = useRef<{
    x: number;
    y: number;
    button: 'left' | 'middle' | 'right';
    buttons: number;
    flushed: boolean;
    timer: ReturnType<typeof setTimeout> | null;
  } | null>(null);

  const touchStateRef = useRef<{
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    startAt: number;
    scrolling: boolean;
  } | null>(null);

  const keyBatchRef = useRef<Array<Record<string, unknown>>>([]);
  const keyBatchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handledKeyboardSignalRef = useRef(focusKeyboardSignal);

  useEffect(() => {
    if (focusKeyboardSignal === handledKeyboardSignalRef.current) return;
    handledKeyboardSignalRef.current = focusKeyboardSignal;
    if (!interactive) onRequestControl?.();
    mobileInputRef.current?.focus();
  }, [focusKeyboardSignal, interactive, onRequestControl]);

  const paintJpegBytes = useCallback(async (jpeg: Uint8Array, isCancelled: () => boolean) => {
    const canvas = canvasRef.current;
    if (!canvas || jpeg.byteLength === 0 || isCancelled()) return;
    const copy = new Uint8Array(jpeg.byteLength);
    copy.set(jpeg);
    const blob = new Blob([copy], { type: 'image/jpeg' });
    const bitmap = await createImageBitmap(blob).catch(() => null);
    if (!bitmap) return;
    try {
      if (isCancelled()) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.drawImage(bitmap, 0, 0, viewportWidth, viewportHeight);
      if (!hasFrameRef.current) {
        hasFrameRef.current = true;
        setHasFrame(true);
      }
    } finally {
      bitmap.close();
    }
  }, [viewportWidth, viewportHeight]);

  const paintBase64Jpeg = useCallback(
    (base64: string, isCancelled: () => boolean) => {
      try {
        const binary = atob(base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        void paintJpegBytes(bytes, isCancelled);
      } catch {
        /* ignore malformed fallback frame */
      }
    },
    [paintJpegBytes],
  );

  // Binary JPEG stream -> HTML5 <canvas> with reconnect backoff + stale-frame skipping.
  useEffect(() => {
    setHasFrame(false);
    hasFrameRef.current = false;
    let closed = false;
    let attempt = 0;
    let controller: AbortController | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let decoding = false;
    let queuedJpeg: Uint8Array | null = null;

    const schedulePaint = (jpeg: Uint8Array) => {
      if (closed) return;
      if (decoding) {
        queuedJpeg = jpeg;
        return;
      }
      decoding = true;
      void paintJpegBytes(jpeg, () => closed).finally(() => {
        decoding = false;
        if (!closed && queuedJpeg) {
          const next = queuedJpeg;
          queuedJpeg = null;
          schedulePaint(next);
        }
      });
    };

    const connectVideo = async () => {
      if (closed) return;
      controller = new AbortController();
      try {
        const response = await fetch(browserRuntimeApi.videoUrl(profileKey), {
          cache: 'no-store',
          signal: controller.signal,
        });
        if (!response.ok || !response.body) {
          throw new Error(`Video stream failed (${response.status})`);
        }
        attempt = 0;
        const reader = response.body.getReader();
        let buffer: Uint8Array = new Uint8Array(0);

        while (!closed) {
          const { done, value } = await reader.read();
          if (done || closed) break;
          if (!value || value.byteLength === 0) continue;

          buffer = appendBytes(buffer, value);
          let latestInChunk: Uint8Array | null = null;
          let offset = 0;

          while (buffer.byteLength - offset >= 4) {
            const view = new DataView(buffer.buffer, buffer.byteOffset + offset, 4);
            const frameLen = view.getUint32(0, false);
            if (frameLen === 0 || frameLen > 10 * 1024 * 1024) {
              throw new Error('Malformed binary frame length');
            }
            if (buffer.byteLength - offset < 4 + frameLen) break;
            latestInChunk = buffer.subarray(offset + 4, offset + 4 + frameLen);
            offset += 4 + frameLen;
          }

          if (offset > 0) {
            buffer = buffer.slice(offset);
          }
          if (latestInChunk) {
            schedulePaint(latestInChunk.slice());
          }
        }
      } catch {
        /* reconnect below unless unmounted */
      }

      if (!closed) {
        attempt = Math.min(attempt + 1, 3);
        const delayMs = attempt * 1000;
        reconnectTimer = setTimeout(() => {
          void connectVideo();
        }, delayMs);
      }
    };

    void connectVideo();

    // Lightweight SSE channel strictly for JSON state/auth updates (zero pixel payloads).
    const source = new EventSource(browserRuntimeApi.streamUrl(profileKey));
    source.addEventListener('state', (event) => {
      if (closed) return;
      try {
        const parsed = JSON.parse((event as MessageEvent).data) as LiveStreamState;
        onStateRef.current?.(parsed);
      } catch {
        /* ignore malformed state chunk */
      }
    });

    // Fallback frame poll only while waiting for the first frame.
    const fallbackTimer = setInterval(() => {
      if (closed || hasFrameRef.current) return;
      void browserRuntimeApi
        .getFrame(profileKey)
        .then((res) => {
          if (!closed && res.frame) paintBase64Jpeg(res.frame, () => closed);
        })
        .catch(() => undefined);
    }, 2000);

    return () => {
      closed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      clearInterval(fallbackTimer);
      controller?.abort();
      source.close();
      if (pendingDownRef.current?.timer) {
        clearTimeout(pendingDownRef.current.timer);
        pendingDownRef.current = null;
      }
      if (keyBatchTimerRef.current) {
        clearTimeout(keyBatchTimerRef.current);
        keyBatchTimerRef.current = null;
      }
      keyBatchRef.current = [];
    };
  }, [profileKey, paintJpegBytes, paintBase64Jpeg]);

  const toViewportPoint = useCallback(
    (clientX: number, clientY: number) => {
      const el = canvasRef.current;
      if (!el) return { x: 0, y: 0 };
      const rect = el.getBoundingClientRect();
      const x = Math.max(
        0,
        Math.min(
          viewportWidth,
          Math.round(((clientX - rect.left) / Math.max(rect.width, 1)) * viewportWidth),
        ),
      );
      const y = Math.max(
        0,
        Math.min(
          viewportHeight,
          Math.round(((clientY - rect.top) / Math.max(rect.height, 1)) * viewportHeight),
        ),
      );
      return { x, y };
    },
    [viewportWidth, viewportHeight],
  );

  const enqueueSingle = useCallback(
    (payload: Record<string, unknown>) => {
      inputQueueRef.current = inputQueueRef.current
        .then(() => browserRuntimeApi.sendInput(profileKey, payload))
        .then(() => undefined)
        .catch(() => undefined);
    },
    [profileKey],
  );

  const enqueueBatch = useCallback(
    (events: Array<Record<string, unknown>>) => {
      if (events.length === 0) return;
      inputQueueRef.current = inputQueueRef.current
        .then(() => browserRuntimeApi.sendInputBatch(profileKey, events))
        .then(() => undefined)
        .catch(() => undefined);
    },
    [profileKey],
  );

  const flushKeyBatch = useCallback(() => {
    if (keyBatchTimerRef.current) {
      clearTimeout(keyBatchTimerRef.current);
      keyBatchTimerRef.current = null;
    }
    if (keyBatchRef.current.length === 0) return;
    const batch = keyBatchRef.current.splice(0, keyBatchRef.current.length);
    enqueueBatch(batch);
  }, [enqueueBatch]);

  const queueKeyEvent = useCallback(
    (payload: Record<string, unknown>, immediate = false) => {
      keyBatchRef.current.push(payload);
      if (immediate) {
        flushKeyBatch();
        return;
      }
      if (!keyBatchTimerRef.current) {
        keyBatchTimerRef.current = setTimeout(flushKeyBatch, KEY_BATCH_WINDOW_MS);
      }
    },
    [flushKeyBatch],
  );

  const buttonName = (button: number): 'left' | 'middle' | 'right' =>
    button === 2 ? 'right' : button === 1 ? 'middle' : 'left';

  const handlePointerDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
    // Touch interactions are handled via dedicated touch gesture handlers below.
    if (event.pointerType === 'touch') return;
    if (!interactive) {
      onRequestControl?.();
      return;
    }
    event.preventDefault();
    flushKeyBatch();
    containerRef.current?.focus();
    const { x, y } = toViewportPoint(event.clientX, event.clientY);
    const button = buttonName(event.button);
    const buttons = event.buttons || 1;

    if (pendingDownRef.current?.timer) {
      clearTimeout(pendingDownRef.current.timer);
    }

    const entry = {
      x,
      y,
      button,
      buttons,
      flushed: false,
      timer: null as ReturnType<typeof setTimeout> | null,
    };
    entry.timer = setTimeout(() => {
      if (pendingDownRef.current !== entry || entry.flushed) return;
      entry.flushed = true;
      entry.timer = null;
      enqueueSingle({
        kind: 'pointer',
        phase: 'down',
        x: entry.x,
        y: entry.y,
        button: entry.button,
        buttons: entry.buttons,
      });
    }, CLICK_BATCH_WINDOW_MS);
    pendingDownRef.current = entry;
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (event.pointerType === 'touch') return;
    if (!interactive || event.buttons === 0) return;
    const { x, y } = toViewportPoint(event.clientX, event.clientY);
    const pending = pendingDownRef.current;

    if (pending && !pending.flushed) {
      const dist = Math.hypot(x - pending.x, y - pending.y);
      if (dist <= 6) return;
      if (pending.timer) clearTimeout(pending.timer);
      pending.timer = null;
      pending.flushed = true;
      lastMoveAtRef.current = Date.now();
      enqueueBatch([
        {
          kind: 'pointer',
          phase: 'down',
          x: pending.x,
          y: pending.y,
          button: pending.button,
          buttons: pending.buttons,
        },
        { kind: 'pointer', phase: 'move', x, y, buttons: event.buttons },
      ]);
      return;
    }

    const now = Date.now();
    if (now - lastMoveAtRef.current < 40) return;
    lastMoveAtRef.current = now;
    enqueueSingle({ kind: 'pointer', phase: 'move', x, y, buttons: event.buttons });
  };

  const handlePointerUp = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (event.pointerType === 'touch') return;
    if (!interactive) return;
    event.preventDefault();
    const { x, y } = toViewportPoint(event.clientX, event.clientY);
    const button = buttonName(event.button);
    const pending = pendingDownRef.current;
    pendingDownRef.current = null;

    if (pending && !pending.flushed) {
      if (pending.timer) clearTimeout(pending.timer);
      enqueueBatch([
        {
          kind: 'pointer',
          phase: 'down',
          x: pending.x,
          y: pending.y,
          button: pending.button,
          buttons: pending.buttons,
        },
        { kind: 'pointer', phase: 'up', x, y, button, buttons: event.buttons },
      ]);
      return;
    }

    enqueueSingle({ kind: 'pointer', phase: 'up', x, y, button, buttons: event.buttons });
  };

  const handleTouchStart = (event: React.TouchEvent<HTMLCanvasElement>) => {
    if (event.touches.length !== 1) return;
    if (!interactive) {
      onRequestControl?.();
      return;
    }
    const touch = event.touches[0];
    if (!touch) return;
    const { x, y } = toViewportPoint(touch.clientX, touch.clientY);
    touchStateRef.current = {
      startX: x,
      startY: y,
      lastX: x,
      lastY: y,
      startAt: Date.now(),
      scrolling: false,
    };
  };

  const handleTouchMove = (event: React.TouchEvent<HTMLCanvasElement>) => {
    const state = touchStateRef.current;
    if (!interactive || !state || event.touches.length !== 1) return;
    const touch = event.touches[0];
    if (!touch) return;
    const { x, y } = toViewportPoint(touch.clientX, touch.clientY);
    const deltaY = state.lastY - y;
    const distFromStart = Math.hypot(x - state.startX, y - state.startY);
    if (distFromStart >= 10) state.scrolling = true;
    state.lastX = x;
    state.lastY = y;
    if (!state.scrolling) return;

    const now = Date.now();
    if (now - lastWheelAtRef.current < 40) return;
    lastWheelAtRef.current = now;
    if (Math.abs(deltaY) >= 2) {
      enqueueSingle({ kind: 'wheel', x, y, deltaY: Math.round(deltaY * 1.4) });
    }
  };

  const handleTouchEnd = () => {
    const state = touchStateRef.current;
    touchStateRef.current = null;
    if (!interactive || !state) return;

    if (state.scrolling) return;
    const gesture = classifyTouchGesture({
      startX: state.startX,
      startY: state.startY,
      endX: state.lastX,
      endY: state.lastY,
      durationMs: Date.now() - state.startAt,
    });
    if (gesture.kind === 'tap') {
      enqueueBatch([
        { kind: 'pointer', phase: 'down', x: gesture.x, y: gesture.y, button: 'left', buttons: 1 },
        { kind: 'pointer', phase: 'up', x: gesture.x, y: gesture.y, button: 'left', buttons: 0 },
      ]);
      // Focus native soft keyboard bridge so tapping any input on mobile summons the keyboard.
      mobileInputRef.current?.focus();
    } else if (gesture.kind === 'context-click') {
      enqueueBatch([
        { kind: 'pointer', phase: 'down', x: gesture.x, y: gesture.y, button: 'right', buttons: 2 },
        { kind: 'pointer', phase: 'up', x: gesture.x, y: gesture.y, button: 'right', buttons: 0 },
      ]);
    } else {
      enqueueSingle({ kind: 'wheel', x: state.lastX, y: state.lastY, deltaY: gesture.deltaY });
    }
  };

  const handleWheel = (event: React.WheelEvent<HTMLDivElement>) => {
    if (!interactive) return;
    event.preventDefault();
    const now = Date.now();
    if (now - lastWheelAtRef.current < 35) return;
    lastWheelAtRef.current = now;
    const { x, y } = toViewportPoint(event.clientX, event.clientY);
    enqueueSingle({ kind: 'wheel', x, y, deltaY: Math.round(event.deltaY) });
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.target === mobileInputRef.current) return;
    if (!interactive) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'v') {
      return;
    }
    event.preventDefault();
    const text = event.key.length === 1 && !event.ctrlKey && !event.metaKey ? event.key : undefined;
    queueKeyEvent(
      {
        kind: 'key',
        phase: 'down',
        code: event.code,
        ...(text ? { text } : {}),
      },
      IMMEDIATE_KEYS.has(event.key),
    );
  };

  const handleKeyUp = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.target === mobileInputRef.current) return;
    if (!interactive) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'v') {
      return;
    }
    event.preventDefault();
    queueKeyEvent({ kind: 'key', phase: 'up', code: event.code }, IMMEDIATE_KEYS.has(event.key));
  };

  const handleMobileInputChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const value = event.target.value;
    if (!value) return;
    event.target.value = '';
    if (!interactive) {
      onRequestControl?.();
      return;
    }
    enqueueSingle({ kind: 'text', text: value });
  };

  const handleMobileInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (!IMMEDIATE_KEYS.has(event.key)) return;
    if (!interactive) {
      onRequestControl?.();
      return;
    }
    event.preventDefault();
    enqueueBatch([
      { kind: 'key', phase: 'down', code: event.code },
      { kind: 'key', phase: 'up', code: event.code },
    ]);
  };

  const handlePaste = (event: React.ClipboardEvent<HTMLDivElement>) => {
    if (!interactive) return;
    const text = event.clipboardData.getData('text');
    if (!text) return;
    event.preventDefault();
    flushKeyBatch();
    enqueueSingle({ kind: 'text', text });
  };

  return (
    <div
      ref={containerRef}
      tabIndex={interactive ? 0 : -1}
      onWheel={handleWheel}
      onKeyDown={handleKeyDown}
      onKeyUp={handleKeyUp}
      onPaste={handlePaste}
      onContextMenu={(event) => {
        if (interactive) event.preventDefault();
      }}
      className={`relative overflow-hidden rounded-xl border border-[#e2e8f0] bg-[#f1f5f9] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#06b6d4] ${
        isPortrait ? 'mx-auto w-full max-w-[430px]' : ''
      } ${className}`}
    >
      {/* Hidden IME-safe soft keyboard bridge for iOS/Android typing */}
      <input
        ref={mobileInputRef}
        type="text"
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="none"
        spellCheck={false}
        aria-label="Remote keyboard input"
        onChange={handleMobileInputChange}
        onKeyDown={handleMobileInputKeyDown}
        className="pointer-events-none absolute top-0 left-0 h-px w-px opacity-0"
      />
      <canvas
        ref={canvasRef}
        width={viewportWidth}
        height={viewportHeight}
        style={{ aspectRatio: `${viewportWidth} / ${viewportHeight}` }}
        role="img"
        aria-label="Live browser view"
        onPointerDown={handlePointerDown}
        onPointerUp={handlePointerUp}
        onPointerMove={handlePointerMove}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={() => {
          touchStateRef.current = null;
        }}
        className={`block w-full touch-none select-none ${
          interactive
            ? 'cursor-auto'
            : onRequestControl
              ? 'cursor-pointer'
              : 'pointer-events-none'
        } ${hasFrame ? 'opacity-100' : 'opacity-0'}`}
      />
      {!hasFrame && (
        <div className="absolute inset-0 flex min-h-[280px] flex-col items-center justify-center gap-3 p-6 text-center sm:min-h-[420px]">
          <div className="size-6 animate-spin rounded-full border-2 border-[#e2e8f0] border-t-[#06b6d4]" />
          <p className="text-sm font-medium text-[#475569]">{loadingLabel}</p>
        </div>
      )}
    </div>
  );
}
