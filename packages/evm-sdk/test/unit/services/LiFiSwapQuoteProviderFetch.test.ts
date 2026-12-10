import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
    Address,
    Hex,
    SwapAndDepositQuoteRequest,
    SwapQuoteRequest,
} from "../../../src/internal.js";
import {
    DEFAULT_LIFI_INTEGRATOR,
    LiFiSwapQuoteProvider,
    SwapQuoteFailed,
} from "../../../src/internal.js";

const A = "0x1111111111111111111111111111111111111111" as Address;
const B = "0x2222222222222222222222222222222222222222" as Address;
const STEP = {
    tool: "uniswap",
    action: {
        fromToken: { address: A },
        toToken: { address: B },
        fromChainId: 1,
        toChainId: 1,
    },
    estimate: {
        fromAmount: "100",
        toAmount: "99",
        toAmountMin: "98",
        fromAmountUSD: "1",
        toAmountUSD: "1",
        approvalAddress: A,
        executionDuration: 60,
    },
    transactionRequest: { data: "0x1234", to: A, value: "0" },
};

const swapReq = (amountType: "from" | "to"): SwapQuoteRequest =>
    ({
        fromChainId: 1,
        toChainId: 1,
        fromToken: A,
        toToken: B,
        fromAddress: A,
        amount: "100",
        amountType,
    }) as unknown as SwapQuoteRequest;

const depositReq: SwapAndDepositQuoteRequest = {
    fromChainId: 1,
    toChainId: 1,
    fromToken: A,
    toToken: B,
    fromAddress: A,
    depositAmount: "99",
    poolAddress: B,
    depositCalldata: "0xabcd" as Hex,
} as unknown as SwapAndDepositQuoteRequest;

const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
        status,
        statusText: status === 200 ? "OK" : "Error",
    });

describe("LiFiSwapQuoteProvider injected fetch", () => {
    beforeEach(() => {
        vi.stubGlobal(
            "fetch",
            vi.fn(() => {
                throw new Error("the global fetch was used");
            }),
        );
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("send every LiFi request through the injected fetch", async () => {
        const fetchSpy = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) =>
            String(input).includes("/status")
                ? json({ status: "PENDING", substatus: "WAIT_SOURCE_CONFIRMATIONS" })
                : json(STEP),
        );
        const provider = new LiFiSwapQuoteProvider(
            { apiUrl: "https://lifi.example/v1", apiKey: "key", integrator: "pp" },
            { fetch: fetchSpy as unknown as typeof fetch },
        );

        await provider.getSwapQuote(swapReq("from"));
        await provider.getSwapQuote(swapReq("to"));
        await provider.getSwapAndDepositQuote(depositReq);
        await provider.getSwapStatus({
            txHash: "0xab" as Hex,
            fromChainId: 1,
            toChainId: 1,
        });

        const urls = fetchSpy.mock.calls.map(([input]) => {
            const url = new URL(String(input));
            return url.origin + url.pathname;
        });
        expect(urls).toEqual([
            "https://lifi.example/v1/quote",
            "https://lifi.example/v1/quote/toAmount",
            "https://lifi.example/v1/quote/contractCalls",
            "https://lifi.example/v1/status",
        ]);
        expect(new URL(String(fetchSpy.mock.calls[1][0])).searchParams.get("toAmount")).toBe("100");
        const quoteInit = fetchSpy.mock.calls[0][1] as RequestInit;
        expect(quoteInit.headers).toMatchObject({
            "x-lifi-api-key": "key",
            "x-lifi-integrator": "pp",
        });
        const contractInit = fetchSpy.mock.calls[2][1] as RequestInit;
        expect(contractInit.method).toBe("POST");
        expect(contractInit.headers).toMatchObject({
            "Content-Type": "application/json",
            "x-lifi-api-key": "key",
            "x-lifi-integrator": "pp",
        });
        expect(JSON.parse(String(contractInit.body))).toMatchObject({
            fromChain: 1,
            toAmount: "99",
            integrator: "pp",
            contractCalls: [
                {
                    fromAmount: "99",
                    fromTokenAddress: B,
                    toContractAddress: B,
                    toApprovalAddress: B,
                    toContractCallData: "0xabcd",
                    toContractGasLimit: "300000",
                },
            ],
        });
    });

    it("call the injected fetch unbound, as a browser's window.fetch requires", async () => {
        // window.fetch throws "Illegal invocation" when `this` is anything but
        // the window or undefined.
        const seenThis: unknown[] = [];
        const fetchSpy = vi.fn(async function (this: unknown, input: RequestInfo | URL) {
            seenThis.push(this);
            return String(input).includes("/status")
                ? json({ status: "PENDING", substatus: "WAIT_SOURCE_CONFIRMATIONS" })
                : json(STEP);
        });
        const provider = new LiFiSwapQuoteProvider(
            {},
            { fetch: fetchSpy as unknown as typeof fetch },
        );

        await provider.getSwapQuote(swapReq("from"));
        await provider.getSwapAndDepositQuote(depositReq);
        await provider.getSwapStatus({ txHash: "0xab" as Hex, fromChainId: 1, toChainId: 1 });

        expect(seenThis).toHaveLength(3);
        for (const value of seenThis) expect(value).not.toBe(provider);
    });

    it("build quote requests as LiFi's SDK does", async () => {
        const fetchSpy = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
            json(STEP),
        );
        const provider = new LiFiSwapQuoteProvider(
            { allowBridges: ["across", "relay"], integrator: "" },
            { fetch: fetchSpy as unknown as typeof fetch },
        );

        await provider.getSwapQuote({
            ...swapReq("from"),
            toChainId: 10,
        } as SwapQuoteRequest);

        const [input, init] = fetchSpy.mock.calls[0];
        const url = new URL(String(input));
        expect(url.origin + url.pathname).toBe("https://li.quest/v1/quote");
        expect(url.searchParams.get("allowBridges")).toBe("across,relay");
        expect(url.searchParams.get("fromAmount")).toBe("100");
        expect(url.searchParams.has("toAddress")).toBe(false);
        // An empty integrator is unset.
        expect((init?.headers as Record<string, string>)["x-lifi-integrator"]).toBe(
            DEFAULT_LIFI_INTEGRATOR,
        );
    });

    it("retry a quote once, 500 ms after an HTTP 500", async () => {
        vi.useFakeTimers();
        try {
            const fetchSpy = vi.fn(async () => json({ message: "busy" }, 500));
            const provider = new LiFiSwapQuoteProvider(
                {},
                { fetch: fetchSpy as unknown as typeof fetch },
            );

            const pending = provider.getSwapQuote(swapReq("from"));
            const failure = expect(pending).rejects.toThrow("LiFi API returned 500: busy");
            await vi.advanceTimersByTimeAsync(499);
            expect(fetchSpy).toHaveBeenCalledTimes(1);
            await vi.advanceTimersByTimeAsync(1000);
            await failure;
            expect(fetchSpy).toHaveBeenCalledTimes(2);
        } finally {
            vi.useRealTimers();
        }
    });

    it("fail a quote with LiFi's own message on an HTTP error", async () => {
        const fetchSpy = vi.fn(async () => json({ message: "No available quotes" }, 404));
        const provider = new LiFiSwapQuoteProvider(
            {},
            { fetch: fetchSpy as unknown as typeof fetch },
        );

        const failure = provider.getSwapQuote(swapReq("from"));

        await expect(failure).rejects.toBeInstanceOf(SwapQuoteFailed);
        await expect(failure).rejects.toThrow("LiFi API returned 404: No available quotes");
        expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
});
