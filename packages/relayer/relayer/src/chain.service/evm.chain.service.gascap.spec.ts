import { Test, TestingModule } from "@nestjs/testing";
import { BadRequestException } from "@nestjs/common";
import {
    EVMChainService,
    FEE_REFUSAL_ALERT_THRESHOLD,
    FEE_REFUSAL_ALERT_WINDOW_MS,
    recordFeeRefusal,
} from "./evm.chain.service";
import { EvmConfigService } from "../config/evm/evm-config.service";
import { createMockLoggerProvider } from "../test/mocks";
import { ChainType } from "../config/enums";
import { CHAIN_CONTEXT } from "../core/chain-context.token";
import { Bytes, EvmRelaySDKPayload, EvmRelaySwapPayload, ReshapedProof } from "../relay/evm/types";
import {
    RELAY_GAS_BUDGET,
    relayBatchGasBudget,
    relayGasBudget,
    relayGasCap,
    relayCostWei,
    relayGasLimit,
    relaySwapGasBudget,
    DEFAULT_RELAY_GAS_BUDGETS,
    RelayGasBudgets,
} from "../quote/evm/relay_gas_budget";
import { expectedGasPrice } from "./stuck-nonce";

// Coverage for the broadcast gas cap (minr #4): PrivacyPoolRelay pays native recipients
// with safeTransferETH (all remaining gas forwarded), so a recipient whose receive()
// spins until gas runs out makes eth_estimateGas return ~the block limit. The relayer
// priced the relay at RELAY_GAS_BUDGET.relay and charged a fixed fee, so it must refuse
// to sign anything estimated above `budget × relay_gas_cap_multiplier` (400, nothing
// sent) and must send everything else with the estimate as its gas limit — never the cap
// itself, since the estimator binary-searches the minimum gas that succeeds and a "burn
// whatever you get" recipient would otherwise be handed the whole cap. viem clients are
// stubbed via the private client()/signer() accessors (same pattern as the processor
// spec). Addresses/chainId are distinct from the other chain-service specs — the
// module-level caches are not reset between tests.

const FIRST_ANVIL_PKEY: Bytes = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const RELAY_CONTRACT = "0x00000000000000000000000000000000000313A1" as const;
const POOL_VAULT = "0x00000000000000000000000000000000000313A2" as const;
const RELAY_SWAPS = "0x00000000000000000000000000000000000313A3" as const;
const PP_ROUTER = "0x00000000000000000000000000000000000313A4" as const;
const ZAP = "0x00000000000000000000000000000000000313A5" as const;
const TX_HASH = "0xabc0000000000000000000000000000000000000000000000000000000000abc";
const MULTIPLIER = 3n;

const minimalProof = {
    pA: [0n, 0n],
    pB: [
        [0n, 0n],
        [0n, 0n],
    ],
    pC: [0n, 0n],
    pubSignals: [[], [], [0n], [0n], [0n], [1n], [0n], [0n]],
    parsedPubSignals: { nullifierHashes: ["0xgascap01"], outputCommitments: ["0xout01"] },
} as unknown as ReshapedProof;

function relayPayload(extra: Partial<EvmRelaySDKPayload> = {}): EvmRelaySDKPayload {
    // A fee that covers any cost: the fee check has its own describe block below.
    return { proof: minimalProof, noteData: [], data: "0x00", committedFeeWei: 10n ** 30n, ...extra } as unknown as EvmRelaySDKPayload;
}

function swapPayload(extra: Partial<EvmRelaySwapPayload> = {}): EvmRelaySwapPayload {
    return { ...relayPayload(), nativeGas: 0n, ...extra } as EvmRelaySwapPayload;
}

