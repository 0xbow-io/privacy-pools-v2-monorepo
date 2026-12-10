// Post-build step for the standalone pre-release tarball (run from packages/stellar-sdk after
// `tsup --config tsup.prerelease.config.ts`, before `pnpm pack`). It makes the tarball
// self-contained without bundling core-sdk's own dependencies:
//
// 1. Types: copies core-sdk's built declarations (dist/*.d.ts / *.d.cts, incl. the sibling
//    batchFee chunk they re-export) into dist/core-sdk/ and rewrites every
//    '@privacy-pools-v2/core-sdk' specifier in stellar-sdk's own declarations to that copy —
//    the published package has no core-sdk dependency to resolve it against.
// 2. Dependencies: removes the `workspace:` core-sdk dependency and adds core-sdk's runtime
//    dependencies (kept external by tsup.prerelease.config.ts) plus the @types packages its
//    declarations import (snarkjs, circomlibjs), keeping stellar-sdk's own version on overlap.
//
// Mutates package.json in place: run it on a CI checkout, not a working tree you keep.
// Plain TypeScript run by Node's built-in type stripping (`node scripts/prerelease-package.mts`,
// Node >= 22.18), so it uses erasable type syntax only.
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stdout } from "node:process";

type Dependencies = Record<string, string>;
interface PackageJson {
    dependencies?: Dependencies;
    devDependencies?: Dependencies;
    [key: string]: unknown;
}

const CORE_DIR = "../core-sdk";
const CORE_PKG = JSON.parse(readFileSync(join(CORE_DIR, "package.json"), "utf8")) as PackageJson;
const CORE_SPECIFIER = "@privacy-pools-v2/core-sdk";
const TYPE_PACKAGES_REFERENCED_BY_CORE_DTS = ["@types/snarkjs", "@types/circomlibjs"];

// 1. Declarations.
mkdirSync("dist/core-sdk", { recursive: true });
for (const file of readdirSync(join(CORE_DIR, "dist"))) {
    if (/\.d\.c?ts$/.test(file)) copyFileSync(join(CORE_DIR, "dist", file), join("dist/core-sdk", file));
}
const DECLARATION_TARGETS: [string, string][] = [
    ["dist/index.d.ts", "./core-sdk/index.js"],
    ["dist/index.d.cts", "./core-sdk/index.cjs"],
];
for (const [file, target] of DECLARATION_TARGETS) {
    const source = readFileSync(file, "utf8");
    const rewritten = source.replaceAll(`'${CORE_SPECIFIER}'`, `'${target}'`).replaceAll(`"${CORE_SPECIFIER}"`, `"${target}"`);
    if (rewritten.includes(CORE_SPECIFIER + "'") || rewritten.includes(CORE_SPECIFIER + '"')) {
        throw new Error(`${file} still imports ${CORE_SPECIFIER}`);
    }
    writeFileSync(file, rewritten);
}

// 2. Dependencies.
const pkg = JSON.parse(readFileSync("package.json", "utf8")) as PackageJson;
const { [CORE_SPECIFIER]: _workspaceCoreSdk, ...dependencies }: Dependencies = pkg.dependencies ?? {};
for (const [name, version] of Object.entries(CORE_PKG.dependencies ?? {})) {
    if (String(version).startsWith("workspace:")) continue;
    dependencies[name] ??= version;
}
for (const name of TYPE_PACKAGES_REFERENCED_BY_CORE_DTS) {
    const version = CORE_PKG.devDependencies?.[name];
    if (!version) throw new Error(`core-sdk devDependencies has no ${name}`);
    dependencies[name] ??= version;
}
for (const [name, version] of Object.entries(dependencies)) {
    if (String(version).startsWith("workspace:") || String(version).startsWith("catalog:")) {
        throw new Error(`dependency ${name}@${version} cannot be published`);
    }
}
pkg.dependencies = Object.fromEntries(Object.entries(dependencies).sort(([a], [b]) => a.localeCompare(b)));
writeFileSync("package.json", `${JSON.stringify(pkg, null, 2)}\n`);
stdout.write(`pre-release package.json dependencies: ${JSON.stringify(pkg.dependencies, null, 2)}\n`);
