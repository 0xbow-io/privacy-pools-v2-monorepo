import { ExecutionContext, Injectable } from "@nestjs/common";
import { ThrottlerGuard } from "@nestjs/throttler";

/**
 * Parses `TRUST_PROXY_HOPS` / `TRUST_PROXY` into a safe Express `trust proxy` setting.
 *
 * Only non-negative integer hop counts are accepted. Boolean `"true"` is rejected
 * intentionally because trusting the entire `X-Forwarded-For` chain lets any caller
 * forge arbitrary leftmost IPs and bypass per-client rate limiting (Consensys
 * Diligence Audit #011).
 */
export function resolveTrustProxy(raw: string | undefined): number | false {
    if (raw === undefined) return false;
    const trimmed = raw.trim().toLowerCase();
    if (trimmed === "" || trimmed === "false" || trimmed === "0") {
        return false;
    }
    if (/^[1-9]\d*$/.test(trimmed)) {
        return Number(trimmed);
    }
    throw new Error(
        `Invalid TRUST_PROXY value "${raw}": specify a non-negative integer hop count (e.g. 0 or 1), not "true", to prevent X-Forwarded-For spoofing.`
    );
}

/**
 * Per-client, per-chain ThrottlerGuard addressing Consensys Diligence Audit #011:
 * - Tracks Express's resolved `req.ip` (respecting `app.set("trust proxy", hops)`),
 *   so deployments behind a platform reverse proxy or tunnel bucket per real client IP
 *   instead of sharing one proxy/loopback bucket across all callers.
 * - Scopes throttle keys by `:chainType` and `:chainId` route parameters so traffic on
 *   one chain cannot deny another chain's routes.
 */
@Injectable()
export class ChainScopedThrottlerGuard extends ThrottlerGuard {
    protected override async getTracker(req: Record<string, unknown>): Promise<string> {
        const ip = typeof req.ip === "string" && req.ip.length > 0 ? req.ip : undefined;
        const socket = req.socket as { remoteAddress?: string } | undefined;
        return ip ?? socket?.remoteAddress ?? "unknown";
    }

    protected override generateKey(context: ExecutionContext, suffix: string, name: string): string {
        const req = context.switchToHttp().getRequest<{ params?: Record<string, string | undefined> }>();
        const chainType = req?.params?.chainType;
        const chainId = req?.params?.chainId;
        const chainScope = chainType || chainId ? `${chainType ?? "_"}:${chainId ?? "_"}` : "global";
        return super.generateKey(context, `${chainScope}:${suffix}`, name);
    }
}