describe("relay_gas_budget (pure)", () => {
    it("adds the unwrap surcharge to a yield-share swap, on top of B2", () => {
        expect(relaySwapGasBudget(false, true)).toBe(RELAY_GAS_BUDGET.relaySwap + RELAY_GAS_BUDGET.yieldUnwrapSurcharge);
        expect(relaySwapGasBudget(true, true)).toBe(
            RELAY_GAS_BUDGET.relaySwap + RELAY_GAS_BUDGET.b2GasSwapSurcharge + RELAY_GAS_BUDGET.yieldUnwrapSurcharge
        );
    });

    it("prices a yield-share withdrawal at the PPRouter budget", () => {
        expect(relayGasBudget(true)).toBe(RELAY_GAS_BUDGET.yieldRelay);
        expect(relayGasBudget(false)).toBe(RELAY_GAS_BUDGET.relay);
    });

    it("scales the batch budget with the item count and never below one item", () => {
        expect(relayBatchGasBudget(3)).toBe(RELAY_GAS_BUDGET.relayBatchItem * 3n);
        expect(relayBatchGasBudget(0)).toBe(RELAY_GAS_BUDGET.relayBatchItem);
    });

    it("adds the B2 surcharge to the swap budget only when the gas swap is active", () => {
        expect(relaySwapGasBudget(false)).toBe(RELAY_GAS_BUDGET.relaySwap);
        expect(relaySwapGasBudget(true)).toBe(RELAY_GAS_BUDGET.relaySwap + RELAY_GAS_BUDGET.b2GasSwapSurcharge);
    });

    it("computes the cap as budget × multiplier and refuses a multiplier that would disable it", () => {
        expect(relayGasCap(RELAY_GAS_BUDGET.relay, 3n)).toBe(RELAY_GAS_BUDGET.relay * 3n);
        expect(() => relayGasCap(RELAY_GAS_BUDGET.relay, 0n)).toThrow(/must be >= 1/);
    });
});

