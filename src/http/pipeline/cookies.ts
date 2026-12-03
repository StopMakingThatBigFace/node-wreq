import type { CookieJar } from '../../types';
import { Headers } from '../../headers';
import { Request } from '../request';
import { Response } from '../response';

export function toCookieOriginUrl(url: string): string {
  const cookieUrl = new URL(url);

  if (cookieUrl.protocol === 'ws:') {
    cookieUrl.protocol = 'http:';
  } else if (cookieUrl.protocol === 'wss:') {
    cookieUrl.protocol = 'https:';
  }

  return cookieUrl.href;
}

/** Returns the caller-supplied `Cookie` header value(s) joined into one cookie string. */
export function readManualCookie(headers: Headers): string | undefined {
  const values = headers
    .toTuples()
    .filter(([name]) => name.trim().toLowerCase() === 'cookie')
    .map(([, value]) => value.trim())
    .filter((value) => value !== '');

  return values.length > 0 ? values.join('; ') : undefined;
}

function cookiePairName(pair: string): string {
  const separator = pair.indexOf('=');

  return (separator === -1 ? pair : pair.slice(0, separator)).trim();
}

/**
 * Writes the jar's cookies for `request.url` plus the caller's own `Cookie` value into one
 * `Cookie` header. Jar cookies go first; a manual pair whose name the jar already provides is
 * dropped, so a cookie the server (re)set during the request wins over a stale hand-written one.
 * The header is rebuilt from `manualCookie` every time, so retries and redirect hops never
 * accumulate duplicate jar cookies.
 */
export async function loadCookiesIntoRequest(
  cookieJar: CookieJar | undefined,
  request: Request,
  manualCookie: string | undefined
): Promise<void> {
  if (!cookieJar) {
    return;
  }

  const cookies = await cookieJar.getCookies(request.url);
  const pairs = cookies.map((cookie) => `${cookie.name}=${cookie.value}`);
  const jarNames = new Set(cookies.map((cookie) => cookie.name));

  for (const pair of manualCookie?.split(';') ?? []) {
    const trimmed = pair.trim();

    if (trimmed !== '' && !jarNames.has(cookiePairName(trimmed))) {
      pairs.push(trimmed);
    }
  }

  if (pairs.length === 0) {
    request.headers.delete('cookie');

    return;
  }

  // Keep the caller's spelling of the header name; otherwise spell it `Cookie` as browsers do
  // (the name only shows on HTTP/1.1).
  const existingName = request.headers
    .toTuples()
    .find(([name]) => name.trim().toLowerCase() === 'cookie')?.[0];

  request.headers.set(existingName ?? 'Cookie', pairs.join('; '));
}

export async function loadCookiesIntoHeaders(
  cookieJar: CookieJar | undefined,
  url: string,
  headers: Headers
): Promise<void> {
  if (!cookieJar || headers.has('cookie')) {
    return;
  }

  const cookies = await cookieJar.getCookies(toCookieOriginUrl(url));

  if (cookies.length === 0) {
    return;
  }

  headers.set('Cookie', cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join('; '));
}

export async function persistResponseCookies(
  cookieJar: CookieJar | undefined,
  requestUrl: string,
  response: Response
): Promise<void> {
  if (!cookieJar) {
    return;
  }

  if (response.wreq.setCookies.length > 0) {
    for (const cookie of response.wreq.setCookies) {
      await cookieJar.setCookie(cookie, requestUrl);
    }

    return;
  }

  for (const [name, value] of Object.entries(response.wreq.cookies)) {
    await cookieJar.setCookie(`${name}=${value}`, requestUrl);
  }
}
