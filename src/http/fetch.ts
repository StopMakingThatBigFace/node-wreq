import type { RedirectEntry, RequestInput, RetryDecisionContext, WreqInit } from '../types';
import { HTTPError, RequestError } from '../errors';
import {
  runAfterResponseHooks,
  runBeforeErrorHooks,
  runBeforeRedirectHooks,
  runBeforeRequestHooks,
  runBeforeRetryHooks,
  runInitHooks,
} from '../hooks';
import {
  allocateNativeClientId,
  IMPLICIT_NATIVE_CLIENT_ID,
  isRandomBrowserMode,
} from '../native/client-cache';
import { normalizeMethod } from '../native/index';
import { nativeReleaseClient } from '../native/request';
import {
  loadCookiesIntoRequest,
  persistResponseCookies,
  readManualCookie,
} from './pipeline/cookies';
import { dispatchNativeRequest, reportStats } from './pipeline/dispatch';
import { isResponseStatusAllowed, normalizeRequestError, throwIfAborted } from './pipeline/errors';
import { mergeInputAndInit } from './pipeline/input';
import { buildNativeRequest, createRequest, resolveOptions } from './pipeline/options';
import {
  applyRedirectReferrerPolicy,
  DEFAULT_REDIRECT_REFERRER_POLICY,
  finalizeResponse,
  isRedirectResponse,
  redirectVisitKey,
  resolveRedirectLocation,
  rewriteRedirectMethod,
  stripRedirectSensitiveHeaders,
  toRedirectEntry,
} from './pipeline/redirects';
import { runRetryDelay, shouldRetryRequest } from './pipeline/retries';
import { cancelResponseBody, Response } from './response';

/** Performs an HTTP request using the native transport pipeline. */
export function fetch(
  input: string | URL | globalThis.Request,
  init?: globalThis.RequestInit
): Promise<Response>;

export function fetch(input: RequestInput, init?: WreqInit): Promise<Response>;

export async function fetch(
  input: RequestInput,
  init?: WreqInit | globalThis.RequestInit
): Promise<Response> {
  const wreqInit = init as WreqInit | undefined;
  const browser = wreqInit?.browser;

  // Calls with the same transport options share native clients, so connections and TLS sessions
  // are reused across calls the way a browser profile reuses them.
  if (typeof browser !== 'object' || browser === null || !isRandomBrowserMode(browser.mode)) {
    return fetchWithNativeClient(input, wreqInit, IMPLICIT_NATIVE_CLIENT_ID);
  }

  // A shared client would pin the first random profile for the whole process. Instead each call
  // gets its own: one random identity for all of its redirect hops and retries.
  const clientId = allocateNativeClientId();

  try {
    return await fetchWithNativeClient(input, wreqInit, clientId);
  } finally {
    nativeReleaseClient(clientId);
  }
}