describe("EVM chain service — broadcast gas cap", () => {
    let service: EVMChainService;
    const loggerProvider = createMockLoggerProvider();
    const mockLogger = loggerProvider.useValue as { error: jest.Mock };

    const mockConfigService = {
        signerPrivateKey: jest.fn().mockReturnValue(FIRST_ANVIL_PKEY),
        relayGasCapMultiplier: jest.fn().mockReturnValue(MULTIPLIER),
        relayGasBudgets: jest.fn().mockReturnValue(DEFAULT_RELAY_GAS_BUDGETS),
        chainConfig: jest.fn().mockReturnValue({ name: "anvil-gascap" }),
        nativeCurrency: jest.fn().mockReturnValue({ name: "Ether", symbol: "ETH", decimals: 18 }),
        rpcUrl: jest.fn().mockReturnValue("http://localhost:8551"),
        relayContractAddress: jest.fn().mockReturnValue(RELAY_CONTRACT),
        poolVaultContractAddress: jest.fn().mockReturnValue(POOL_VAULT),
        relaySwapsContractAddress: jest.fn().mockReturnValue(RELAY_SWAPS),
        chainId: jest.fn().mockReturnValue("31341"),
    };

    function stubClients(estimate: bigint) {
        const simulateContract = jest.fn(async () => ({ request: { some: "request" } }));
        const estimateContractGas = jest.fn(async () => estimate);
        const estimateGas = jest.fn(async () => estimate);
        const writeContract = jest.fn(async () => TX_HASH);
        const sendTransaction = jest.fn(async () => TX_HASH);
        jest.spyOn(service as unknown as { client: () => Promise<unknown> }, "client").mockResolvedValue({
            simulateContract,
            estimateContractGas,
            estimateGas,
            // Stuck-nonce check (checkAndFixStuckNonce, top of writeWithGasCap/
            // sendRawTransaction) reads this first; a constant value takes its
            // "healthy, nothing to do" fast path every call in this suite.
            getTransactionCount: jest.fn(async () => 0),
        });
        jest.spyOn(service as unknown as { relayGasPrice: () => Promise<bigint> }, "relayGasPrice").mockResolvedValue(1n);
        jest.spyOn(service as unknown as { signer: () => Promise<unknown> }, "signer").mockResolvedValue({
            account: { address: "0x0000000000000000000000000000000000000002" },
            chain: { id: 31341 },
            writeContract,
            sendTransaction,
        });
        return { simulateContract, estimateContractGas, estimateGas, writeContract, sendTransaction };
    }

    beforeEach(async () => {
        const module: TestingModule = await Test.createTestingModule({
            providers: [
                EVMChainService,
                { provide: EvmConfigService, useValue: mockConfigService },
                loggerProvider,
                { provide: CHAIN_CONTEXT, useValue: { chainType: ChainType.EVM, chainId: "31341" } },
            ],
        }).compile();
        service = await module.resolve<EVMChainService>(EVMChainService);
        jest.clearAllMocks();
        mockConfigService.relayGasCapMultiplier.mockReturnValue(MULTIPLIER);
        mockConfigService.relayGasBudgets.mockReturnValue(DEFAULT_RELAY_GAS_BUDGETS);
    });

    const RELAY_CAP = RELAY_GAS_BUDGET.relay * MULTIPLIER;

    it("relay: sends with the estimate + 5% headroom (not the cap) as the gas limit when the estimate fits", async () => {
        const { estimateContractGas, writeContract } = stubClients(600_000n);
        await expect(service.simulateAndWriteRelay(relayPayload())).resolves.toBe(TX_HASH);
        expect(estimateContractGas).toHaveBeenCalledTimes(1);
        expect(writeContract).toHaveBeenCalledWith(expect.objectContaining({ some: "request", gas: 630_000n }));
    });

    it("relay: refuses (400, nothing signed) when the estimate exceeds the cap — hostile receive()", async () => {
        const { writeContract } = stubClients(30_000_000n);
        await expect(service.simulateAndWriteRelay(relayPayload())).rejects.toThrow(BadRequestException);
        expect(writeContract).not.toHaveBeenCalled();
        expect(mockLogger.error).toHaveBeenCalledWith(expect.stringContaining("exceeds the relayer's cap"));
    });

    it("relay: keeps its own verdict text instead of the generic failWrite wrapping", async () => {
        stubClients(RELAY_CAP + 1n);
        await expect(service.simulateAndWriteRelay(relayPayload())).rejects.toThrow(
            new RegExp(`^Relay rejected: estimated gas ${RELAY_CAP + 1n} exceeds the relayer's cap of ${RELAY_CAP}`)
        );
    });

    it("relay: an estimate exactly at the cap is still relayed, with the cap as its limit", async () => {
        const { writeContract } = stubClients(RELAY_CAP);
        await expect(service.simulateAndWriteRelay(relayPayload())).resolves.toBe(TX_HASH);
        expect(writeContract).toHaveBeenCalledWith(expect.objectContaining({ some: "request", gas: RELAY_CAP }));
    });

    it("relay: the 5% headroom never lifts the gas limit above the cap", async () => {
        // 2026-10-01: the bare estimate ran 7 mainnet relays out of gas (~0.8% short at inclusion).
        const { writeContract } = stubClients(RELAY_CAP - 1_000n);
        await expect(service.simulateAndWriteRelay(relayPayload())).resolves.toBe(TX_HASH);
        expect(writeContract).toHaveBeenCalledWith(expect.objectContaining({ some: "request", gas: RELAY_CAP }));
    });

    it("relay: the multiplier comes from the chain config", async () => {
        mockConfigService.relayGasCapMultiplier.mockReturnValue(1n);
        const { writeContract } = stubClients(RELAY_GAS_BUDGET.relay + 1n);
        await expect(service.simulateAndWriteRelay(relayPayload())).rejects.toThrow(new RegExp(`cap of ${RELAY_GAS_BUDGET.relay}\\b`));
        expect(writeContract).not.toHaveBeenCalled();
    });

    it("per-chain gas_budget: the cap follows the chain's scaled / overridden budgets, defaults untouched", async () => {
        // Base-like chain: yieldRelay overridden, everything else ×1.5.
        const budgets = new RelayGasBudgets(15_000n, { relay: 2_000_000n });
        mockConfigService.relayGasBudgets.mockReturnValue(budgets);
        // An estimate over the default relay cap but under this chain's is relayed.
        const estimate = RELAY_CAP + 1n;
        const { writeContract } = stubClients(estimate);
        await expect(service.simulateAndWriteRelay(relayPayload())).resolves.toBe(TX_HASH);
        expect(writeContract).toHaveBeenCalledWith(
            expect.objectContaining({ gas: relayGasLimit(estimate, relayGasCap(budgets.get("relay"), MULTIPLIER)) })
        );
        // Shielded transfer on the same chain uses the 1.5× scale: over the default cap is fine,
        // over the scaled cap is still refused.
        const scaledTransferCap = ((RELAY_GAS_BUDGET.shieldedTransfer * 15_000n) / 10_000n) * MULTIPLIER;
        const ok = stubClients(RELAY_GAS_BUDGET.shieldedTransfer * MULTIPLIER + 1n);
        await expect(service.simulateAndWriteRelayTransfer(relayPayload())).resolves.toBe(TX_HASH);
        expect(ok.writeContract).toHaveBeenCalledTimes(1);
        const hostile = stubClients(scaledTransferCap + 1n);
        await expect(service.simulateAndWriteRelayTransfer(relayPayload())).rejects.toThrow(/exceeds the relayer's cap/);
        expect(hostile.writeContract).not.toHaveBeenCalled();
    });

    it("PPRouter withdrawToUnderlying: capped at the yield-withdraw budget", async () => {
        const ok = stubClients(700_000n);
        await service.simulateAndWriteRelay(relayPayload({ processorAddress: PP_ROUTER, minUnderlyingOut: 1n }));
        expect(ok.writeContract).toHaveBeenCalledWith(expect.objectContaining({ some: "request", gas: 735_000n }));
        const hostile = stubClients(RELAY_GAS_BUDGET.yieldRelay * MULTIPLIER + 1n);
        await expect(
            service.simulateAndWriteRelay(relayPayload({ processorAddress: PP_ROUTER, minUnderlyingOut: 1n }))
        ).rejects.toThrow(/PPRouter withdrawToUnderlying rejected/);
        expect(hostile.writeContract).not.toHaveBeenCalled();
    });

    it("registerAndRelay / relayAndAnnounce: relay budget", async () => {
        const { writeContract } = stubClients(RELAY_CAP);
        await service.simulateAndWriteRegisterAndRelay(
            relayPayload({
                registration: {
                    account: PP_ROUTER,
                    authDigest: "0x1",
                    nullifyingKeyHash: "0x2",
                    deadline: "0x3",
                    signature: "0x",
                },
            } as never)
        );
        await service.simulateAndWriteRelayAndAnnounce(
            relayPayload({
                announcement: { schemeId: "0x1", stealthAddress: PP_ROUTER, ephemeralPubKey: "0x", metadata: "0x" },
            } as never)
        );
        expect(writeContract).toHaveBeenCalledTimes(2);
        for (const call of writeContract.mock.calls) {
            expect(call[0]).toEqual(expect.objectContaining({ some: "request", gas: RELAY_CAP }));
        }
    });

    it("shielded transfer (PoolVault.transact): its own smaller budget", async () => {
        const ok = stubClients(400_000n);
        await service.simulateAndWriteRelayTransfer(relayPayload());
        expect(ok.writeContract).toHaveBeenCalledWith(expect.objectContaining({ some: "request", gas: 420_000n }));
        const hostile = stubClients(RELAY_GAS_BUDGET.shieldedTransfer * MULTIPLIER + 1n);
        await expect(service.simulateAndWriteRelayTransfer(relayPayload())).rejects.toThrow(
            /PoolVault transact rejected/
        );
        expect(hostile.writeContract).not.toHaveBeenCalled();
    });

    it("RelaySwaps execute: swap budget, plus the B2 surcharge only when the gas swap is active", async () => {
        // Just above the plain swap cap: refused without B2, accepted with the surcharge.
        const estimate = RELAY_GAS_BUDGET.relaySwap * MULTIPLIER + 1n;
        const plain = stubClients(estimate);
        await expect(service.simulateAndWriteRelaySwap(swapPayload())).rejects.toThrow(/RelaySwaps execute rejected/);
        expect(plain.writeContract).not.toHaveBeenCalled();
        const b2 = stubClients(estimate);
        await service.simulateAndWriteRelaySwap(swapPayload({ b2GasSwap: true }));
        expect(b2.writeContract).toHaveBeenCalledWith(
            expect.objectContaining({
                some: "request",
                gas: relayGasLimit(estimate, relayGasCap(relaySwapGasBudget(true), MULTIPLIER)),
            })
        );
    });

    it("RelaySwaps executeUnwrapped (yield share): capped the same way", async () => {
        const { simulateContract, writeContract } = stubClients(1_000_000n);
        await service.simulateAndWriteRelaySwap(swapPayload({ zap: ZAP }));
        expect((simulateContract.mock.calls[0] as unknown as [{ functionName: string }])[0].functionName).toBe(
            "executeUnwrapped"
        );
        expect(writeContract).toHaveBeenCalledWith(expect.objectContaining({ some: "request", gas: 1_050_000n }));
    });

    it("RelaySwaps: the cap includes the reshield deposit read from the committed route", async () => {
        const estimate = RELAY_GAS_BUDGET.relaySwap * MULTIPLIER + 1n;
        const plain = stubClients(estimate);
        await expect(service.simulateAndWriteRelaySwap(swapPayload())).rejects.toThrow(/RelaySwaps execute rejected/);
        expect(plain.writeContract).not.toHaveBeenCalled();
        const reshield = stubClients(estimate);
        await service.simulateAndWriteRelaySwap(swapPayload({ deposit: "yield" }));
        expect(reshield.writeContract).toHaveBeenCalledWith(
            expect.objectContaining({
                gas: relayGasLimit(estimate, relayGasCap(DEFAULT_RELAY_GAS_BUDGETS.relaySwap(false, false, 1, "yield"), MULTIPLIER)),
            })
        );
    });

    it("RelaySwaps: refuses an over-cap estimate on the swap path too", async () => {
        const { writeContract } = stubClients(RELAY_GAS_BUDGET.relaySwap * MULTIPLIER + 1n);
        await expect(service.simulateAndWriteRelaySwap(swapPayload())).rejects.toThrow(/RelaySwaps execute rejected/);
        expect(writeContract).not.toHaveBeenCalled();
    });

    it("sendRawTransaction: estimates, caps at the swap budget, and refuses over-cap", async () => {
        const params = { to: PP_ROUTER, data: "0x" as const, value: 0n };
        const ok = stubClients(500_000n);
        await expect(service.sendRawTransaction(params)).resolves.toBe(TX_HASH);
        expect(ok.estimateGas).toHaveBeenCalledTimes(1);
        expect(ok.sendTransaction).toHaveBeenCalledWith(expect.objectContaining({ to: PP_ROUTER, gas: 525_000n }));

        const hostile = stubClients(30_000_000n);
        await expect(service.sendRawTransaction(params)).rejects.toThrow(/sendRawTransaction rejected/);
        expect(hostile.sendTransaction).not.toHaveBeenCalled();
    });

    // Pre-broadcast fee check (2026-11-19, ppETH withdrawals relayed at a loss): after the cap
    // check, the committed fee (native wei) must cover estimate × the gas price the relayer will
    // pay + the msg.value it fronts. Strict: one wei short is refused, nothing is sent.
    describe("pre-broadcast fee check", () => {
        const GAS_PRICE = 2_000_000_000n;
        const ESTIMATE = 1_000_000n;
        const COST = ESTIMATE * GAS_PRICE;

        function pinGasPrice(price: bigint) {
            return jest
                .spyOn(service as unknown as { relayGasPrice: () => Promise<bigint> }, "relayGasPrice")
                .mockResolvedValue(price);
        }

        it("relays when the fee exactly covers estimate × gas price", async () => {
            const { writeContract } = stubClients(ESTIMATE);
            pinGasPrice(GAS_PRICE);
            await expect(service.simulateAndWriteRelay(relayPayload({ committedFeeWei: COST }))).resolves.toBe(TX_HASH);
            expect(writeContract).toHaveBeenCalledTimes(1);
        });

        it("refuses a fee one wei short with a re-quote 400 and sends nothing", async () => {
            const { writeContract } = stubClients(ESTIMATE);
            pinGasPrice(GAS_PRICE);
            const promise = service.simulateAndWriteRelay(relayPayload({ committedFeeWei: COST - 1n }));
            await expect(promise).rejects.toBeInstanceOf(BadRequestException);
            await expect(promise).rejects.toThrow(/Relay rejected: the quoted relay fee no longer covers.*request a new quote/);
            expect(writeContract).not.toHaveBeenCalled();
            expect(mockLogger.error).toHaveBeenCalledWith(expect.stringMatching(/no longer covers/));
        });

        it("counts the native value the relayer fronts (extraGas / swap nativeGas) as cost", async () => {
            const { simulateContract, writeContract } = stubClients(ESTIMATE);
            simulateContract.mockResolvedValue({ request: { some: "request", value: 5n } } as never);
            pinGasPrice(GAS_PRICE);
            await expect(service.simulateAndWriteRelay(relayPayload({ committedFeeWei: COST + 4n }))).rejects.toThrow(
                /\+ 5 wei native value/
            );
            expect(writeContract).not.toHaveBeenCalled();
            await expect(service.simulateAndWriteRelay(relayPayload({ committedFeeWei: COST + 5n }))).resolves.toBe(
                TX_HASH
            );
        });

        it("guards every relay path, not just plain withdrawals", async () => {
            const short = { committedFeeWei: COST - 1n };
            const { writeContract } = stubClients(ESTIMATE);
            pinGasPrice(GAS_PRICE);
            await expect(
                service.simulateAndWriteRelay(relayPayload({ ...short, processorAddress: PP_ROUTER, minUnderlyingOut: 1n }))
            ).rejects.toThrow(/PPRouter withdrawToUnderlying rejected: the quoted relay fee/);
            await expect(service.simulateAndWriteRelayTransfer(relayPayload(short))).rejects.toThrow(
                /PoolVault transact rejected: the quoted relay fee/
            );
            await expect(service.simulateAndWriteRelaySwap(swapPayload(short))).rejects.toThrow(
                /RelaySwaps execute rejected: the quoted relay fee/
            );
            await expect(service.simulateAndWriteRelaySwap(swapPayload({ ...short, zap: ZAP }))).rejects.toThrow(
                /RelaySwaps executeUnwrapped rejected: the quoted relay fee/
            );
            expect(writeContract).not.toHaveBeenCalled();
        });

        it("points a refused swap at the missing `deposit` before blaming gas prices", async () => {
            stubClients(ESTIMATE);
            pinGasPrice(GAS_PRICE);
            await expect(
                service.simulateAndWriteRelaySwap(swapPayload({ committedFeeWei: COST - 1n }))
            ).rejects.toThrow(/without `deposit` \(older SDKs do not send it\), request a new quote with it/);
            await expect(service.simulateAndWriteRelay(relayPayload({ committedFeeWei: COST - 1n }))).rejects.not.toThrow(
                /deposit/
            );
        });

        it("runs after the gas cap: an over-cap estimate is still refused as over-cap", async () => {
            stubClients(RELAY_GAS_BUDGET.relay * MULTIPLIER + 1n);
            const price = pinGasPrice(GAS_PRICE);
            await expect(service.simulateAndWriteRelay(relayPayload())).rejects.toThrow(/exceeds the relayer's cap/);
            expect(price).not.toHaveBeenCalled();
        });

        it("quotes price gas at the same expected broadcast price the check uses (cached)", async () => {
            stubClients(ESTIMATE);
            const price = pinGasPrice(1_234n);
            await expect(service.getGasPrice()).resolves.toBe(1_234n);
            price.mockResolvedValue(9_999n);
            await expect(service.getGasPrice()).resolves.toBe(1_234n); // GAS_PRICE_TTL_MS cache
            expect(price).toHaveBeenCalledTimes(1);
        });

        it("pages operators once a burst of refusals hits one chain, not on a single refusal", async () => {
            // Far-future clock: refusals from earlier tests in this file fall out of the window.
            const now = jest.spyOn(Date, "now").mockReturnValue(Date.UTC(2100, 0, 1));
            try {
                stubClients(ESTIMATE);
                pinGasPrice(GAS_PRICE);
                const alerts = () =>
                    mockLogger.error.mock.calls.filter(([, meta]) => (meta as { alert?: boolean } | undefined)?.alert);
                for (let i = 1; i < FEE_REFUSAL_ALERT_THRESHOLD; i++) {
                    await expect(service.simulateAndWriteRelay(relayPayload({ committedFeeWei: 0n }))).rejects.toThrow(
                        BadRequestException
                    );
                }
                expect(alerts()).toHaveLength(0);
                await expect(service.simulateAndWriteRelay(relayPayload({ committedFeeWei: 0n }))).rejects.toThrow(
                    BadRequestException
                );
                expect(alerts()).toEqual([
                    [expect.stringMatching(/RELAY FEES BELOW COST on chain 31341/), { alert: true, dedupKey: "relay.feeBelowCost.31341" }],
                ]);
            } finally {
                now.mockRestore();
            }
        });

        it("recordFeeRefusal: counts within the window only and restarts after a burst", () => {
            const key = "evm:fee-refusal-unit" as never;
            const t0 = 1_000_000;
            for (let i = 0; i < FEE_REFUSAL_ALERT_THRESHOLD - 1; i++) expect(recordFeeRefusal(key, t0 + i)).toBe(false);
            // The earlier ones expired: a late refusal starts a fresh count instead of completing the burst.
            expect(recordFeeRefusal(key, t0 + FEE_REFUSAL_ALERT_WINDOW_MS + 10)).toBe(false);
            const t1 = t0 + 3 * FEE_REFUSAL_ALERT_WINDOW_MS; // past every earlier refusal
            for (let i = 0; i < FEE_REFUSAL_ALERT_THRESHOLD - 1; i++) expect(recordFeeRefusal(key, t1 + i)).toBe(false);
            expect(recordFeeRefusal(key, t1 + 100)).toBe(true);
            expect(recordFeeRefusal(key, t1 + 101)).toBe(false); // window restarted after the page
        });

        it("tells an over-budget estimate apart from a gas-price move (a re-quote cannot fix it)", async () => {
            const overBudget = RELAY_GAS_BUDGET.relay + 150_000n; // under the cap, over the priced gas
            const { writeContract } = stubClients(overBudget);
            pinGasPrice(GAS_PRICE);
            const promise = service.simulateAndWriteRelay(relayPayload({ committedFeeWei: overBudget * GAS_PRICE - 1n }));
            await expect(promise).rejects.toBeInstanceOf(BadRequestException);
            await expect(promise).rejects.toThrow(
                new RegExp(`needs ${overBudget} gas but the relayer prices it at ${RELAY_GAS_BUDGET.relay} gas on this chain`)
            );
            await expect(promise).rejects.not.toThrow(/Gas prices have moved/);
            expect(writeContract).not.toHaveBeenCalled();
        });

        it("prices the cap for the proof's real input count and hints at an under-declared quote", async () => {
            const threeInputs = {
                ...minimalProof,
                parsedPubSignals: { nullifierHashes: ["0xin01", "0xin02", "0xin03"], outputCommitments: ["0xout01"] },
            } as unknown as ReshapedProof;
            const budget3 = RELAY_GAS_BUDGET.relay + 2n * RELAY_GAS_BUDGET.extraInput;
            // Over the one-input cap, within the three-input cap: relayed when the fee covers it.
            const estimate = RELAY_GAS_BUDGET.relay * MULTIPLIER + 1n;
            expect(estimate).toBeLessThan(budget3 * MULTIPLIER);
            const ok = stubClients(estimate);
            pinGasPrice(1n);
            await expect(service.simulateAndWriteRelay(relayPayload({ proof: threeInputs }))).resolves.toBe(TX_HASH);
            expect(ok.writeContract).toHaveBeenCalledTimes(1);

            // Fee quoted for one input (older SDK) against a 3-input proof: refused, with the hint.
            const underQuoted = stubClients(RELAY_GAS_BUDGET.relay + RELAY_GAS_BUDGET.extraInput); // under budget3
            pinGasPrice(GAS_PRICE);
            await expect(
                service.simulateAndWriteRelay(
                    relayPayload({ proof: threeInputs, committedFeeWei: RELAY_GAS_BUDGET.relay * GAS_PRICE })
                )
            ).rejects.toThrow(/spends 3 input notes.*inputs: 3/);
            expect(underQuoted.writeContract).not.toHaveBeenCalled();
        });

        it("relayCostWei = gas × price + fronted value", () => {
            expect(relayCostWei(1_000n, 3n, 7n)).toBe(3_007n);
        });
    });
});

describe("expectedGasPrice", () => {
    const CHAIN = 31377 as never;
    const ENV = "MIN_PRIORITY_FEE_WEI";
    const saved = process.env[ENV];
    afterEach(() => {
        if (saved === undefined) delete process.env.MIN_PRIORITY_FEE_WEI;
        else process.env[ENV] = saved;
    });

    function client(opts: { baseFee?: bigint | null; tip?: bigint | Error; gasPrice?: bigint; blockError?: Error }) {
        return {
            getBlock: jest.fn(async () => {
                if (opts.blockError) throw opts.blockError;
                return { baseFeePerGas: opts.baseFee };
            }),
            estimateMaxPriorityFeePerGas: jest.fn(async () => {
                if (opts.tip instanceof Error) throw opts.tip;
                return opts.tip ?? 0n;
            }),
            getGasPrice: jest.fn(async () => opts.gasPrice ?? 0n),
        } as never;
    }

    it("is latest base fee + the RPC tip when it beats the floor", async () => {
        process.env[ENV] = "10";
        await expect(expectedGasPrice(client({ baseFee: 1_000n, tip: 50n }), CHAIN)).resolves.toBe(1_050n);
    });

    it("lifts the tip to MIN_PRIORITY_FEE_WEI, matching what the broadcast pays", async () => {
        process.env[ENV] = "200";
        await expect(expectedGasPrice(client({ baseFee: 1_000n, tip: 50n }), CHAIN)).resolves.toBe(1_200n);
    });

    it("falls back to the floor alone when the tip read fails", async () => {
        process.env[ENV] = "30";
        await expect(expectedGasPrice(client({ baseFee: 1_000n, tip: new Error("rpc") }), CHAIN)).resolves.toBe(1_030n);
    });

    it("uses eth_gasPrice on a chain without a base fee (legacy pricing)", async () => {
        await expect(expectedGasPrice(client({ baseFee: null, gasPrice: 777n }), CHAIN)).resolves.toBe(777n);
    });

    it("throws when the base fee cannot be read — the relay must not go out unpriced", async () => {
        await expect(expectedGasPrice(client({ blockError: new Error("down") }), CHAIN)).rejects.toThrow("down");
    });
});
