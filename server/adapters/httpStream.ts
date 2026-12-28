export function makeAbortError(message = 'Turn interrupted by human conductor.'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

export interface TimeoutSignalHandle {
  signal: AbortSignal;
  didTimeout: () => boolean;
  cleanup: () => void;
}

/**
 * Combines a caller AbortSignal with a hard request/stream timeout.
 */
export function createTimeoutAbortSignal(
  parentSignal: AbortSignal,
  timeoutMs = 180_000
): TimeoutSignalHandle {
  const controller = new AbortController();
  let timedOut = false;

  const onParentAbort = () => {
    controller.abort(parentSignal.reason ?? makeAbortError());
  };

  if (parentSignal.aborted) {
    onParentAbort();
  } else {
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }

  const timer = setTimeout(() => {
    timedOut = true;
    const err = new Error(`Provider HTTP request timed out after ${timeoutMs}ms.`);
    err.name = 'TimeoutError';
    controller.abort(err);
  }, timeoutMs);
  timer.unref();

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      parentSignal.removeEventListener('abort', onParentAbort);
    },
  };
}

/**
 * Reads an HTTP UTF-8 line stream (SSE or NDJSON) safely:
 * - checks abort between chunks
 * - flushes decoder and trailing partial line on EOF
 * - always cancels the reader in `finally` to avoid leaking sockets
 */
export async function readLineStream(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  onLine: (line: string) => void
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (true) {
      if (signal.aborted) {
        throw signal.reason instanceof Error ? signal.reason : makeAbortError();
      }
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        onLine(line);
      }
    }

    buffer += decoder.decode();
    if (buffer.trim()) {
      for (const line of buffer.split('\n')) {
        if (line.trim()) onLine(line);
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