/** @internal Performs a request using a reusable native client owner. */
export async function fetchWithNativeClient(
  input: RequestInput,
  init?: WreqInit,
  clientId?: number
) {
  const merged = await mergeInputAndInit(input, init);
  const state = (merged.init.context ? { ...merged.init.context } : {}) as Record<string, unknown>;

  await runInitHooks(merged.init.hooks, {
    input,
    options: merged.init,
    state,
  });

  const options = resolveOptions(merged.init);
  let request = createRequest(merged.urlInput, options);
  const redirectChain: RedirectEntry[] = [];
  // The caller's own Cookie value; jar cookies are merged into it afresh on every attempt.
  let manualCookie = options.cookieJar ? readManualCookie(request.headers) : undefined;
  const visitedRedirectRequests = new Set<string>();
  let referrerPolicy = DEFAULT_REDIRECT_REFERRER_POLICY;
  let attempt = 1;
  let pendingRetryDelay: RetryDecisionContext | undefined;

  while (true) {
    let startTime = Date.now();
    // The response currently owned by this loop: it is cancelled on any failure that does not
    // hand it to the caller through `error.response`, so its connection is not left checked out.
    let inFlight: Response | undefined;
    // Errors raised after the retry policy was already consulted for this attempt.
    let decidedError: RequestError | undefined;

    try {
      if (pendingRetryDelay) {
        const delayContext = pendingRetryDelay;

        pendingRetryDelay = undefined;

        await runRetryDelay(delayContext, options.retry, options.signal);
        startTime = Date.now();
      }

      throwIfAborted(options.signal);

      await loadCookiesIntoRequest(options.cookieJar, request, manualCookie);
      visitedRedirectRequests.add(redirectVisitKey(request));

      const shortCircuit = await runBeforeRequestHooks(options.hooks, {
        request,
        options,
        attempt,
        state,
      });

      inFlight = shortCircuit;
      inFlight ??= await dispatchNativeRequest(
        await buildNativeRequest(request, options, clientId),
        startTime,
        options.signal
      );

      if (shortCircuit) {
        inFlight.setTimings({
          startTime,
          responseStart: startTime,
          wait: 0,
          endTime: startTime,
          total: 0,
        });
      }

      const response = await runAfterResponseHooks(options.hooks, {
        request,
        options,
        attempt,
        state,
        response: inFlight,
      });

      inFlight = response;

      await reportStats(options.onStats, {
        request,
        attempt,
        timings: response.wreq.timings ?? {
          startTime,
          responseStart: startTime,
          wait: 0,
        },
        response,
      });

      await persistResponseCookies(options.cookieJar, request.url, response);

      if (isRedirectResponse(response)) {
        if (options.redirect === 'manual') {
          return finalizeResponse(response, redirectChain);
        }

        if (options.redirect === 'error') {
          decidedError = new RequestError(`Redirect encountered for ${request.url}`, {
            code: 'ERR_REDIRECT',
            request,
            response,
            attempt,
          });

          throw decidedError;
        }

        if (redirectChain.length >= options.maxRedirects) {
          decidedError = new RequestError(`Maximum redirects exceeded: ${options.maxRedirects}`, {
            code: 'ERR_TOO_MANY_REDIRECTS',
            request,
            response,
            attempt,
          });

          throw decidedError;
        }

        const nextUrl = resolveRedirectLocation(response, request.url);
        const rewritten = rewriteRedirectMethod(normalizeMethod(request.method), response.status);
        const nextRequest = rewritten.bodyDropped
          ? request._replace({
              url: nextUrl,
              method: rewritten.method,
              body: null,
            })
          : request._replace({
              url: nextUrl,
              method: rewritten.method,
            });

        stripRedirectSensitiveHeaders(
          nextRequest.headers,
          request.url,
          nextUrl,
          rewritten.bodyDropped
        );

        referrerPolicy = applyRedirectReferrerPolicy(
          nextRequest.headers,
          response,
          nextUrl,
          referrerPolicy
        );

        if (options.cookieJar) {
          // Only the caller's own cookie survives into the hop (jar cookies are re-read for the
          // new URL); stripRedirectSensitiveHeaders already removed it on a cross-origin hop.
          const manualForHop = nextRequest.headers.has('cookie') ? manualCookie : undefined;

          nextRequest.headers.delete('cookie');

          if (manualForHop !== undefined) {
            nextRequest.headers.set('cookie', manualForHop);
          }
        }

        const redirectEntry = toRedirectEntry(request.url, response, nextUrl, nextRequest.method);

        await runBeforeRedirectHooks(options.hooks, {
          request: nextRequest,
          options,
          attempt,
          state,
          response,
          redirectCount: redirectChain.length + 1,
          nextUrl,
          nextMethod: normalizeMethod(nextRequest.method),
          redirectChain: [...redirectChain, redirectEntry],
        });

        if (options.cookieJar) {
          // Whatever Cookie value the hop carries now (possibly set by a beforeRedirect hook) is
          // the manual part from here on.
          manualCookie = readManualCookie(nextRequest.headers);

          await loadCookiesIntoRequest(options.cookieJar, nextRequest, manualCookie);
        }

        if (visitedRedirectRequests.has(redirectVisitKey(nextRequest))) {
          decidedError = new RequestError(`Redirect loop detected for ${nextRequest.url}`, {
            code: 'ERR_REDIRECT_LOOP',
            request,
            response,
            attempt,
          });

          throw decidedError;
        }

        await cancelResponseBody(response);
        inFlight = undefined;

        redirectChain.push({
          ...redirectEntry,
          toUrl: nextRequest.url,
          method: normalizeMethod(nextRequest.method),
        });

        request = nextRequest;
        continue;
      }

      const nextAttempt = attempt + 1;
      const retryContext: RetryDecisionContext = {
        request,
        options,
        attempt: nextAttempt,
        state,
        response,
      };

      if (await shouldRetryRequest(retryContext, options.retry)) {
        const retryError = new HTTPError(
          `Request failed with status ${response.status}`,
          response.status,
          {
            request,
            response,
            attempt,
          }
        );

        await runBeforeRetryHooks(options.hooks, {
          request,
          options,
          attempt: nextAttempt,
          state,
          error: retryError,
          response,
        });

        await cancelResponseBody(response);
        inFlight = undefined;
        pendingRetryDelay = { ...retryContext, error: retryError };
        attempt = nextAttempt;
        continue;
      }

      if (!isResponseStatusAllowed(response.status, options)) {
        decidedError = new HTTPError(
          `Request failed with status ${response.status}`,
          response.status,
          {
            request,
            response,
            attempt,
          }
        );

        throw decidedError;
      }

      return finalizeResponse(response, redirectChain);
    } catch (error: unknown) {
      const normalizedError = normalizeRequestError(error, request, attempt);

      if (inFlight && normalizedError.response !== inFlight) {
        await cancelResponseBody(inFlight);
      }

      let finalError: Error;

      try {
        const errorEndTime = Date.now();

        await reportStats(options.onStats, {
          request,
          attempt,
          timings: {
            startTime,
            responseStart: errorEndTime,
            wait: errorEndTime - startTime,
            endTime: errorEndTime,
            total: errorEndTime - startTime,
          },
          error: normalizedError,
          response: normalizedError.response,
        });

        const nextAttempt = attempt + 1;
        const retryContext: RetryDecisionContext = {
          request,
          options,
          attempt: nextAttempt,
          state,
          error: normalizedError,
          response: normalizedError.response,
        };

        const alreadyDecided = decidedError !== undefined && error === decidedError;

        if (!alreadyDecided && (await shouldRetryRequest(retryContext, options.retry))) {
          await runBeforeRetryHooks(options.hooks, {
            request,
            options,
            attempt: nextAttempt,
            state,
            error: normalizedError,
            response: normalizedError.response,
          });

          await cancelResponseBody(normalizedError.response);
          pendingRetryDelay = retryContext;
          attempt = nextAttempt;
          continue;
        }

        finalError = await runBeforeErrorHooks(options.hooks, {
          request,
          options,
          attempt,
          state,
          error: normalizedError,
        });
      } catch (callbackError: unknown) {
        // A throwing onStats/shouldRetry/hook replaces the error, so nobody can read the response
        // attached to the original one any more.
        await cancelResponseBody(normalizedError.response);
        throw callbackError;
      }

      throw finalError;
    }
  }
}
