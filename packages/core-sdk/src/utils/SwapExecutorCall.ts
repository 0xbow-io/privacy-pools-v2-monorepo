import type {
    Hex,
    IAddressEqualityComparator,
    ISwapChainAdapter,
    ISwapQuoteProvider,
    SwapExecutorAddresses,
    SwapQuoteResult,
    SwapThenCallParams,
} from "../internal.js";
import { SwapQuoteMismatch, UnexpectedTransactionTarget } from "../internal.js";

/**
 * Slippage the composed executor swap is quoted with when the caller passes none: the
 * aggregator's same-chain default, passed explicitly so the fallback padding below always
 * matches the floor the provider applies.
 */
export const EXECUTOR_SWAP_SLIPPAGE_BPS = 50n;
/**
 * Lowest slippage the executor swap is quoted with, whatever the caller asks: below it the swap's
 * guaranteed output tracks the quote so closely that a block of price movement reverts it.
 */
export const EXECUTOR_SWAP_MIN_SLIPPAGE_BPS = 10n;
/** Output padding beyond that slippage on the fallback quote, absorbing rounding in `toAmountMin`. */
export const EXECUTOR_SWAP_OUTPUT_MARGIN_BPS = 10n;
/**
 * Default slippage of an exact-input executor swap between two stablecoins (see
 * {@link isStableSwapQuote}): their price barely moves, so a tight bound keeps the guaranteed
 * output (and with it the deposit sized from it) close to what the swap really delivers.
 */
export const STABLE_EXECUTOR_SWAP_SLIPPAGE_BPS = 10n;

/**
 * Token symbols treated as USD stablecoins when choosing an exact-input executor swap's default
 * slippage and its sizing margin. Matched case-insensitively against the symbols the aggregator
 * echoes; a yield share's swap leg runs on its underlying, so pp* outputs are covered by their
 * underlying's symbol. A symbol missing here only costs a wider default, never a failed swap.
 */
export const STABLE_TOKEN_SYMBOLS: ReadonlySet<string> = new Set([
    "USDC",
    "USDC.E",
    "USDBC",
    "USDT",
    "USDT0",
    "USD\u20AE0",
    "DAI",
    "USDS",
    "FDUSD",
    "PYUSD",
]);

/**
 * What every session that composes or vets an executor swap-then-call shares: the chain adapter,
 * the executor and its proxy, and the allowlist check of the caller's own chain.
 */
export interface ExecutorCallContext<TTx, TAddress> {
    swapChainAdapter: ISwapChainAdapter<TTx, TAddress>;
    addressEqualityComparator: IAddressEqualityComparator<TAddress>;
    executor: SwapExecutorAddresses<TAddress>;
    nativeAssetAddress: TAddress;
    chainId: number;
    /**
     * Rejects an address that is not in RelaySwaps.approvedRouters.
     *
     * @throws {UnallowedLiFiAddress} If the address is not approved.
     */
    assertAllowed(address: TAddress, role: string): Promise<void>;
}

/** The composition {@link composeExecutorSwapThenCall} built, and the values it pinned. */
export interface ComposedExecutorCall<TAddress> {
    transactionData: Hex;
    inputAmount: bigint;
    callValue: bigint;
    /** The transaction's own value: the input amount for a native input, else 0. */
    msgValue: bigint;
    quote: SwapQuoteResult<TAddress>;
}

/**
 * Every argument of an executor swap-then-call, each pinned to an explicit expected value.
 * `call` is the exact deposit call when its calldata is in scope, else the set of targets it may
 * hit (the proof binds the calldata). `msgValue` is the transaction's own value when the caller
 * signs it (expected: the input amount for a native input, else 0); omitted when another contract
 * submits the call and sets its value.
 */
export interface ExecutorCallExpectations<TAddress> {
    receiver: TAddress;
    inputToken: TAddress;
    inputAmount: bigint;
    outputToken: TAddress;
    call: { target: TAddress; data: Hex } | { targets: TAddress[] };
    callValue: bigint;
    msgValue?: bigint;
}

