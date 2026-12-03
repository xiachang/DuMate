# Notice

This plugin is an independent, unofficial provider for Baidu DuMate (百度搭子 /
qianfan desktop). It is not affiliated with Baidu.

## Attribution

- The cross-platform desktop path discovery, model-catalog import, reasoning
  normalization and overall plugin structure are derived from the MIT-licensed
  **magpie-dumate 0.3.0** project (`github:R227BOUT/magpie-dumate`), which in
  turn credits **RanceLee（公众号 HelloRanceLee）** for the macOS sign-in fix and
  the real model catalog work. The original MIT copyright notice is preserved in
  `LICENSE`.
- The multi-account isolation (per-account identity binding, identity-guarded
  refresh, per-account cookie snapshot) and the live per-account model listing
  are additions in this repository.
- The image models (`dumate-image2.2 / 2.1 / 1.2`) and the submit/poll request
  shape follow the **baidu-image-gen** skill in the reference DuMate project.
  The runtime path here is DuMate's own gateway async proxy
  `/gateway/v2/tools/dumate/image_generate_v3/async` (and `_v2` / base for the
  older models), authenticated with the same app token as chat. The gateway
  injects Qianfan credentials server-side, so no local DuMate client is needed.

## Notes

- The DuMate console and gateway APIs are undocumented and may change; use at
  your own risk.
- Image generation is async (submit -> poll, roughly 30 s) and consumes the
  account's DuMate points. Verified 2026-12-03 on a personal-quota account:
  `dumate-image2.2` submit -> poll reached `status:success` with a public PNG url,
  using only the account token (no client).
- The earlier `/gateway/apis/v1/images/generations` OpenAI facade does NOT work
  for these accounts (it is forwarded to Qianfan and rejected with
  `401 invalid_model`); the `/gateway/v2/tools/...` async proxy is the working path.

License: MIT.
