import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// Guards the browser-bundling fix: these Node-only services must load their built-ins lazily
// (dynamic import inside the methods), never as top-level static imports, so a browser bundle
// that includes core-sdk (e.g. the stellar-sdk pre-release tarball) never evaluates them.
const NODE_ONLY_SERVICES = [
    "../../src/services/storage/FileStorageService.ts",
    "../../src/services/circuitArtifacts/LocalCircuitArtifacts.ts",
];
const TOP_LEVEL_NODE_BUILTIN_IMPORT = /^import[^;]*from\s+["'](node:)?(fs|fs\/promises|path|crypto|os)["']/m;

describe("browser-safe module imports", () => {
    for (const relativePath of NODE_ONLY_SERVICES) {
        it(`keep Node built-ins out of ${relativePath.split("/").pop()}'s top-level imports`, () => {
            const source = readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), "utf8");
            expect(source).not.toMatch(TOP_LEVEL_NODE_BUILTIN_IMPORT);
        });
    }
});