/**
 * Quotes an ordinary exact-out swap of `inputToken` into `outputToken` paid to the executor, and
 * composes the one executor call that runs it unchanged, then the deposit call handed exactly
 * what it consumes: its own value for the native coin, `totalDepositCost` as an executor approval
 * for an ERC-20 (whose call must then carry no value). The swap is first quoted for exactly that
 * amount: an exact-output aggregator quote already pads its input so its guaranteed minimum covers
 * the requested output, and padding the target as well would deliver the surplus as dust. Only
 * when that guarantee falls short is it re-quoted for the amount grossed up for the slippage plus
 * a margin; the guaranteed minimum must cover the amount either way. Leftovers go to `receiver`.
 *
 * @param refuse - Throws the caller's own error for a composition that cannot be built.
 * @throws {SwapQuoteMismatch} If the quote routes different tokens or chains than requested.
 * @throws {UnallowedLiFiAddress} If the swap's target or approval address is not allowlisted.
 */
export async function composeExecutorSwapThenCall<TTx, TAddress>(
    ctx: ExecutorCallContext<TTx, TAddress>,
    swapQuoteProvider: ISwapQuoteProvider<TAddress>,
    args: {
        inputToken: TAddress;
        outputToken: TAddress;
        callTarget: TAddress;
        callData: Hex;
        /** The deposit call's own native value. */
        depositValue: bigint;
        totalDepositCost: bigint;
        receiver: TAddress;
        /**
         * Slippage to quote the swap with, in bps; defaults to {@link EXECUTOR_SWAP_SLIPPAGE_BPS}
         * and never goes below {@link EXECUTOR_SWAP_MIN_SLIPPAGE_BPS}.
         */
        slippageBps?: bigint;
    },
    refuse: (reason: string) => never,
): Promise<ComposedExecutorCall<TAddress>> {
    const { swapChainAdapter: adapter, executor } = ctx;
    const callValue = depositCallValue(ctx, args, refuse);

    const slippageBps = executorSwapSlippageBps(args.slippageBps);
    const quoteFor = async (target: bigint): Promise<SwapQuoteResult<TAddress>> => {
        const quoted = await swapQuoteProvider.getSwapQuote({
            fromChainId: ctx.chainId,
            toChainId: ctx.chainId,
            fromToken: args.inputToken,
            toToken: args.outputToken,
            fromAddress: executor.executor,
            toAddress: executor.executor,
            amount: target.toString(),
            amountType: "to",
            slippage: Number(slippageBps) / 10_000,
        });
        assertExecutorSwapQuoteRouted(adapter, quoted, {
            fromToken: args.inputToken,
            toToken: args.outputToken,
            chainId: ctx.chainId,
        });
        return quoted;
    };
    let quote = await quoteFor(callValue);
    if (BigInt(quote.toAmountMin) < callValue) {
        const floorBps = 10_000n - slippageBps - EXECUTOR_SWAP_OUTPUT_MARGIN_BPS;
        quote = await quoteFor((callValue * 10_000n + floorBps - 1n) / floorBps);
    }
    if (BigInt(quote.toAmountMin) < callValue) {
        return refuse(`the swap guarantees only ${quote.toAmountMin} of ${callValue}`);
    }
    return encodeComposedExecutorCall(ctx, quote, { ...args, callValue }, refuse);
}

/**
 * What the executor hands the deposit call: its own value for a native-coin deposit, else
 * `totalDepositCost` as an approval (the call then carrying no value).
 */
function depositCallValue<TTx, TAddress>(
    ctx: ExecutorCallContext<TTx, TAddress>,
    args: { inputToken: TAddress; outputToken: TAddress; depositValue: bigint; totalDepositCost: bigint },
    refuse: (reason: string) => never,
): bigint {
    const adapter = ctx.swapChainAdapter;
    if (adapter.isSameToken(args.inputToken, args.outputToken)) {
        return refuse("the input is already the token the deposit needs");
    }
    const nativeOutput = adapter.isSameToken(args.outputToken, ctx.nativeAssetAddress);
    if (nativeOutput ? args.depositValue === 0n : args.depositValue !== 0n) {
        return refuse(
            nativeOutput
                ? "a native-coin deposit call carries no value"
                : "an ERC-20 deposit call carries native value",
        );
    }
    const callValue = nativeOutput ? args.depositValue : args.totalDepositCost;
    if (callValue === 0n) {
        return refuse("the deposit consumes nothing");
    }
    return callValue;
}

