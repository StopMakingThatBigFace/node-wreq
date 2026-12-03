import type { BodyInit, ResolvedRetryOptions, RetryDecisionContext } from '../../types';
import { AbortError } from '../../errors';
import { Request } from '../request';
import { inferErrorCode } from './errors';

async function sleep(delayMs: number, signal?: AbortSignal | null): Promise<void> {
  if (signal?.aborted) {
    throw new AbortError(undefined, { cause: signal.reason });
  }

  if (!(delayMs > 0)) {
    return;
  }

  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AbortError(undefined, { cause: signal?.reason }));
    };

    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);

    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// Bodies backed by a ReadableStream or an (async) iterable can be read only once. Every other
// body type (strings, bytes, Blob, FormData, URLSearchParams) is re-encoded for each attempt.
function isOneShotBody(body: BodyInit | null | undefined): boolean {
  if (body === undefined || body === null || typeof body === 'string') {
    return false;
  }

  if (
    (typeof Blob !== 'undefined' && body instanceof Blob) ||
    (typeof FormData !== 'undefined' && body instanceof FormData) ||
    body instanceof URLSearchParams ||
    body instanceof ArrayBuffer ||
    ArrayBuffer.isView(body)
  ) {
    return false;
  }

  return true;
}

function canReplayBody(request: Request, body: BodyInit | null | undefined): boolean {
  if (!isOneShotBody(body)) {
    return true;
  }

  return !request.bodyUsed && request.body?.locked !== true;
}

export async function shouldRetryRequest(
  context: RetryDecisionContext,
  retry: ResolvedRetryOptions
): Promise<boolean> {
  if (context.attempt > retry.limit + 1) {
    return false;
  }

  // An abort is the caller's decision (including `AbortSignal.timeout()`), never a transient
  // failure, whatever `errorCodes` says.
  if (context.options.signal?.aborted) {
    return false;
  }

  const method = String(context.request.method).toUpperCase();

  if (!retry.methods.some((candidate) => String(candidate).toUpperCase() === method)) {
    return false;
  }

  if (context.response) {
    if (!retry.statusCodes.includes(context.response.status)) {
      return false;
    }
  } else {
    const code = inferErrorCode(context.error);

    if (!code || !retry.errorCodes.includes(code)) {
      return false;
    }
  }

  // Re-sending a streamed body that was already (partly) uploaded would fail with
  // "body already used" and hide the real error, so such requests are not retried.
  if (!canReplayBody(context.request, context.options.body)) {
    return false;
  }

  if (!retry.shouldRetry) {
    return true;
  }

  return retry.shouldRetry(context);
}

export async function runRetryDelay(
  context: RetryDecisionContext,
  retry: ResolvedRetryOptions,
  signal?: AbortSignal | null
): Promise<void> {
  if (!retry.backoff) {
    return;
  }

  const delay = await retry.backoff(context);

  await sleep(delay, signal);
}
