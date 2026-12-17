import { test } from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { _internal } from "../index.mjs";
import {
  parseCookieString,
  buildCookieHeader,
  extractCsrfToken,
  readDesktopAccounts,
  readDesktopLogin,
  _internals as cookieInternals,
} from "../lib/cookies.mjs";
import { identityOf, sameAccount, refreshOutcome, seatCookies, rememberCookies, snapshotCookies } from "../lib/account.mjs";
import { desktopUserDataDir } from "../lib/paths.mjs";
import { importModels, filterLiveModels } from "../lib/models.mjs";
import { buildImagePayload, imageModel, isImagesUrl, IMAGE_MODELS } from "../lib/images.mjs";
import { normalizeReasoningBody } from "../lib/reasoning.mjs";
import { DuMatePlugin } from "../index.mjs";

// Keep runtime snapshot writes out of the real ~/.config/magpie during tests.
process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), "dumate-cfg-"));

// ---- cookie helpers -------------------------------------------------------
test("parseCookieString handles quoting and whitespace", () => {
  const cookies = parseCookieString('BDUSS="abc"; bce-sessionid=xyz;  weird=a%20b');
  assert.equal(cookies.length, 3);
  assert.deepEqual(cookies[0], { name: "BDUSS", value: "abc", domain: ".baidu.com" });
  assert.equal(cookies[1].name, "bce-sessionid");
});

test("buildCookieHeader filters by domain and re-quotes", () => {
  const cookies = [
    { name: "a", value: "1", domain: ".baidu.com" },
    { name: "b", value: "has space", domain: ".baidu.com" },
    { name: "c", value: "x", domain: ".other.com" },
  ];
  const header = buildCookieHeader(cookies, "console.bce.baidu.com");
  assert.ok(header.includes("a=1"));
  assert.ok(header.includes('b="has space"'));
  assert.ok(!header.includes("c=x"));
});

test("extractCsrfToken reads bce-user-info for the host", () => {
  const cookies = [{ name: "bce-user-info", value: '"tok"', domain: ".bce.baidu.com" }];
  assert.equal(extractCsrfToken(cookies, "console.bce.baidu.com"), "tok");
});

