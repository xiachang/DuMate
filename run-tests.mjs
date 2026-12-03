#!/usr/bin/env node
// Run the whole test suite. Enumerates test/*.test.mjs explicitly (Node does not
// accept a bare directory for --test on all versions) and uses stdio: "inherit"
// so it also works under sandboxes that forbid piped child stdio.
import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const testDir = join(here, "test");
const files = readdirSync(testDir).filter((f) => f.endsWith(".test.mjs")).map((f) => join(testDir, f));
if (!files.length) {
  console.error("no test files found");
  process.exit(1);
}
const child = spawn(process.execPath, ["--test", ...files], { stdio: "inherit" });
child.on("exit", (code) => process.exit(code ?? 1));
