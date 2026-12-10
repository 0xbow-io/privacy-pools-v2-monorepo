import type { ICircuitArtifacts, LocalCircuitArtifactsConfig } from "../../internal.js";
import { CIRCUIT_NAME_PATTERN, CircuitArtifactLoadFailed } from "../../internal.js";

/**
 * Filesystem-backed {@link ICircuitArtifacts} (Node only). `node:fs/promises`/`node:path` are
 * imported lazily inside {@link readArtifact}, not at module top level, so a browser bundle that
 * includes core-sdk never evaluates them and needs no stubs.
 */
export class LocalCircuitArtifacts implements ICircuitArtifacts {
    private readonly baseDir: string;

    constructor(config: LocalCircuitArtifactsConfig) {
        this.baseDir = config.baseDir;
    }

    async getWasm(circuitName: string): Promise<Uint8Array> {
        this.assertSafeCircuitName(circuitName);
        return this.readArtifact(circuitName, `${circuitName}_js`, `${circuitName}.wasm`);
    }

    async getProvingKey(circuitName: string): Promise<Uint8Array> {
        this.assertSafeCircuitName(circuitName);
        return this.readArtifact(circuitName, "groth16_pkey.zkey");
    }

    async getVerificationKey(circuitName: string): Promise<Uint8Array> {
        this.assertSafeCircuitName(circuitName);
        return this.readArtifact(circuitName, "groth16_vkey.json");
    }

    private async readArtifact(circuitName: string, ...segments: string[]): Promise<Uint8Array> {
        const [{ readFile }, { join }] = await Promise.all([
            import(/* webpackIgnore: true */ "node:fs/promises"),
            import(/* webpackIgnore: true */ "node:path"),
        ]);
        const buffer = await readFile(join(this.baseDir, circuitName, ...segments));
        return new Uint8Array(buffer);
    }

    /**
     * Rejects circuit names that aren't a bare lowercase-alphanumeric slug.
     * `circuitName` is interpolated into a filesystem path, so a `..`-bearing
     * or slash-bearing name would escape `baseDir` and read arbitrary host
     * files. The allowlist disallows `.`, `/`, `\`, and null bytes, making
     * traversal structurally impossible.
     *
     * @throws {CircuitArtifactLoadFailed} If the name contains anything outside `[a-z0-9_]`.
     */
    private assertSafeCircuitName(circuitName: string): void {
        if (!CIRCUIT_NAME_PATTERN.test(circuitName)) {
            throw new CircuitArtifactLoadFailed(
                `Invalid circuit name "${circuitName}": must match ${CIRCUIT_NAME_PATTERN}`,
            );
        }
    }
}
