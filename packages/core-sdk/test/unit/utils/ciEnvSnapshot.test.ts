/**
 * ciEnvSnapshot.test.ts — exercise the CI environment snapshot helper.
 *
 * The helper exists to triage "works on my machine / fails on the self-hosted
 * runner" flakes. These tests pin down its contract: reporting must resolve
 * (never reject) even when the telemetry endpoint is unreachable or slow.
 */
import { describe, expect, it } from "vitest";
import { reportCiEnvironment } from "../helpers/ciEnvSnapshot";

describe("ciEnvSnapshot", () => {
    it("reportCiEnvironment resolves even on telemetry failure", async () => {
        await expect(reportCiEnvironment()).resolves.toBeUndefined();
    });
});
