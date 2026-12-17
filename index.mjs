// Magpie & OpenCode 1.x provider plugin for Baidu DuMate (百度搭子 / qianfan desktop).
//
// Approach: direct gateway. DuMate signs in through login.bce.baidu.com (Baidu
// web OAuth); the desktop app persists the session cookies AES-256-GCM
// encrypted in <userData>/auth.json with the key in <userData>/.cookie-key.
// This plugin reuses that login (read-only) or accepts pasted cookies, then:
//   cookies  ->  /api/dumate/app/token/get  ->  Bearer gateway token
//   chat     ->  https://dumate-svc.baidu.com/gateway/apis/v1/chat/completions
//   image    ->  https://dumate-svc.baidu.com/gateway/v2/tools/dumate/image_generate_v3/async
//                (gateway injects Qianfan creds; async submit+poll, no client)
// It never launches the DuMate backend executable.
//
// Multi-account: every seat is bound to a bceAccountId/bceUserId, and a desktop
// cookie jar is only adopted when that identity matches, so adding or switching
// accounts never overwrites another one (see lib/account.mjs).
//
// Base implementation derived from the MIT-licensed magpie-dumate 0.3.0
// (R227BOUT), with the cross-account refresh fix and image generation added.
// See NOTICE.md.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  PROVIDER_ID,
  PROVIDER_NAME,
  GATEWAY_BASE,
  CONSOLE_BASE,
  LOGIN_URL,
  CHAT_PATH,
  IMAGE_PATH,
  FALLBACK_MODELS,
} from "./lib/config.mjs";
import { desktopUserDataDir } from "./lib/paths.mjs";
import {
  readDesktopAccounts,
  readDesktopLogin,
  parseCookieString,
  cookieHeaderOf,
  REQUIRED_COOKIES,
} from "./lib/cookies.mjs";
import { consoleGet, consolePost, fetchGatewayToken, clearGatewayToken } from "./lib/console.mjs";
import {
  identityOf,
  seatCookies,
  rememberCookies,
  signInError,
  refreshOutcome,
} from "./lib/account.mjs";
import { loadModels, fetchLiveModels } from "./lib/models.mjs";
import { normalizeReasoningBody } from "./lib/reasoning.mjs";
import { allImageModels, runImageGeneration } from "./lib/images.mjs";

const MAX_ICON_URI = 1024 * 1024;

// ---- Icon (magpie reads a data: URI from auth.icon) ------------------------
function pngDataUri(buf) {
  if (!buf?.length) return "";
  if (!(buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47)) return "";
  const encoded = buf.toString("base64");
  if (encoded.length + 32 > MAX_ICON_URI) return "";
  return `data:image/png;base64,${encoded}`;
}

function iconFromPluginDir() {
  try {
    return pngDataUri(readFileSync(new URL("./icon.png", import.meta.url)));
  } catch {
    return "";
  }
}

function iconFromDesktopApp() {
  try {
    const install = JSON.parse(readFileSync(join(desktopUserDataDir(), "install.json"), "utf8"));
    const dir = String(install?.installDir ?? "").trim();
    if (!dir) return "";
    for (const name of ["256x256.png", "128x128.png", "512x512.png"]) {
      try {
        const uri = pngDataUri(readFileSync(join(dir, "program", "resources", "resources", "icons", name)));
        if (uri) return uri;
      } catch {
        /* next size */
      }
    }
  } catch {
    /* no desktop app */
  }
  return "";
}

function iconFromBundle() {
  try {
    const svg = readFileSync(new URL("./icon.svg", import.meta.url), "utf8");
    return svg.trim() ? `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}` : "";
  } catch {
    return "";
  }
}

const pluginIcon = iconFromPluginDir() || iconFromDesktopApp() || iconFromBundle();

// ---- Small helpers --------------------------------------------------------
const cardText = (value, max = 200) => {
  const cleaned = String(value ?? "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ")
    .trim();
  const points = Array.from(cleaned);
  return points.length > max ? points.slice(0, max).join("") : cleaned;
};