/** Vets a quoted executor swap and encodes it, unchanged, followed by the deposit call. */
async function encodeComposedExecutorCall<TTx, TAddress>(
    ctx: ExecutorCallContext<TTx, TAddress>,
    quote: SwapQuoteResult<TAddress>,
    args: {
        inputToken: TAddress;
        outputToken: TAddress;
        callTarget: TAddress;
        callData: Hex;
        callValue: bigint;
        receiver: TAddress;
    },
    refuse: (reason: string) => never,
): Promise<ComposedExecutorCall<TAddress>> {
    const { swapChainAdapter: adapter, executor } = ctx;
    if (!adapter.isAddressEmbeddedInCalldata(quote.transactionData, executor.executor)) {
        return refuse("the swap does not pay the executor");
    }
    await ctx.assertAllowed(quote.transactionTo, "swap transactionTo");
    await ctx.assertAllowed(quote.approvalAddress, "swap approvalAddress");

    const inputAmount = BigInt(quote.fromAmount);
    const nativeInput = adapter.isSameToken(args.inputToken, ctx.nativeAssetAddress);
    const transactionData = adapter.encodeSwapThenCall({
        swapTarget: quote.transactionTo,
        swapApprovalAddress: quote.approvalAddress,
        swapCallData: quote.transactionData,
        inputToken: args.inputToken,
        inputAmount,
        outputToken: args.outputToken,
        callTarget: args.callTarget,
        callData: args.callData,
        callValue: args.callValue,
        receiver: args.receiver,
    });
    return {
        transactionData,
        inputAmount,
        callValue: args.callValue,
        msgValue: nativeInput ? inputAmount : 0n,
        quote,
    };
}

/** An exact-input executor swap quote and the slippage it was quoted with. */
export interface ExecutorExactInQuote<TAddress> {
    quote: SwapQuoteResult<TAddress>;
    slippageBps: bigint;
    /** Whether both legs are stablecoins ({@link isStableSwapQuote}). */
    stable: boolean;
}

/**
 * Quotes an exact-input swap of `inputAmount` of `inputToken` into `outputToken`, paid to the
 * executor. With no `slippageBps` from the caller the default is per pair: it is first quoted at
 * {@link STABLE_EXECUTOR_SWAP_SLIPPAGE_BPS} and, when the routed tokens turn out not to be two
 * stablecoins, re-quoted at {@link EXECUTOR_SWAP_SLIPPAGE_BPS}. A caller's slippage is used as
 * given (never below {@link EXECUTOR_SWAP_MIN_SLIPPAGE_BPS}).
 *
 * @throws {SwapQuoteMismatch} If the quote routes different tokens or chains than requested.
 */
export async function quoteExecutorExactIn<TTx, TAddress>(
    ctx: ExecutorCallContext<TTx, TAddress>,
    swapQuoteProvider: ISwapQuoteProvider<TAddress>,
    args: { inputToken: TAddress; outputToken: TAddress; inputAmount: bigint; slippageBps?: bigint },
): Promise<ExecutorExactInQuote<TAddress>> {
    const quoteAt = async (slippageBps: bigint): Promise<SwapQuoteResult<TAddress>> => {
        const quoted = await swapQuoteProvider.getSwapQuote({
            fromChainId: ctx.chainId,
            toChainId: ctx.chainId,
            fromToken: args.inputToken,
            toToken: args.outputToken,
            fromAddress: ctx.executor.executor,
            toAddress: ctx.executor.executor,
            amount: args.inputAmount.toString(),
            amountType: "from",
            slippage: Number(slippageBps) / 10_000,
        });
        assertExecutorSwapQuoteRouted(ctx.swapChainAdapter, quoted, {
            fromToken: args.inputToken,
            toToken: args.outputToken,
            chainId: ctx.chainId,
        });
        return quoted;
    };
    if (args.slippageBps !== undefined) {
        const slippageBps = executorSwapSlippageBps(args.slippageBps);
        const quote = await quoteAt(slippageBps);
        return { quote, slippageBps, stable: isStableSwapQuote(quote) };
    }
    const stableQuote = await quoteAt(STABLE_EXECUTOR_SWAP_SLIPPAGE_BPS);
    if (isStableSwapQuote(stableQuote)) {
        return { quote: stableQuote, slippageBps: STABLE_EXECUTOR_SWAP_SLIPPAGE_BPS, stable: true };
    }
    const quote = await quoteAt(EXECUTOR_SWAP_SLIPPAGE_BPS);
    return { quote, slippageBps: EXECUTOR_SWAP_SLIPPAGE_BPS, stable: false };
}

