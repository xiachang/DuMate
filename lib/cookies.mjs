// Read DuMate's on-disk sign-in and turn it into cookie arrays.
//
// The desktop app (Electron) keeps <userData>/auth.json with accountProfiles[].
// While signed in it also keeps the encrypted cookie jars:
//   * auth.json.cookies              — the *active* account's jar (base64)
//   * accountProfiles[i].encryptedCookies — that profile's own jar, when present
// Both are AES-256-GCM, key in <userData>/.cookie-key (32 bytes), cipher layout
// iv(12) + tag(16) + ciphertext. Reading every profile individually is what
// lets several accounts coexist without switching the desktop app.
import { createDecipheriv } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { desktopUserDataDir } from "./paths.mjs";

export const REQUIRED_COOKIES = ["bce-sessionid"];

export function cookieHeaderOf(cookies) {
  return (cookies ?? []).map((c) => `${c.name}=${c.value}`).join("; ");
}

function decryptCookieField(base64, key) {
  const buf = Buffer.from(String(base64), "base64");
  if (buf.length < 28) throw new Error("cookie cipher too short");
  const decipher = createDecipheriv("aes-256-gcm", key, buf.subarray(0, 12));
  decipher.setAuthTag(buf.subarray(12, 28));
  const plain = Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString("utf8");
  const arr = JSON.parse(plain);
  if (!Array.isArray(arr)) throw new Error("cookie payload is not an array");
  return arr;
}

function readCookieKey(dir) {
  const key = readFileSync(join(dir, ".cookie-key"));
  if (key.length !== 32) throw new Error("bad .cookie-key length");
  return key;
}

function identOf(profile) {
  return {
    accountId: String(profile?.bceAccountId ?? profile?.bceUserId ?? ""),
    uid: String(profile?.bceUserId ?? profile?.bceAccountId ?? ""),
    name: String(profile?.displayName ?? ""),
    profileId: String(profile?.profileId ?? ""),
  };
}

// Returns every account the desktop knows about, each with its decrypted
// cookies when available (null when this profile has no jar on disk).
export function readDesktopAccounts({ userDataDir = desktopUserDataDir() } = {}) {
  let auth;
  let key;
  try {
    auth = JSON.parse(readFileSync(join(userDataDir, "auth.json"), "utf8"));
    key = readCookieKey(userDataDir);
  } catch {
    return { accounts: [], activeProfileId: "" };
  }

  const profiles = Array.isArray(auth?.accountProfiles) ? auth.accountProfiles : [];
  const accounts = [];
  for (const p of profiles) {
    let cookies = null;
    if (typeof p?.encryptedCookies === "string" && p.encryptedCookies) {
      try {
        cookies = decryptCookieField(p.encryptedCookies, key);
      } catch {
        cookies = null;
      }
    }
    accounts.push({ ...identOf(p), cookies });
  }

  // Top-level cookies hold the active account's jar; attach it to its profile.
  if (typeof auth?.cookies === "string" && auth.cookies) {
    let cookies = null;
    try {
      cookies = decryptCookieField(auth.cookies, key);
    } catch {
      cookies = null;
    }
    if (cookies) {
      const active = profiles.find((p) => p.profileId === auth.activeProfileId) ?? profiles[0];
      const ident = active ? identOf(active) : { accountId: "", uid: "", name: "", profileId: "" };
      const existing = accounts.find(
        (a) => (ident.accountId && a.accountId === ident.accountId) || (ident.uid && a.uid === ident.uid),
      );
      if (existing) {
        // The top-level slot mirrors the active account and is the freshest.
        existing.cookies = cookies;
      } else {
        accounts.push({ ...ident, cookies });
      }
    }
  }

  return { accounts, activeProfileId: String(auth?.activeProfileId ?? "") };
}

// The active account (or the first one) that actually has cookies; null when
// the desktop is signed out (auth.json without any cookie jar).
export function readDesktopLogin(opts) {
  const { accounts, activeProfileId } = readDesktopAccounts(opts);
  const usable = accounts.filter((a) => Array.isArray(a.cookies) && a.cookies.length);
  if (!usable.length) return null;
  return usable.find((a) => a.profileId === activeProfileId) ?? usable[0];
}

// Parse a pasted "name=value; name2=value2" string. Pasted strings carry no
// domain; ".baidu.com" matches every host we call.
export function parseCookieString(raw) {
  const out = [];
  for (const part of String(raw ?? "").split(/;\s*/)) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    let value = part.slice(idx + 1).trim();
    if (!name) continue;
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    out.push({ name, value, domain: ".baidu.com" });
  }
  return out;
}

// Serialize cookies for a hostname the way DuMate does: domain-filter, strip
// quotes, re-quote values containing : | ; = or whitespace.
export function buildCookieHeader(cookies, hostname) {
  const matched = (cookies ?? []).filter((c) => {
    if (!c.domain) return true;
    const domain = c.domain.startsWith(".") ? c.domain.slice(1) : c.domain;
    return hostname === domain || hostname.endsWith("." + domain);
  });
  return matched
    .map((c) => {
      let val = String(c.value ?? "").replace(/^["']+|["']+$/g, "");
      if (/[:|;=\s]/.test(val)) val = `"${val}"`;
      return `${c.name}=${val}`;
    })
    .join("; ");
}

// csrftoken comes from the bce-user-info cookie for the target host.
export function extractCsrfToken(cookies, hostname) {
  const hit = (cookies ?? []).find((c) => {
    if (c.name !== "bce-user-info") return false;
    if (!hostname || !c.domain) return false;
    const domain = c.domain.startsWith(".") ? c.domain.slice(1) : c.domain;
    return hostname === domain || hostname.endsWith("." + domain);
  });
  return hit ? String(hit.value ?? "").replace(/^["']+|["']+$/g, "") : "";
}

export const _internals = { decryptCookieField, identOf };