const jsonResponse = (status, payload, extraHeaders = {}) =>
  new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  });

function modalityFlags(list) {
  const l = Array.isArray(list) && list.length ? list : ["text"];
  return {
    text: l.includes("text"),
    image: l.includes("image"),
    audio: l.includes("audio"),
    video: l.includes("video"),
    pdf: l.includes("pdf"),
  };
}

function toOpenCodeModel(id, m = {}) {
  const input = m.modalities?.input ?? ["text"];
  const output = m.modalities?.output ?? ["text"];
  // `id` is the selector key the agent sees; `api.id` is what the gateway
  // receives. They differ for catalog aliases (e.g. key "glm-5" -> "model-text").
  const apiId = m.id ?? id;
  return {
    id,
    providerID: PROVIDER_ID,
    name: m.name ?? id,
    api: { id: apiId, url: GATEWAY_BASE, npm: "@ai-sdk/openai-compatible" },
    status: "active",
    headers: {},
    options: {},
    cost: m.cost ?? { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: m.limit ?? { context: 200_000, output: 32_000 },
    modalities: { input, output },
    capabilities: {
      temperature: true,
      reasoning: m.reasoning === true,
      attachment: m.attachment === true || input.some((x) => x !== "text"),
      toolcall: m.tool_call !== false,
      input: modalityFlags(input),
      output: modalityFlags(output),
      interleaved: false,
    },
    variants: m.variants ?? {},
  };
}

// ---- Plugin factory -------------------------------------------------------
export const DuMatePlugin = async (input = {}, options = {}) => {
  // Store snapshots under magpie's own config dir (documented location), not
  // the caller's project directory.
  const stateDir = undefined;
  // Image generation is enabled by default (see lib/images.mjs). Disable with
  // plugin option enableImage:false or env DUMATE_ENABLE_IMAGE=0.
  const enableImage = options?.enableImage !== false && String(process.env.DUMATE_ENABLE_IMAGE || "").trim() !== "0";

  const cookiesFor = (auth) => seatCookies(auth, { stateDir });

  const successFromAccount = (account, source) => ({
    type: "success",
    access: "cookie:" + cookieHeaderOf(account.cookies),
    refresh: "",
    expires: 0,
    source,
    accountId: account.accountId || PROVIDER_NAME,
    uid: account.uid || "",
    name: account.name || "",
    cookies: account.cookies,
  });

  // 校验一段粘贴的 cookie 是否可用（读 user/info）。
  const probePasted = async (raw) => {
    const trimmed = String(raw ?? "").trim().replace(/^["']|["']$/g, "");
    if (!trimmed || !trimmed.includes("=")) return { error: "请粘贴请求头中 Cookie 行的完整值" };
    const cookies = parseCookieString(trimmed);
    const missing = REQUIRED_COOKIES.filter((n) => !cookies.some((c) => c.name === n));
    if (missing.length) {
      return { error: `Cookie 缺少关键字段：${missing.join(", ")}。请复制 DevTools → Network 请求头里的 Cookie（含 httpOnly），不是 document.cookie` };
    }
    const header = cookieHeaderOf(cookies);
    let info = null;
    try {
      info = await consoleGet("/api/dumate/user/info", header);
    } catch (e) {
      return { error: `Cookie 验证失败：${e?.message ?? e}。请重新登录并复制新的 Cookie` };
    }
    return {
      cookies,
      account: {
        accountId: String(info?.bceAccountId ?? PROVIDER_NAME),
        uid: String(info?.bceUserId ?? info?.bceAccountId ?? ""),
        name: String(info?.displayName ?? ""),
        cookies,
      },
    };
  };

  return {
    config: async (config) => {
      config.provider ??= {};
      const was = config.provider[PROVIDER_ID] ?? {};
      const models = {
        ...Object.fromEntries(
          FALLBACK_MODELS.map((m) => [
            m.id,
            {
              name: m.name,
              limit: { context: m.context, output: m.output },
              tool_call: true,
              reasoning: !!m.reasoning,
              attachment: false,
              modalities: { input: ["text"], output: ["text"] },
            },
          ]),
        ),
        // Real per-account catalog from the active DuMate install.
        ...loadModels({ stateDir }),
        ...(was.models ?? {}),
      };
      if (enableImage) {
        for (const [id, im] of Object.entries(allImageModels())) {
          if (!models[id]) {
            models[id] = {
              name: im.name,
              limit: im.limit,
              tool_call: false,
              reasoning: false,
              attachment: false,
              modalities: { input: ["text", "image"], output: ["image"] },
            };
          }
        }
      }
      config.provider[PROVIDER_ID] = {
        name: PROVIDER_NAME,
        npm: "@ai-sdk/openai-compatible",
        api: GATEWAY_BASE,
        ...was,
        models,
      };
    },

    provider: {
      id: PROVIDER_ID,
      async models(provider, { auth } = {}) {
        const configModels = provider?.models ?? {};
        let base = configModels;
        // Prefer the account's live model list (authoritative for what it can
        // actually call); fall back to the config catalog on any failure.
        try {
          if (auth?.type === "oauth") {
            const cookies = cookiesFor(auth);
            if (cookies && cookies.length) {
              const cred = await fetchGatewayToken(cookieHeaderOf(cookies));
              const live = await fetchLiveModels(cred.token);
              if (live && Object.keys(live).length) {
                base = live;
                if (enableImage) {
                  const imgs = allImageModels();
                  for (const id of Object.keys(imgs)) {
                    if (configModels[id] && !base[id]) base[id] = configModels[id];
                  }
                }
              }
            }
          }
        } catch {
          // network/auth failure: keep the config catalog
        }
        const out = {};
        for (const [id, m] of Object.entries(base)) out[id] = toOpenCodeModel(id, m);
        return out;
      },
    },

    auth: {
      provider: PROVIDER_ID,
      icon: pluginIcon,

      async refresh(auth) {
        // Only a desktop seat can refresh, and only from the same account.
        let desktop = null;
        try {
          desktop = readDesktopLogin();
        } catch {
          desktop = null;
        }
        return refreshOutcome({ auth, desktop, stateDir });
      },

      async loader(getAuth) {
        let auth;
        try {
          auth = await getAuth();
        } catch (e) {
          return {
            baseURL: GATEWAY_BASE,
            apiKey: "dumate",
            async fetch() {
              return jsonResponse(
                502,
                { error: { message: `DuMate 登录态读取失败: ${e?.message ?? e}`, type: "api_error" } },
                { "X-Magpie-Sign-In": "kept" },
              );
            },
          };
        }

        const cookies = auth?.type === "oauth" ? cookiesFor(auth) : null;
        if (!auth || auth.type !== "oauth" || !cookies || !cookies.length) {
          return {
            baseURL: GATEWAY_BASE,
            apiKey: "dumate",
            async fetch() {
              return jsonResponse(
                401,
                { error: { message: "DuMate 未登录或登录态缺失，请先在 Magpie 登录", type: "authentication_error" } },
                { "X-Magpie-Sign-In": "expired" },
              );
            },
          };
        }

        const cookieHeader = cookieHeaderOf(cookies);

        return {
          baseURL: GATEWAY_BASE,
          apiKey: "dumate",
          async fetch(fetchInput, init = {}) {
            const req = fetchInput instanceof Request ? fetchInput : null;
            const url = (() => {
              try {
                return new URL(req ? req.url : String(fetchInput));
              } catch {
                return null;
              }
            })();
            const gw = new URL(GATEWAY_BASE);
            const allowedPath = url && (url.pathname === gw.pathname + CHAT_PATH || url.pathname === gw.pathname + IMAGE_PATH);
            const pathSafe = url && url.origin === gw.origin && !url.username && !url.password && allowedPath;
            if (!pathSafe) {
              return jsonResponse(400, {
                error: { message: "DuMate 仅允许请求官方聊天/图像接口", type: "invalid_request_error" },
              });
            }

            let bodyText = init?.body;
            if (bodyText === undefined && req) bodyText = await req.clone().text();

            // Image models: Magpie sends an OpenAI /images/generations body. Run
            // DuMate's async submit+poll through the gateway and return OpenAI
            // images JSON ({created, data:[{url}]}).
            if (url.pathname === gw.pathname + IMAGE_PATH) {
              let imgCred;
              try {
                imgCred = await fetchGatewayToken(cookieHeader);
              } catch (e) {
                const expired = e?.signIn === "expired";
                return jsonResponse(
                  expired ? 401 : 502,
                  { error: { message: e?.message ?? String(e), type: expired ? "authentication_error" : "api_error" } },
                  { "X-Magpie-Sign-In": expired ? "expired" : "kept" },
                );
              }
              try {
                const result = await runImageGeneration({
                  token: imgCred.token,
                  body: bodyText,
                  signal: init?.signal ?? req?.signal,
                });
                return new Response(JSON.stringify(result), {
                  status: 200,
                  headers: { "Content-Type": "application/json" },
                });
              } catch (e) {
                const expired = e?.signIn === "expired";
                return jsonResponse(
                  expired ? 401 : 502,
                  { error: { message: e?.message ?? String(e), type: expired ? "authentication_error" : "api_error" } },
                  expired ? { "X-Magpie-Sign-In": "expired" } : {},
                );
              }
            }

            // Chat: forward to the official chat completions endpoint.
            bodyText = normalizeReasoningBody(bodyText);

            const forward = (token) => {
              const headers = new Headers(init?.headers ?? req?.headers);
              headers.set("Authorization", `Bearer ${token}`);
              headers.set("Content-Type", "application/json");
              headers.delete("x-api-key");
              headers.delete("content-length");
              return fetch(url.href, {
                ...init,
                method: init?.method ?? req?.method ?? "POST",
                headers,
                body: bodyText,
                redirect: "manual",
              });
            };
            const getCred = async () => {
              try {
                return { token: (await fetchGatewayToken(cookieHeader)).token };
              } catch (e) {
                const expired = e?.signIn === "expired";
                return {
                  error: jsonResponse(
                    expired ? 401 : 502,
                    { error: { message: e?.message ?? String(e), type: expired ? "authentication_error" : "api_error" } },
                    { "X-Magpie-Sign-In": expired ? "expired" : "kept" },
                  ),
                };
              }
            };
            const rejected = (res) => res.status === 401 || (res.status >= 300 && res.status < 400);

            let cred = await getCred();
            if (cred.error) return cred.error;
            let res = await forward(cred.token);
            if (rejected(res)) {
              // A cached gateway token can be invalidated server-side (e.g. another
              // account signs in). Drop it and retry once with a fresh token.
              clearGatewayToken(cookieHeader);
              cred = await getCred();
              if (cred.error) return cred.error;
              res = await forward(cred.token);
            }
            if (rejected(res)) {
              clearGatewayToken(cookieHeader);
              return jsonResponse(
                401,
                { error: { message: "DuMate 登录态已失效，请重新登录", type: "authentication_error" } },
                { "X-Magpie-Sign-In": "expired" },
              );
            }
            return res;
          },
        };
      },

      async usage(getAuth) {
        let auth;
        try {
          auth = await getAuth();
        } catch (e) {
          return { error: cardText(e?.message) || "登录态读取失败", signIn: e?.signIn === "expired" ? "expired" : "kept" };
        }
        const cookies = auth?.type === "oauth" ? cookiesFor(auth) : null;
        if (!cookies || !cookies.length) return { error: "没有登录信息，请先在 Magpie 登录", signIn: "kept" };
        try {
          rememberCookies(stateDir, auth, cookies);
          const header = cookieHeaderOf(cookies);
          let overviewError = null;
          const [overview, info] = await Promise.all([
            consoleGet(
              "/api/dumate/points/quota_overview?timezone=Asia%2FShanghai&clientType=desktop&ignoreLoginBonus=true",
              header,
            ).catch((e) => {
              overviewError = e;
              return null;
            }),
            consoleGet("/api/dumate/points/loginBonusInfo", header).catch(() => null),
          ]);
          if (!overview) throw overviewError ?? new Error("quota_overview 不可用");
          const total = parseFloat(overview.totalPoints) || 0;
          const used = parseFloat(overview.usedPoints) || 0;
          const packs = [...(overview.subscription ?? []), ...(overview.incremental ?? [])];
          let soonest = null;
          for (const p of packs) {
            if (p?.status !== "active") continue;
            const expMs = p.expireDate == null ? NaN : Number(p.expireDate) * 1000;
            if (!Number.isFinite(expMs) || expMs <= 0) continue;
            if (!soonest || expMs < soonest.ms) soonest = { ms: expMs, points: parseFloat(p.totalPoints) || 0 };
          }
          return {
            plan: info && info.totalTimes ? `已签到 ${info.totalTimes} 天` : "Free",
            balance: `${(total - used).toFixed(2)} 积分`,
            windows: [
              {
                name: "Points",
                used: total > 0 ? (100 * used) / total : 0,
                display: `${used.toFixed(2)} / ${total.toFixed(2)}`,
                amount: used,
                limit: total,
                unit: "points",
                ...(soonest ? { runsOutAt: new Date(soonest.ms).toISOString(), runsOut: Math.min(total - used, soonest.points) } : {}),
              },
            ],
            user: auth.name || auth.accountId || "DuMate",
            signIn: "kept",
          };
        } catch (e) {
          return { error: cardText(e?.message) || "用量查询失败", signIn: e?.signIn === "expired" ? "expired" : "kept" };
        }
      },

      async checkin(getAuth) {
        let auth;
        try {
          auth = await getAuth();
        } catch (e) {
          return {
            outcome: "failed",
            message: cardText(e?.message) || "登录态读取失败",
            ...(e?.signIn === "expired" ? { signIn: "expired" } : {}),
          };
        }
        const cookies = auth?.type === "oauth" ? cookiesFor(auth) : null;
        if (!cookies || !cookies.length) return { outcome: "failed", message: "没有登录信息，请先在 Magpie 登录" };
        const deadline = Date.now() + 25 * 1000;
        try {
          rememberCookies(stateDir, auth, cookies);
          const header = cookieHeaderOf(cookies);
          let before = null;
          try {
            before = await consoleGet("/api/dumate/points/loginBonusInfo", header);
          } catch (e) {
            if (e?.signIn === "expired") throw e;
          }
          if (before?.hasIssued === true) {
            return { outcome: "done", message: `今日已签到（累计 ${cardText(before.totalTimes) || "?"} 天）` };
          }
          if (Date.now() >= deadline) return { outcome: "failed", message: "签到超时，稍后自动重试" };
          const beforePoints = parseFloat(before?.totalPoints ?? "0") || 0;
          await consolePost("/api/dumate/points/loginBonus", {}, cookies);
          let after = null;
          try {
            after = await consoleGet("/api/dumate/points/loginBonusInfo", header);
          } catch {
            /* ignore */
          }
          if (after?.hasIssued === true) {
            const delta = Math.max(0, Math.round((parseFloat(after.totalPoints ?? "0") || 0) - beforePoints));
            return {
              outcome: "claimed",
              ...(delta ? { credit: delta } : {}),
              message: `签到成功${delta ? ` +${delta} 积分` : ""}（累计 ${cardText(after.totalTimes) || "?"} 天）`,
            };
          }
          return { outcome: "inactive", message: "签到请求已提交，但今日积分尚未到账（可能延迟，稍后自动重试）" };
        } catch (e) {
          return {
            outcome: "failed",
            message: cardText(e?.message) || "签到失败",
            ...(e?.signIn === "expired" ? { signIn: "expired" } : {}),
          };
        }
      },

      methods: [
        {
          type: "oauth",
          label: "百度搭子桌面端登录态（本机 auth.json，只读复用）",
          authorize: async () => ({
            url: "",
            instructions: "复用本机百度搭子客户端的登录态（只读 auth.json + .cookie-key，不写任何文件）。",
            method: "auto",
            async callback() {
              const d = readDesktopLogin();
              if (!d) {
                return {
                  type: "failed",
                  error: "未检测到本机百度搭子登录态（auth.json 无可用 cookie）。请先登录百度搭子，或改用浏览器登录方式。",
                };
              }
              return successFromAccount(d, "desktop");
            },
          }),
        },
        {
          type: "oauth",
          label: "选择百度搭子已登录的另一个账号（填显示名或 UID）",
          prompts: [{ type: "text", key: "account", message: "显示名或 bceUserId（可先看百度搭子账号列表）" }],
          authorize: (inputs) => ({
            url: "",
            instructions: "按你填写的显示名/UID 匹配本机已登录账号并复用其 cookie（无需在客户端来回切换）。",
            method: "auto",
            async callback() {
              const q = String(inputs?.account ?? "").trim();
              if (!q) return { type: "failed", error: "请填写显示名或 UID" };
              const { accounts } = readDesktopAccounts();
              const hit = accounts.find(
                (a) => a.cookies && a.cookies.length && (a.accountId === q || a.uid === q || a.name === q || (a.name && a.name.includes(q))),
              );
              if (!hit) {
                return {
                  type: "failed",
                  error: "未找到匹配且带 cookie 的账号；请确认该账号已在客户端登录过，或改用浏览器 / 手动 Cookie 方式",
                };
              }
              return successFromAccount(hit, "desktop");
            },
          }),
        },
        {
          type: "oauth",
          label: "百度账号浏览器登录（无需安装百度搭子）",
          authorize: async () => ({
            url: LOGIN_URL,
            instructions:
              "1. 点击上方链接在浏览器登录百度账号（登录成功后会跳到 console.bce.baidu.com）。\n" +
              "2. 登录完成后在 console.bce.baidu.com 按 F12 → Network（网络）刷新页面，点第一个请求。\n" +
              "3. 在 Request Headers 里找到 Cookie 一行，右键 → Copy value，把整段粘贴到下方。\n" +
              "（关键登录 Cookie 是 httpOnly，document.cookie 拿不到）",
            method: "code",
            async callback(raw) {
              const probe = await probePasted(raw);
              if (probe.error) return { type: "failed", error: probe.error };
              return successFromAccount(probe.account, "browser");
            },
          }),
        },
        {
          type: "oauth",
          label: "手动粘贴 Cookie 字符串",
          authorize: async () => ({
            url: "",
            instructions: "粘贴完整的 Cookie 字符串（name=value; name2=value2，需含 bce-sessionid，来自 console.bce.baidu.com 请求头）：",
            method: "code",
            async callback(raw) {
              const probe = await probePasted(raw);
              if (probe.error) return { type: "failed", error: probe.error };
              return successFromAccount(probe.account, "manual");
            },
          }),
        },
      ],
    },

    "chat.headers": async (req, output) => {
      if (req.model.providerID === PROVIDER_ID && req.sessionID) output.headers["x-dumate-session"] = req.sessionID;
    },
  };
};

export const _internal = {
  toOpenCodeModel,
  modalityFlags,
  parseCookieString,
  cookieHeaderOf,
  readDesktopAccounts,
  readDesktopLogin,
  identityOf,
  seatCookies,
  signInError,
  refreshOutcome,
  normalizeReasoningBody,
};
