// Shared constants for the DuMate (百度搭子 / qianfan desktop) provider plugin.

export const PROVIDER_ID = "dumate";
export const PROVIDER_NAME = "百度搭子 DuMate";

// The direct DuMate gateway used for chat and for OpenAI-compatible image
// generation. Both are reached with the same Bearer token obtained from
// console.bce.baidu.com/api/dumate/app/token/get, so this plugin never needs
// the local DuMate backend executable.
export const GATEWAY_BASE = "https://dumate-svc.baidu.com/gateway/apis/v1";
export const CONSOLE_BASE = "https://console.bce.baidu.com";

export const LOGIN_URL =
  "https://login.bce.baidu.com/?from=oa_dumate&redirect=https%3A%2F%2Fconsole.bce.baidu.com%2F";

// A current-looking desktop UA; the console rejects some requests that look
// like a bare Node fetch.
export const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DuMate/1.0.89 Chrome/130.0.0.0 Electron/33.0.0 Safari/537.36";

// The only image model the direct gateway registers under /images/generations.
// The v2.2 / v2.1 / v1.2 names live only on Qianfan's async image API, which
// rejects the gateway token (verified 401), so they are not offered here.
export const IMAGE_MODEL_ID = "dumate-image0.1";
export const IMAGE_PATH = "/images/generations";
export const CHAT_PATH = "/chat/completions";

// Fallbacks used when the desktop model catalog cannot be read.
export const FALLBACK_MODELS = [
  { id: "model-text", name: "DuMate Auto (智能路由)", context: 192_000, output: 128_000, reasoning: true },
  { id: "dm-auto-model/text.L0", name: "DuMate Auto L0", context: 192_000, output: 128_000, reasoning: true },
];
