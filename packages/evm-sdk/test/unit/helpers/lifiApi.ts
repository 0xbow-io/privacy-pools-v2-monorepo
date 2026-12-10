import { vi } from "vitest";

/**
 * A stand-in for the LiFi REST API behind an injected `fetch`. `quote` hears
 * each GET /quote or /quote/toAmount as its query parameters, and
 * `contractCalls` each POST /quote/contractCalls as its JSON body; what either
 * resolves to is the response body.
 */
export function lifiApi() {
    const quote = vi.fn<[Record<string, string>], Promise<unknown>>();
    const contractCalls = vi.fn<[Record<string, unknown>], Promise<unknown>>();
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        const body = url.pathname.endsWith("/quote/contractCalls")
            ? await contractCalls(JSON.parse(String(init?.body)) as Record<string, unknown>)
            : await quote(Object.fromEntries(url.searchParams));
        return new Response(JSON.stringify(body), { status: 200 });
    });
    return {
        fetch: fetch as unknown as typeof globalThis.fetch,
        quote,
        contractCalls,
    };
}