// ---- AES-GCM desktop auth fixture ----------------------------------------
function makeAuthFixture() {
  const dir = mkdtempSync(join(tmpdir(), "dumate-test-"));
  const key = randomBytes(32);
  writeFileSync(join(dir, ".cookie-key"), key);
  const enc = (cookies) => {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const ct = Buffer.concat([cipher.update(JSON.stringify(cookies), "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([iv, tag, ct]).toString("base64");
  };
  const activeCookies = [{ name: "bce-sessionid", value: "AAA", domain: ".baidu.com" }];
  const secondCookies = [{ name: "bce-sessionid", value: "BBB", domain: ".baidu.com" }];
  const auth = {
    activeProfileId: "p1",
    cookies: enc(activeCookies),
    accountProfiles: [
      { profileId: "p1", bceAccountId: "acct-1", bceUserId: "uid-1", displayName: "甲", encryptedCookies: enc(activeCookies) },
      { profileId: "p2", bceAccountId: "acct-2", bceUserId: "uid-2", displayName: "乙", encryptedCookies: enc(secondCookies) },
      { profileId: "p3", bceAccountId: "acct-3", bceUserId: "uid-3", displayName: "丙" },
    ],
  };
  writeFileSync(join(dir, "auth.json"), JSON.stringify(auth));
  return { dir, activeCookies, secondCookies };
}

test("readDesktopAccounts decrypts each profile independently", () => {
  const { dir, activeCookies, secondCookies } = makeAuthFixture();
  try {
    const { accounts, activeProfileId } = readDesktopAccounts({ userDataDir: dir });
    assert.equal(activeProfileId, "p1");
    const a = accounts.find((x) => x.accountId === "acct-1");
    const b = accounts.find((x) => x.accountId === "acct-2");
    const c = accounts.find((x) => x.accountId === "acct-3");
    assert.equal(a.cookies[0].value, activeCookies[0].value);
    assert.equal(b.cookies[0].value, secondCookies[0].value);
    assert.equal(c.cookies, null);
    const active = readDesktopLogin({ userDataDir: dir });
    assert.equal(active.accountId, "acct-1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- multi-account refresh guard -----------------------------------------
test("identityOf / sameAccount bind on accountId or uid", () => {
  assert.ok(sameAccount({ accountId: "x", uid: "" }, { accountId: "x", uid: "y" }));
  assert.ok(sameAccount({ accountId: "", uid: "u" }, { accountId: "", uid: "u" }));
  assert.ok(!sameAccount({ accountId: "x" }, { accountId: "z" }));
});

test("refreshOutcome adopts only the same desktop account", () => {
  const auth = {
    type: "oauth",
    source: "desktop",
    accountId: "acct-1",
    uid: "uid-1",
    cookies: [{ name: "bce-sessionid", value: "OLD" }],
  };
  const same = { accountId: "acct-1", uid: "uid-1", name: "甲", cookies: [{ name: "bce-sessionid", value: "NEW" }] };
  const other = { accountId: "acct-2", uid: "uid-2", name: "乙", cookies: [{ name: "bce-sessionid", value: "ZZZ" }] };
  const out = refreshOutcome({ auth, desktop: same });
  assert.ok(out);
  assert.equal(out.cookies[0].value, "NEW");
  assert.equal(refreshOutcome({ auth, desktop: other }), undefined);
  assert.equal(refreshOutcome({ auth: { ...auth, source: "browser" }, desktop: same }), undefined);
  assert.equal(refreshOutcome({ auth, desktop: { ...same, cookies: auth.cookies } }), undefined);
});

test("seatCookies falls back to the per-account snapshot", () => {
  const stateDir = mkdtempSync(join(tmpdir(), "dumate-state-"));
  try {
    const auth = { type: "oauth", accountId: "acct-9", uid: "uid-9", cookies: [] };
    rememberCookies(stateDir, auth, [{ name: "bce-sessionid", value: "SNAP" }]);
    assert.equal(snapshotCookies(stateDir, auth)[0].value, "SNAP");
    assert.equal(seatCookies(auth, { stateDir })[0].value, "SNAP");
    // a live jar always wins over the snapshot
    const live = { ...auth, cookies: [{ name: "bce-sessionid", value: "LIVE" }] };
    assert.equal(seatCookies(live, { stateDir })[0].value, "LIVE");
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

// ---- models --------------------------------------------------------------
test("importModels keeps image modalities and excludes internal routers", () => {
  const config = {
    provider: {
      QianfanPersonalQuota: {
        models: {
          "model-text": { id: "model-text", limit: { context: 1000, output: 100 }, modalities: { input: ["text", "image"] } },
          "dumate-image0.1": { id: "dumate-image0.1", limit: { context: 1000, output: 100 }, modalities: { input: ["text"] } },
          "model-routing": { id: "model-routing", limit: { context: 10, output: 10 }, modalities: { input: ["text"] } },
          "kimi-k3": { id: "kimi-k3", limit: { context: 1000, output: 100 }, modalities: { input: ["text", "image", "video"] } },
        },
      },
    },
  };
  const { models, excluded } = importModels(config);
  assert.ok(models["kimi-k3"]);
  assert.ok(models["kimi-k3"].attachment === true);
  assert.ok(models["kimi-k3"].modalities.input.includes("image"));
  assert.ok(models["model-text"]);
  assert.ok(!models["dumate-image0.1"], "image model excluded from chat import");
  assert.ok(!models["model-routing"], "internal router excluded");
  assert.ok(excluded >= 2);
});

test("toOpenCodeModel marks image model output.image", () => {
  const m = _internal.toOpenCodeModel("dumate-image0.1", {
    name: "img",
    limit: { context: 1000, output: 100 },
    modalities: { input: ["text"], output: ["image"] },
  });
  assert.equal(m.capabilities.output.image, true);
  assert.equal(m.capabilities.output.text, false);
  assert.equal(m.api.url, "https://dumate-svc.baidu.com/gateway/apis/v1");
  const chat = _internal.toOpenCodeModel("kimi-k3", { modalities: { input: ["text", "image"], output: ["text"] } });
  assert.equal(chat.capabilities.input.image, true);
  assert.equal(chat.capabilities.toolcall, true);
  // alias key must stay the selector id; api.id carries the real gateway id
  const alias = _internal.toOpenCodeModel("glm-5", { id: "model-text", name: "glm-5", modalities: { input: ["text"], output: ["text"] } });
  assert.equal(alias.id, "glm-5");
  assert.equal(alias.api.id, "model-text");
});

// ---- images --------------------------------------------------------------
test("buildImagePayload maps an OpenAI body to a DuMate v3 submit payload", () => {
  const { endpoint, payload } = buildImagePayload("dumate-image2.2", { prompt: "a cat", size: "1024x1024" });
  assert.ok(endpoint.endsWith("/v2/tools/dumate/image_generate_v3/async"));
  assert.equal(payload.query, "a cat");
  assert.equal(payload.model, "dumate-image2.2");
  assert.equal(payload.size, "1024x1024");
  assert.equal(payload.maxImagesNum, 1);

  const p2 = buildImagePayload("dumate/dumate-image2.2", { prompt: "x" }).payload; // provider-prefixed id tolerated
  assert.equal(p2.resolution, "2K");
  assert.equal(p2.aspectRatio, "1:1");

  assert.equal(buildImagePayload(undefined, { prompt: "x" }).modelId, "dumate-image2.2"); // default
  assert.throws(() => buildImagePayload("dumate-image2.2", {}), /prompt/);
});

test("image model exposes output.image capability and supported models", () => {
  const m = imageModel("dumate-image2.2");
  assert.equal(m.capabilities.output.image, true);
  assert.equal(m.capabilities.output.text, false);
  assert.ok(IMAGE_MODELS["dumate-image2.2"] && IMAGE_MODELS["dumate-image2.1"] && IMAGE_MODELS["dumate-image1.2"]);
});

test("isImagesUrl detects the OpenAI images path", () => {
  assert.ok(isImagesUrl("https://dumate-svc.baidu.com/gateway/apis/v1/images/generations"));
  assert.ok(!isImagesUrl("https://dumate-svc.baidu.com/gateway/apis/v1/chat/completions"));
});

test("filterLiveModels keeps usable models and drops internal/ocr/image", () => {
  const out = filterLiveModels([
    { id: "deepseek-v41-flash", limit: { input: 1000, output: 100 }, modalities: { input: ["text", "image"], output: ["text"] }, thinking: { mode: "never" } },
    { id: "model-routing", limit: { input: 10, output: 10 }, modalities: { input: ["text"], output: ["text"] } },
    { id: "dumate-image0.1", limit: { input: 10, output: 10 }, modalities: { input: ["text"], output: ["text"] } },
    { id: "qianfan-ocr", limit: { input: 10, output: 10 }, modalities: { input: ["text"], output: ["text"] } },
    { id: "kimi-k3", limit: { input: 1000, output: 100 }, modalities: { input: ["text", "image", "video"], output: ["text"] }, thinking: { mode: "think" } },
  ]);
  assert.ok(out["deepseek-v41-flash"]);
  assert.equal(out["deepseek-v41-flash"].attachment, true);
  assert.ok(out["kimi-k3"]);
  assert.equal(out["kimi-k3"].reasoning, true);
  assert.ok(!out["model-routing"]);
  assert.ok(!out["dumate-image0.1"]);
  assert.ok(!out["qianfan-ocr"]);
});

test("image models are enabled by default and can be disabled", async () => {
  const on = await DuMatePlugin({}, {});
  const cfg = {};
  await on.config(cfg);
  assert.ok(cfg.provider.dumate.models["dumate-image2.2"], "image model on by default");

  const off = await DuMatePlugin({}, { enableImage: false });
  const cfg2 = {};
  await off.config(cfg2);
  assert.ok(!cfg2.provider.dumate.models["dumate-image2.2"], "image model disabled via option");
});

// ---- gateway token retry -------------------------------------------------
const CHAT_URL = "https://dumate-svc.baidu.com/gateway/apis/v1/chat/completions";
const chatBody = JSON.stringify({ model: "kimi-k3", messages: [{ role: "user", content: "hi" }] });

function stubGateway({ cookieValue, chatStatus, tokens = ["tok-1", "tok-2"] }) {
  const auth = {
    type: "oauth",
    source: "browser",
    accountId: "acct-" + cookieValue,
    uid: "acct-" + cookieValue,
    name: "T",
    cookies: [{ name: "bce-sessionid", value: cookieValue, domain: ".baidu.com" }],
  };
  const calls = { token: 0, chat: [], };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    if (url.includes("/api/dumate/app/token/get")) {
      calls.token++;
      const token = tokens[Math.min(calls.token, tokens.length) - 1];
      return new Response(
        JSON.stringify({ code: 0, result: { token, expired_at: new Date(Date.now() + 3600_000).toISOString() } }),
        { status: 200 },
      );
    }
    const authz = new Headers(init.headers).get("authorization");
    calls.chat.push(authz);
    if (chatStatus(authz, calls.chat.length) === 401) return new Response("unauthorized", { status: 401 });
    return new Response(JSON.stringify({ choices: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  return { auth, calls, restore: () => { globalThis.fetch = realFetch; } };
}

test("chat retries once with a fresh gateway token after a 401", async () => {
  const plugin = await DuMatePlugin({}, {});
  const stub = stubGateway({ cookieValue: "retry-once-AAA", chatStatus: (authz) => (authz === "Bearer tok-1" ? 401 : 200) });
  try {
    const loader = await plugin.auth.loader(async () => stub.auth);
    const res = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: chatBody,
    });
    assert.equal(res.status, 200);
    assert.equal(stub.calls.token, 2);
    assert.deepEqual(stub.calls.chat, ["Bearer tok-1", "Bearer tok-2"]);
  } finally {
    stub.restore();
  }
});

test("chat reports sign-in expired only after the retry also fails", async () => {
  const plugin = await DuMatePlugin({}, {});
  const stub = stubGateway({ cookieValue: "retry-fail-BBB", chatStatus: () => 401 });
  try {
    const loader = await plugin.auth.loader(async () => stub.auth);
    const res = await loader.fetch(CHAT_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: chatBody,
    });
    assert.equal(res.status, 401);
    assert.equal(res.headers.get("X-Magpie-Sign-In"), "expired");
    assert.equal(stub.calls.token, 2);
    assert.equal(stub.calls.chat.length, 2);
  } finally {
    stub.restore();
  }
});

// ---- reasoning -----------------------------------------------------------
test("normalizeReasoningBody maps v41 reasoning levels", () => {
  const low = JSON.parse(normalizeReasoningBody(JSON.stringify({ model: "deepseek-v41-flash", reasoning_effort: "low" })));
  assert.equal(low.reasoning_effort, "high");
  assert.equal(low.thinking.type, "enabled");
  assert.equal(low.enable_thinking, true);
  const none = JSON.parse(normalizeReasoningBody(JSON.stringify({ model: "deepseek-v41-flash", reasoning_effort: "none" })));
  assert.equal(none.enable_thinking, false);
  const untouched = JSON.stringify({ model: "other", reasoning_effort: "low" });
  assert.equal(normalizeReasoningBody(untouched), untouched);
});

// ---- paths ---------------------------------------------------------------
test("desktopUserDataDir is cross-platform and honours override", () => {
  // path.join uses the host separator, so assert on components, not slashes.
  const win = desktopUserDataDir("win32", { APPDATA: "C:/Users/x/AppData/Roaming" }, "C:/Users/x");
  assert.ok(win.includes("AppData") && win.endsWith("qianfan-desktop-app"));
  const mac = desktopUserDataDir("darwin", {}, "/Users/x");
  assert.ok(mac.includes("Library") && mac.endsWith("qianfan-desktop-app"));
  const linux = desktopUserDataDir("linux", { XDG_CONFIG_HOME: "/home/x/.config" }, "/home/x");
  assert.ok(linux.includes(".config") && linux.endsWith("qianfan-desktop-app"));
  assert.equal(desktopUserDataDir("linux", { DUMATE_USER_DATA_DIR: "/custom/dir" }, "/home/x"), "/custom/dir");
});
