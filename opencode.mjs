// OpenCode 1.x entry point.
//
// OpenCode 1.x loads the package's `main` and treats each exported function as
// a plugin. Magpie loads `exports["./server"]` (index.mjs) instead. Both use the
// same OpenCode v1 plugin shape, so this file simply re-exports the plugin.
export { DuMatePlugin } from "./index.mjs";