/**
 * Composes the one executor call that swaps exactly `inputAmount` (an exact-input quote from
 * {@link quoteExecutorExactIn}, used unchanged) and then hands the deposit call exactly what it
 * consumes: its own value for the native coin, `totalDepositCost` as an executor approval for an
 * ERC-20. Whatever the swap delivers above that goes to `receiver`. The quote's guaranteed
 * minimum must cover the deposit; `shortfall` is called when it does not.
 *
 * @param refuse - Throws the caller's own error for a composition that cannot be built.
 * @param shortfall - Throws the caller's own error when the guaranteed output is below the deposit.
 * @throws {SwapQuoteMismatch} If the quote routes different tokens or chains than requested.
 * @throws {UnallowedLiFiAddress} If the swap's target or approval address is not allowlisted.
 */
export async function composeExecutorExactInSwapThenCall<TTx, TAddress>(
    ctx: ExecutorCallContext<TTx, TAddress>,
    swapQuoteProvider: ISwapQuoteProvider<TAddress>,
    args: {
        inputToken: TAddress;
        outputToken: TAddress;
        inputAmount: bigint;
        callTarget: TAddress;
        callData: Hex;
        /** The deposit call's own native value. */
        depositValue: bigint;
        totalDepositCost: bigint;
        receiver: TAddress;
        /** As {@link quoteExecutorExactIn}: omitted = per-pair default. */
        slippageBps?: bigint;
    },
    refuse: (reason: string) => never,
    shortfall: (guaranteed: bigint, callValue: bigint) => never,
): Promise<ComposedExecutorCall<TAddress> & ExecutorExactInQuote<TAddress>> {
    const callValue = depositCallValue(ctx, args, refuse);
    if (args.inputAmount <= 0n) {
        return refuse("the swap input is not positive");
    }
    const exactIn = await quoteExecutorExactIn(ctx, swapQuoteProvider, args);
    const { quote } = exactIn;
    if (BigInt(quote.fromAmount) !== args.inputAmount) {
        return refuse(`the exact-input swap pulls ${quote.fromAmount}, not the ${args.inputAmount} requested`);
    }
    if (BigInt(quote.toAmountMin) < callValue) {
        return shortfall(BigInt(quote.toAmountMin), callValue);
    }
    const composed = await encodeComposedExecutorCall(ctx, quote, { ...args, callValue }, refuse);
    return { ...composed, ...exactIn };
}

/**
 * The one validation of an executor transaction, shared by every session that signs or relays
 * one: it must be the executor called through its proxy, and its decoded swap-then-call must
 * match `expected` field by field, every value exactly. The swap leg must pay the executor, must
 * not itself call or approve an executor, and must be allowlisted.
 *
 * @throws {UnexpectedTransactionTarget} If any field differs from its expected value.
 * @throws {UnallowedLiFiAddress} If the swap leg's target or approval is not allowlisted.
 */
