import { readFileSync } from "node:fs";

import { defineConfig } from "tsup";

// core-sdk's own runtime dependencies (workspace-internal ones excluded). They stay EXTERNAL:
// inlining them (what a bare `noExternal: [core-sdk]` did) pulled the Node builds of snarkjs,
// circomlibjs, pino and web-worker (worker_threads, vm, fs, `require("url")`) into the bundle,
// which breaks browsers and Node ESM alike. The pre-release workflow adds exactly this list to
// the packed package.json's `dependencies` so the tarball still installs standalone.
const corePkg = JSON.parse(
  readFileSync(new URL("../core-sdk/package.json", import.meta.url), "utf8"),
) as { dependencies?: Record<string, string> };
const coreRuntimeDependencies = Object.entries(corePkg.dependencies ?? {})
  .filter(([, version]) => !version.startsWith("workspace:"))
  .map(([name]) => name);

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["cjs", "esm"],
  // The emitted .d.ts re-exports `@privacy-pools-v2/core-sdk`, which the tarball doesn't ship
  // as a package; scripts/prerelease-package.mts copies core-sdk's built declarations into
  // dist/core-sdk/ and rewrites that specifier. (tsup's `dts.resolve` can't inline it: tsup
  // forces every package.json dependency external in the dts build, and core-sdk's own d.ts
  // re-exports a sibling `./batchFee.js` chunk that resolve leaves dangling.)
  dts: true,
  splitting: false,
  sourcemap: true,
  clean: true,
  treeshake: true,
  // Bundles core-sdk's own code so this tarball is installable standalone, without also
  // needing core-sdk's own pre-release tarball resolved via the workspace.
  noExternal: ["@privacy-pools-v2/core-sdk"],
  external: coreRuntimeDependencies,
});
