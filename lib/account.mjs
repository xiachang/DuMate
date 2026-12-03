// Multi-account bookkeeping.
//
// The bug this fixes: the earlier plugin's `refresh` copied whatever account
// the desktop app was currently on into a seat regardless of which account the
// seat actually was, so adding/switching an account overwrote another one and
// it "went invalid". Here every seat is bound to an identity (bceAccountId /
// bceUserId) and a desktop cookie jar is only adopted when that identity
// matches. A small per-account snapshot backstops seats whose cookie jar is not
// on disk, so switching the desktop app never blanks another account.
import { readFileSync, writeFileSync, mkdirSync, renameSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { cookieHeaderOf } from "./cookies.mjs";

const SNAP_DIR = "magpie-dumate";
const SNAP_FILE = "accounts.json";

export function identityOf(auth) {
  return {
    accountId: String(auth?.accountId ?? ""),
    uid: String(auth?.uid ?? auth?.accountId ?? ""),
    name: String(auth?.name ?? ""),
  };
}

export function sameAccount(a, b) {
  const x = identityOf(a);
  const y = identityOf(b);
  if (x.accountId && y.accountId && x.accountId === y.accountId) return true;
  if (x.uid && y.uid && x.uid === y.uid) return true;
  return false;
}

function storeBase(stateDir) {
  return stateDir || join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "magpie");
}

function snapshotFile(stateDir) {
  return join(storeBase(stateDir), SNAP_DIR, SNAP_FILE);
}

export function readSnapshots(stateDir) {
  try {
    return JSON.parse(readFileSync(snapshotFile(stateDir), "utf8")) ?? {};
  } catch {
    return {};
  }
}

function writeSnapshots(stateDir, data) {
  try {
    const file = snapshotFile(stateDir);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${randomUUID()}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, file);
  } catch {
    // A read-only config dir must never break sign-in.
  }
}

export function rememberCookies(stateDir, auth, cookies) {
  if (!Array.isArray(cookies) || !cookies.length) return;
  const id = identityOf(auth);
  const key = id.uid || id.accountId;
  if (!key) return;
  const data = readSnapshots(stateDir);
  data[key] = { accountId: id.accountId, uid: id.uid, name: id.name, cookies, at: Date.now() };
  writeSnapshots(stateDir, data);
}

export function snapshotCookies(stateDir, auth) {
  const id = identityOf(auth);
  const data = readSnapshots(stateDir);
  const hit = data[id.uid || id.accountId];
  return hit && Array.isArray(hit.cookies) && hit.cookies.length ? hit.cookies : null;
}

// The cookies to use for a seat: its own live jar, else the last snapshot.
export function seatCookies(auth, { stateDir } = {}) {
  if (Array.isArray(auth?.cookies) && auth.cookies.length) return auth.cookies;
  return snapshotCookies(stateDir, auth);
}

export function signInError(auth) {
  const err = new Error(
    auth?.source === "desktop"
      ? "DuMate 桌面端登录态已失效，请在百度搭子重新登录后在此重新登录"
      : "DuMate 登录态已失效，请重新登录",
  );
  err.signIn = "expired";
  return err;
}

// Returns the fields to merge into the seat, or undefined to leave it as-is.
// `desktop` is the account read from the app right now (may be a different
// account than this seat — in which case we must NOT adopt it).
export function refreshOutcome({ auth, desktop, stateDir } = {}) {
  if (auth?.type !== "oauth" || auth.source !== "desktop") return undefined;
  if (!desktop || !Array.isArray(desktop.cookies) || !desktop.cookies.length) return undefined;
  if (!sameAccount(auth, desktop)) return undefined;

  const oldHeader = cookieHeaderOf(auth.cookies ?? []);
  const newHeader = cookieHeaderOf(desktop.cookies);
  if (newHeader === oldHeader) return undefined;

  rememberCookies(stateDir, auth, desktop.cookies);
  return {
    access: "cookie:" + newHeader,
    refresh: "",
    expires: 0,
    source: "desktop",
    accountId: desktop.accountId || auth.accountId,
    uid: desktop.uid || auth.uid,
    name: desktop.name || auth.name || "",
    cookies: desktop.cookies,
  };
}
