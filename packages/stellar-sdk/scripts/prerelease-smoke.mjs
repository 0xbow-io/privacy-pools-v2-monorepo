// Smoke-tests the packed pre-release tarball the way a consumer meets it (run from packages/stellar-sdk
// after `pnpm pack`): installs it alone into an empty project, loads it under Node ESM and CJS, and
// typechecks a strict TypeScript consumer against its declarations.
//
//   node scripts/prerelease-smoke.mjs <path/to/tarball.tgz>
//
// The typecheck runs with skipLibCheck off — skipLibCheck would also skip the package's own .d.ts,
// which is what this checks — and ignores only errors inside @stellar/stellar-sdk's declarations
// (upstream: they reference `urijs`/`json-schema` types it does not depend on).
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { argv, stdout } from "node:process";

const PKG = "@privacy-pools-v2/stellar-sdk";
const tarball = argv[2];
if (!tarball) throw new Error("usage: node scripts/prerelease-smoke.mjs <tarball.tgz>");
const tsc = resolve("node_modules/.bin/tsc");

const dir = mkdtempSync(join(tmpdir(), "stellar-sdk-smoke-"));
const run = (cmd, args) => execFileSync(cmd, args, { cwd: dir, encoding: "utf8", stdio: "pipe" });
try {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "smoke", private: true }));
    run("npm", ["install", "--no-audit", "--no-fund", "--silent", resolve(tarball)]);

    // Runtime: both module formats load and expose the builder plus a core-sdk re-export.
    const probe = "typeof m.StellarPoolSessionBuilder + ',' + typeof m.LocalCircuitArtifacts";
    const esm = run("node", ["--input-type=module", "-e", `const m = await import("${PKG}"); console.log(${probe});`]);
    const cjs = run("node", ["-e", `const m = require("${PKG}"); console.log(${probe});`]);
    for (const [format, out] of [["ESM", esm], ["CJS", cjs]]) {
        if (out.trim() !== "function,function") throw new Error(`${format} load exposed: ${out.trim()}`);
    }

    // Types: a strict consumer resolves the package's declarations, core-sdk's re-exports included.
    writeFileSync(
        join(dir, "consumer.ts"),
        [
            `import { LocalCircuitArtifacts, StellarPoolSessionBuilder } from "${PKG}";`,
            `import type { IRelayedTxConfirmer, StellarPoolSessionBuilderConfig } from "${PKG}";`,
            `export const artifacts = new LocalCircuitArtifacts({ baseDir: "./circuit-artifacts" });`,
            `export const create: (c: StellarPoolSessionBuilderConfig) => Promise<unknown> = StellarPoolSessionBuilder.create;`,
            `export type Confirmer = IRelayedTxConfirmer;`,
            "",
        ].join("\n"),
    );
    let output = "";
    try {
        run(tsc, ["--noEmit", "--strict", "--module", "nodenext", "--moduleResolution", "nodenext", "consumer.ts"]);
    } catch (error) {
        output = `${error.stdout ?? ""}${error.stderr ?? ""}`;
    }
    const ours = output
        .split("\n")
        .filter((line) => /error TS\d+/.test(line) && !line.startsWith("node_modules/@stellar/stellar-sdk/"));
    if (ours.length > 0) throw new Error(`consumer typecheck failed:\n${ours.join("\n")}`);

    stdout.write(`smoke OK: ${tarball} loads under ESM and CJS and typechecks for a strict consumer\n`);
} finally {
    rmSync(dir, { recursive: true, force: true });
}