export async function assertExecutorCallMatches<TTx, TAddress>(
    ctx: ExecutorCallContext<TTx, TAddress>,
    tx: { transactionTo: TAddress; approvalAddress: TAddress; transactionData: Hex },
    expected: ExecutorCallExpectations<TAddress>,
): Promise<SwapThenCallParams<TAddress>> {
    const { swapChainAdapter: adapter, addressEqualityComparator: eq, executor } = ctx;
    const fail = (reason: string): never => {
        throw new UnexpectedTransactionTarget(`executor call: ${reason}`);
    };
    if (!eq.equals(tx.transactionTo, executor.executor)) {
        return fail(`target ${String(tx.transactionTo)} is not the executor`);
    }
    if (!eq.equals(tx.approvalAddress, executor.erc20Proxy)) {
        return fail(`approval address ${String(tx.approvalAddress)} is not the executor's ERC20Proxy ${String(executor.erc20Proxy)}`);
    }
    const decoded = adapter.decodeSwapThenCall(tx.transactionData);
    if (!decoded) {
        return fail("calldata is not a swap-then-call with the expected layout");
    }
    if (!eq.equals(decoded.receiver, expected.receiver)) {
        return fail(`receiver ${String(decoded.receiver)} is not ${String(expected.receiver)}`);
    }
    if (!adapter.isSameToken(decoded.inputToken, expected.inputToken) || decoded.inputAmount !== expected.inputAmount) {
        return fail(
            `input ${String(decoded.inputToken)} / ${decoded.inputAmount} is not ${String(expected.inputToken)} / ${expected.inputAmount}`,
        );
    }
    if (!adapter.isSameToken(decoded.outputToken, expected.outputToken)) {
        return fail(`output ${String(decoded.outputToken)} is not ${String(expected.outputToken)}`);
    }
    if ("target" in expected.call) {
        if (
            !eq.equals(decoded.callTarget, expected.call.target) ||
            decoded.callData.toLowerCase() !== expected.call.data.toLowerCase()
        ) {
            return fail(`deposit call to ${String(decoded.callTarget)} is not the validated deposit to ${String(expected.call.target)}`);
        }
    } else if (!expected.call.targets.some((t) => eq.equals(decoded.callTarget, t))) {
        return fail(`deposit call target ${String(decoded.callTarget)} is not an expected deposit target`);
    }
    if (decoded.callValue !== expected.callValue) {
        return fail(`deposit call is handed ${decoded.callValue}, expected exactly ${expected.callValue}`);
    }
    if (expected.msgValue !== undefined) {
        const nativeInput = adapter.isSameToken(decoded.inputToken, ctx.nativeAssetAddress);
        const expectedMsgValue = nativeInput ? decoded.inputAmount : 0n;
        if (expected.msgValue !== expectedMsgValue) {
            return fail(`transaction must carry ${expectedMsgValue} native value, got ${expected.msgValue}`);
        }
    }
    if (!adapter.isAddressEmbeddedInCalldata(decoded.swapCallData, executor.executor)) {
        return fail(`swap leg does not pay ${String(executor.executor)}`);
    }
    if (
        adapter.isSwapExecutorCall(decoded.swapCallData) ||
        (await adapter.isSwapExecutor(decoded.swapTarget)) ||
        (await adapter.isSwapExecutor(decoded.swapApprovalAddress))
    ) {
        return fail("swap leg must not itself call or approve a swap executor");
    }
    await ctx.assertAllowed(decoded.swapTarget, "executor swap target");
    await ctx.assertAllowed(decoded.swapApprovalAddress, "executor swap approvalAddress");
    return decoded;
}

/**
 * Asserts a same-chain swap quote routed the tokens and chain requested.
 *
 * @throws {SwapQuoteMismatch} If any routed field differs.
 */
function assertExecutorSwapQuoteRouted<TTx, TAddress>(
    adapter: ISwapChainAdapter<TTx, TAddress>,
    quote: SwapQuoteResult<TAddress>,
    expected: { fromToken: TAddress; toToken: TAddress; chainId: number },
): void {
    if (!adapter.isSameToken(quote.fromTokenAddress, expected.fromToken)) {
        throw new SwapQuoteMismatch("fromToken", String(expected.fromToken), String(quote.fromTokenAddress));
    }
    if (!adapter.isSameToken(quote.toTokenAddress, expected.toToken)) {
        throw new SwapQuoteMismatch("toToken", String(expected.toToken), String(quote.toTokenAddress));
    }
    if (quote.fromChainId !== expected.chainId) {
        throw new SwapQuoteMismatch("fromChainId", String(expected.chainId), String(quote.fromChainId));
    }
    if (quote.toChainId !== expected.chainId) {
        throw new SwapQuoteMismatch("toChainId", String(expected.chainId), String(quote.toChainId));
    }
}

/**
 * The slippage, in bps, an executor swap is quoted with: the caller's, or
 * {@link EXECUTOR_SWAP_SLIPPAGE_BPS} when none, never below {@link EXECUTOR_SWAP_MIN_SLIPPAGE_BPS}.
 */
export function executorSwapSlippageBps(requested?: bigint): bigint {
    const bps = requested ?? EXECUTOR_SWAP_SLIPPAGE_BPS;
    return bps < EXECUTOR_SWAP_MIN_SLIPPAGE_BPS ? EXECUTOR_SWAP_MIN_SLIPPAGE_BPS : bps;
}

/**
 * Whether a quote swaps one USD stablecoin into another, judged from the symbols the aggregator
 * echoes ({@link STABLE_TOKEN_SYMBOLS}); a quote without symbols is not.
 */
export function isStableSwapQuote<TAddress>(quote: SwapQuoteResult<TAddress>): boolean {
    const isStable = (symbol?: string): boolean =>
        symbol !== undefined && STABLE_TOKEN_SYMBOLS.has(symbol.toUpperCase());
    return isStable(quote.fromTokenSymbol) && isStable(quote.toTokenSymbol);
}
