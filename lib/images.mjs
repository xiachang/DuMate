// Image generation through the DuMate gateway (no local client needed).
//
// DuMate's image models are async on Qianfan, but the DuMate gateway exposes a
// server-side proxy at https://dumate-svc.baidu.com/gateway/v2/tools/dumate/
// image_generate[_v2|_v3]/async that accepts the *same* Bearer app token as
// chat and injects the Qianfan credentials itself. Flow: POST {query,...} ->
// {task_id} -> GET ?task_id= -> {status:"running"} ... {status:"success",
// imageUrls:[...]}. This plugin turns Magpie's OpenAI /images/generations
// request into that submit/poll and returns the OpenAI images JSON.
//
// Verified 2026-12-03: dumate-image2.2 submit returned task_id, poll reached
// status:success with a public PNG url (~27s), using only the account token.
import { IMAGE_PATH } from "./config.mjs";

const GATEWAY_ROOT = "https://dumate-svc.baidu.com/gateway";

export const DEFAULT_IMAGE_MODEL = "dumate-image2.2";

export const IMAGE_MODELS = {
  "dumate-image2.2": {
    endpoint: `${GATEWAY_ROOT}/v2/tools/dumate/image_generate_v3/async`,
    style: "v3",
    name: "DuMate 生图 v2.2",
  },
  "dumate-image2.1": {
    endpoint: `${GATEWAY_ROOT}/v2/tools/dumate/image_generate_v2/async`,
    style: "v2",
    name: "DuMate 生图 v2.1",
  },
  "dumate-image1.2": {
    endpoint: `${GATEWAY_ROOT}/v2/tools/dumate/image_generate/async`,
    style: "v1",
    name: "DuMate 生图 v1.2",
  },
};

export function isImagesUrl(input) {
  try {
    const url = new URL(typeof input === "string" ? input : input?.url);
    return url.pathname.endsWith(IMAGE_PATH);
  } catch {
    return false;
  }
}

function textOf(body) {
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) return new TextDecoder().decode(body);
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body));
  if (ArrayBuffer.isView(body)) return new TextDecoder().decode(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
  return null;
}

function resolveModelId(model) {
  const raw = String(model ?? "").trim();
  const id = raw.includes("/") ? raw.split("/").pop() : raw;
  return IMAGE_MODELS[id] ? id : DEFAULT_IMAGE_MODEL;
}

// Map an OpenAI images body to a DuMate submit payload for the chosen model.
export function buildImagePayload(model, opts = {}) {
  const modelId = resolveModelId(model ?? opts.model);
  const spec = IMAGE_MODELS[modelId];
  const prompt = String(opts.prompt ?? opts.query ?? "").trim();
  if (!prompt) throw new Error("缺少 prompt，无法生成图片");
  const size = typeof opts.size === "string" && opts.size.trim() ? opts.size.trim() : "";
  const aspect = String(opts.aspectRatio ?? opts.aspect_ratio ?? "").trim();
  const resolution = String(opts.resolution ?? "").trim();
  const payload = { query: prompt, model: modelId, maxImagesNum: 1 };

  if (spec.style === "v3") {
    payload.quality = "low";
    if (size) payload.size = size;
    else {
      payload.resolution = resolution || "2K";
      payload.aspectRatio = aspect || "1:1";
    }
  } else if (spec.style === "v2") {
    payload.resolution = "low";
    payload.aspectRatio = size || aspect || "1:1";
  } else {
    payload.resolution = resolution || "2K";
    payload.aspectRatio = aspect || "1:1";
  }
  if (opts.image_urls || opts.imageUrls) payload.imageUrls = opts.image_urls || opts.imageUrls;
  return { modelId, endpoint: spec.endpoint, style: spec.style, payload };
}

// The image model as a magpie/OpenCode image model (capabilities.output.image).
export function imageModel(id) {
  const modelId = IMAGE_MODELS[id] ? id : DEFAULT_IMAGE_MODEL;
  return {
    id: modelId,
    name: IMAGE_MODELS[modelId].name,
    limit: { context: 200_000, output: 32_000 },
    modalities: { input: ["text", "image"], output: ["image"] },
    capabilities: {
      temperature: true,
      reasoning: false,
      attachment: false,
      toolcall: false,
      input: { text: true, image: true, audio: false, video: false, pdf: false },
      output: { text: false, image: true, audio: false, video: false, pdf: false },
      interleaved: false,
    },
    api: { id: modelId, url: "https://dumate-svc.baidu.com/gateway/apis/v1", npm: "@ai-sdk/openai-compatible" },
  };
}

export function allImageModels() {
  return Object.fromEntries(Object.keys(IMAGE_MODELS).map((id) => [id, imageModel(id)]));
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function extractTaskId(obj) {
  return obj?.task_id || obj?.result?.task_id || obj?.data?.task_id || "";
}
function extractStatus(obj) {
  return obj?.status || obj?.data?.task_status || obj?.code || "";
}
function extractImageUrl(obj, style) {
  if (style === "v3" || style === "v2") return (Array.isArray(obj?.imageUrls) && obj.imageUrls[0]) || "";
  if (style === "v1") return obj?.data?.imageUrl || "";
  const imgs = obj?.data?.task_result?.images;
  return (Array.isArray(imgs) && imgs[0]?.url) || "";
}

// Submit + poll. Returns an OpenAI images response {created, data:[{url}]}.
export async function runImageGeneration({ token, body, timeoutMs = 170_000, signal, fetchImpl = fetch } = {}) {
  if (!token) throw new Error("缺少 DuMate 令牌，无法生成图片");
  const text = textOf(body);
  let opts = {};
  if (text) {
    try {
      opts = JSON.parse(text);
    } catch {
      throw new Error("图像请求体不是合法 JSON");
    }
  }
  const { endpoint, style, payload } = buildImagePayload(opts.model, opts);
  const timeout = AbortSignal.timeout(timeoutMs);
  const sig = signal ? AbortSignal.any([signal, timeout]) : timeout;

  const sr = await fetchImpl(endpoint, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: sig,
  });
  const stext = await sr.text();
  let sjson = null;
  try {
    sjson = JSON.parse(stext);
  } catch {
    sjson = null;
  }
  if (!sr.ok) throw new Error(`图像提交失败 HTTP ${sr.status}: ${stext.slice(0, 200)}`);
  const taskId = extractTaskId(sjson);
  if (!taskId) throw new Error(`图像提交未返回 task_id: ${stext.slice(0, 200)}`);

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await delay(2500);
    const pr = await fetchImpl(`${endpoint}?task_id=${encodeURIComponent(taskId)}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: sig,
    });
    const ptext = await pr.text();
    let pjson = null;
    try {
      pjson = JSON.parse(ptext);
    } catch {
      pjson = null;
    }
    const url = extractImageUrl(pjson, style);
    if (url) return { created: Math.floor(Date.now() / 1000), data: [{ url }] };
    const status = String(extractStatus(pjson));
    if (/fail|error/i.test(status)) throw new Error(`图像生成失败: ${ptext.slice(0, 200)}`);
    // "running" / "success without url" -> keep polling until deadline
  }
  throw new Error("图像生成超时（任务可能仍在进行，稍后重试）");
}

export const _internal = { buildImagePayload, resolveModelId, extractTaskId, extractStatus, extractImageUrl };
