/** Bundles the CLI into one file, dist/azcode.js, which is all the npm package ships. Run: bun scripts/build.ts */
import { chmodSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import pkg from "../package.json";
import { BRAND } from "../src/config/branding.ts";

if (pkg.version !== BRAND.version) {
  throw new Error(`package.json is ${pkg.version} but src/config/branding.ts is ${BRAND.version}; make them match.`);
}

const root = resolve(import.meta.dir, "..");
const result = await Bun.build({ entrypoints: [resolve(root, "bin/azcode.ts")], target: "node" });
// Installed copies must start with Node, because users may not have Bun.
const code = (await result.outputs[0]!.text()).replace(/^#!.*\n(\/\/ @bun.*\n)?/, "");
const out = resolve(root, "dist/azcode.js");
rmSync(resolve(root, "dist"), { recursive: true, force: true });
await Bun.write(out, `#!/usr/bin/env node\n${code}`);
chmodSync(out, 0o755);
console.log(`dist/azcode.js ${BRAND.version} (${Math.round(Bun.file(out).size / 1024)} KB)`);
