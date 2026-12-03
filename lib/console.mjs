// DuMate console (console.bce.baidu.com) calls and the gateway-token cache.
//
// A plain GET with the cookie header works; POST additionally needs a
// domain-filtered cookie header, the csrftoken, and XHR headers. Both refuse
// to follow redirects (an expired session is a 302 to an HTML login page) so
// expiry can be surfaced as signIn=expired instead of a generic network error.
import { CONSOLE_BASE, UA } from "./config.mjs";
import { buildCookieHeader, extractCsrfToken } from "./cookies.mjs";

const TOKEN_TTL_MS = 60 * 60 * 1000; // refresh hourly; server gives ~14h

export function htmlSignInError() {
  const err = new Error("DuMate 登录态已失效（接口返回登录页），请重新登录");
  err.signIn = "expired";
  return err;
}

export function consoleError(payload, fallback) {
  const msg = typeof payload?.message === "string" ? payload.message : JSON.stringify(payload?.message ?? "");
  const err = new Error(`DuMate 接口错误: ${msg || fallback}`);
  if (/登录凭证|重新登录|login/i.test(msg)) err.signIn = "expired";
  return err;
}

async function parseResponse(res, label) {
  if (res.status >= 300 && res.status < 400) throw htmlSignInError();
  const text = await res.text();
  let payload = null;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = null;
  }
  if (payload === null || typeof payload !== "object") {
    if (/登录|login|<!DOCTYPE|<html/i.test(text.slice(0, 500))) throw htmlSignInError();
    throw new Error(`DuMate ${label} HTTP ${res.status} 非 JSON 响应`);
  }
  if (!res.ok) throw new Error(`DuMate ${label} HTTP ${res.status}`);
  if (payload?.code !== 0 || payload?.success === false) throw consoleError(payload, `code=${payload?.code}`);
  return payload?.result;
}

export async function consoleGet(path, cookieStr) {
  const res = await fetch(`${CONSOLE_BASE}${path}`, {
    headers: {
      Cookie: cookieStr,
      "User-Agent": UA,
      Accept: "application/json",
      Referer: `${CONSOLE_BASE}/`,
    },
    redirect: "manual",
    signal: AbortSignal.timeout(20_000),
  });
  return parseResponse(res, "console");
}

export async function consolePost(path, body, cookies) {
  const cookieStr = buildCookieHeader(cookies, "console.bce.baidu.com");
  const csrftoken = extractCsrfToken(cookies, "console.bce.baidu.com");
  const res = await fetch(`${CONSOLE_BASE}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Requested-With": "XMLHttpRequest",
      Origin: CONSOLE_BASE,
      Referer: `${CONSOLE_BASE}/`,
      Cookie: cookieStr,
      csrftoken,
      "User-Agent": UA,
      Accept: "application/json",
    },
    body: JSON.stringify(body ?? {}),
    redirect: "manual",
    signal: AbortSignal.timeout(20_000),
  });
  return parseResponse(res, "console");
}

// Single-flight token cache keyed by the exact cookie header, so distinct
// accounts never share a token.
const tokenCache = new Map();

export async function fetchGatewayToken(cookieHeader) {
  const cached = tokenCache.get(cookieHeader);
  if (cached && Date.now() < cached.expiresAt - 5 * 60_000) return cached;

  const pendingKey = cookieHeader + "\u0000pending";
  let pending = tokenCache.get(pendingKey);
  if (!pending) {
    pending = (async () => {
      const result = await consoleGet("/api/dumate/app/token/get", cookieHeader);
      const token = String(result?.token ?? "");
      if (!token) throw new Error("DuMate 未返回 gateway token");
      const expiresAt = result?.expired_at ? Date.parse(result.expired_at) : Date.now() + TOKEN_TTL_MS;
      return {
        token,
        expiresAt: Number.isFinite(expiresAt) && expiresAt > Date.now() ? expiresAt : Date.now() + TOKEN_TTL_MS,
      };
    })().finally(() => tokenCache.delete(pendingKey));
    tokenCache.set(pendingKey, pending);
  }
  const next = await pending;
  tokenCache.set(cookieHeader, next);
  return next;
}

export function clearGatewayToken(cookieHeader) {
  tokenCache.delete(cookieHeader);
}
