/**
 * Per-chain forked check of the exact-input reshield executor route (fat/cheaper-swaps, 2026-11-23).
 *
 * For every chain with a LiFi Executor in LIFI_SWAP_EXECUTORS, forks the chain with anvil and,
 * with REAL LiFi quotes, runs the SDK's own estimate-then-prepare sizing for three pairs:
 *   native -> USDC (volatile), stable -> USDC (stable), USDC -> native (native deposit).
 * The deposit call is a sink that, like Entrypoint.deposit, pulls exactly the deposit amount
 * (ERC-20) or requires exactly its value (native). The composed swapAndExecute is sent from a
 * stand-in for RelaySwaps (anvil account #0, the leftover receiver), the swap legs are checked
 * against the prod RelaySwaps router allowlist, and the leftover is measured.
 *
 * Run (from packages/evm-sdk, core-sdk dist built):
 *   npx tsx scripts/fork-reshield-exactin/check.ts            # all chains
 *   CHAINS=1,56 npx tsx scripts/fork-reshield-exactin/check.ts
 * Optional env: RPC_<chainId> (upstream), LIFI_API_KEY.
 */
import { spawn, type ChildProcess } from "child_process";
import {
    createPublicClient,
    createTestClient,
    createWalletClient,
    encodeFunctionData,
    erc20Abi,
    http,
    parseAbi,
    parseEther,
    publicActions,
    type Address,
    type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
    EvmAddressEqualityComparator,
    EvmSwapChainAdapter,
    LIFI_SWAP_EXECUTORS,
    LiFiSwapQuoteProvider,
    NATIVE_ASSET_ADDRESS,
} from "../../src/internal.js";
// Not part of core-sdk's public API: the very helpers PoolSessionReshield sizes and composes with.
import {
    composeExecutorExactInSwapThenCall,
    quoteExecutorExactIn,
    type ExecutorCallContext,
} from "../../../core-sdk/src/internal.js";

const SINK = "0x00000000000000000000000000000000005157ab" as Address;
const SINK_CODE = "0x608060405260043610610028575f3560e01c80636da77ec31461002c578063aa3d7a4d14610048575b5f5ffd5b6100466004803603810190610041919061023c565b610070565b005b348015610053575f5ffd5b5061006e600480360381019061006991906102c1565b6100b5565b005b8034146100b2576040517f08c379a00000000000000000000000000000000000000000000000000000000081526004016100a990610359565b60405180910390fd5b50565b5f5f8373ffffffffffffffffffffffffffffffffffffffff166323b872dd60e01b3330866040516024016100eb93929190610395565b604051602081830303815290604052907bffffffffffffffffffffffffffffffffffffffffffffffffffffffff19166020820180517bffffffffffffffffffffffffffffffffffffffffffffffffffffffff8381831617835250505050604051610155919061041c565b5f604051808303815f865af19150503d805f811461018e576040519150601f19603f3d011682016040523d82523d5f602084013e610193565b606091505b50915091508180156101c057505f815114806101bf5750808060200190518101906101be9190610467565b5b5b6101ff576040517f08c379a00000000000000000000000000000000000000000000000000000000081526004016101f6906104dc565b60405180910390fd5b50505050565b5f5ffd5b5f819050919050565b61021b81610209565b8114610225575f5ffd5b50565b5f8135905061023681610212565b92915050565b5f6020828403121561025157610250610205565b5b5f61025e84828501610228565b91505092915050565b5f73ffffffffffffffffffffffffffffffffffffffff82169050919050565b5f61029082610267565b9050919050565b6102a081610286565b81146102aa575f5ffd5b50565b5f813590506102bb81610297565b92915050565b5f5f604083850312156102d7576102d6610205565b5b5f6102e4858286016102ad565b92505060206102f585828601610228565b9150509250929050565b5f82825260208201905092915050565b7f77726f6e672076616c75650000000000000000000000000000000000000000005f82015250565b5f610343600b836102ff565b915061034e8261030f565b602082019050919050565b5f6020820190508181035f83015261037081610337565b9050919050565b61038081610286565b82525050565b61038f81610209565b82525050565b5f6060820190506103a85f830186610377565b6103b56020830185610377565b6103c26040830184610386565b949350505050565b5f81519050919050565b5f81905092915050565b8281835e5f83830152505050565b5f6103f6826103ca565b61040081856103d4565b93506104108185602086016103de565b80840191505092915050565b5f61042782846103ec565b915081905092915050565b5f8115159050919050565b61044681610432565b8114610450575f5ffd5b50565b5f815190506104618161043d565b92915050565b5f6020828403121561047c5761047b610205565b5b5f61048984828501610453565b91505092915050565b7f70756c6c206661696c65640000000000000000000000000000000000000000005f82015250565b5f6104c6600b836102ff565b91506104d182610492565b602082019050919050565b5f6020820190508181035f8301526104f3816104ba565b905091905056fea2646970667358221220745f5d1e385d8eab282dfaaca42e6b01ec82c22a57a6000ffe57aa5f116c791b64736f6c63430008210033" as Hex;
const SINK_ABI = parseAbi([
    "function pullErc20(address token, uint256 amount)",
    "function takeNative(uint256 expected) payable",
]);
const RELAY_SWAPS = "0xd0395c08DD8eA7671a7A65bDca8E473e8E8260a8" as Address;
const APPROVED_ROUTERS_ABI = parseAbi(["function approvedRouters(address) view returns (bool)"]);
// A fresh key, never anvil's well-known dev account: on mainnet that address carries an EIP-7702
// delegation to a sweeper that forwards any ETH it receives, which hides native leftovers.
const ACCOUNT = privateKeyToAccount(generatePrivateKey());

// Mirrors PoolSessionReshield's sizing constants.
const MARGIN_BPS = { stable: 2n, volatile: 10n };
const SURPLUS_TOLERANCE_BPS = { stable: 5n, volatile: 30n };

interface ChainCase {
    chainId: number;
    rpc: string;
    nativeIn: bigint;
    usdc: Address;
    stableIn: Address;
}

const CHAINS: ChainCase[] = [
    { chainId: 1, rpc: "https://ethereum-rpc.publicnode.com", nativeIn: parseEther("0.2"), usdc: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", stableIn: "0xdAC17F958D2ee523a2206206994597C13D831ec7" },
    { chainId: 10, rpc: "https://mainnet.optimism.io", nativeIn: parseEther("0.2"), usdc: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85", stableIn: "0x94b008aA00579c1307B0EF2c499aD98a8ce58e58" },
    { chainId: 56, rpc: "https://bsc-dataseed.bnbchain.org", nativeIn: parseEther("0.6"), usdc: "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d", stableIn: "0x55d398326f99059fF775485246999027B3197955" },
    { chainId: 8453, rpc: "https://mainnet.base.org", nativeIn: parseEther("0.2"), usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", stableIn: "0xd9aAEc86B65D86f6A7B5B1b0c42FFA531710b6CA" },
];

const provider = new LiFiSwapQuoteProvider({ apiKey: process.env.LIFI_API_KEY });

async function startFork(rpc: string, port: number): Promise<{ url: string; proc: ChildProcess }> {
    const proc = spawn("anvil", ["--fork-url", rpc, "--port", String(port), "--silent"], { stdio: "ignore" });
    const url = `http://127.0.0.1:${port}`;
    const probe = createPublicClient({ transport: http(url) });
    for (let i = 0; i < 120; i++) {
        try {
            await probe.getBlockNumber();
            return { url, proc };
        } catch {
            await new Promise((r) => setTimeout(r, 500));
        }
    }
    proc.kill("SIGKILL");
    throw new Error(`anvil fork of ${rpc} did not start`);
}

type Client = ReturnType<typeof makeClient>;
function makeClient(url: string) {
    return createWalletClient({ account: ACCOUNT, transport: http(url) }).extend(publicActions);
}

async function balanceOf(client: Client, token: Address, who: Address): Promise<bigint> {
    if (token.toLowerCase() === NATIVE_ASSET_ADDRESS.toLowerCase()) return client.getBalance({ address: who });
    return client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [who] });
}

/** Buys `token` with native coin through a plain LiFi quote, so the stable/USDC cases have input. */
async function acquire(client: Client, chainId: number, token: Address, nativeAmount: bigint): Promise<bigint> {
    const q = await provider.getSwapQuote({
        fromChainId: chainId, toChainId: chainId, fromToken: NATIVE_ASSET_ADDRESS, toToken: token,
        fromAddress: ACCOUNT.address, toAddress: ACCOUNT.address, amount: nativeAmount.toString(),
        amountType: "from", slippage: 0.01,
    });
    const before = await balanceOf(client, token, ACCOUNT.address);
    const hash = await client.sendTransaction({ to: q.transactionTo, data: q.transactionData, value: nativeAmount, chain: null });
    const r = await client.waitForTransactionReceipt({ hash });
    if (r.status !== "success") throw new Error(`acquire ${token} reverted`);
    return (await balanceOf(client, token, ACCOUNT.address)) - before;
}

interface Result {
    chain: number;
    pair: string;
    ok: boolean;
    detail: string;
    dustBps?: number;
}

async function runCase(client: Client, chainId: number, pair: string, inputToken: Address, outputToken: Address, inputAmount: bigint): Promise<Result> {
    const executor = LIFI_SWAP_EXECUTORS[chainId]!;
    const adapter = new EvmSwapChainAdapter({ rpcInteractor: undefined as never });
    const ctx: ExecutorCallContext<unknown, Address> = {
        swapChainAdapter: adapter as never,
        addressEqualityComparator: new EvmAddressEqualityComparator(),
        executor,
        nativeAssetAddress: NATIVE_ASSET_ADDRESS,
        chainId,
        assertAllowed: async (address, role) => {
            const ok = await client.readContract({ address: RELAY_SWAPS, abi: APPROVED_ROUTERS_ABI, functionName: "approvedRouters", args: [address] });
            if (!ok) throw new Error(`${role} ${address} is not in RelaySwaps.approvedRouters`);
        },
    };
    const nativeOut = outputToken.toLowerCase() === NATIVE_ASSET_ADDRESS.toLowerCase();
    try {
        // Estimate: one exact-input quote, deposit = toAmountMin less the per-pair margin.
        const est = await quoteExecutorExactIn(ctx, provider, { inputToken, outputToken, inputAmount });
        const min = BigInt(est.quote.toAmountMin);
        const marginBps = est.stable ? MARGIN_BPS.stable : MARGIN_BPS.volatile;
        const margin = (min * marginBps) / 10_000n;
        const deposit = min - (margin > 1n ? margin : 1n);

        // Prepare: re-quote and compose against the deposit "proven" from the estimate.
        const callData = nativeOut
            ? encodeFunctionData({ abi: SINK_ABI, functionName: "takeNative", args: [deposit] })
            : encodeFunctionData({ abi: SINK_ABI, functionName: "pullErc20", args: [outputToken, deposit] });
        const composed = await composeExecutorExactInSwapThenCall(ctx, provider, {
            inputToken, outputToken, inputAmount, callTarget: SINK, callData,
            depositValue: nativeOut ? deposit : 0n, totalDepositCost: deposit, receiver: ACCOUNT.address,
        }, (reason) => { throw new Error(`compose refused: ${reason}`); },
        (g, c) => { throw new Error(`quote moved: guarantees ${g} < deposit ${c} (ReshieldQuoteMoved short)`); });
        const expected = BigInt(composed.quote.toAmount);
        const surplusBps = composed.slippageBps + marginBps + (est.stable ? SURPLUS_TOLERANCE_BPS.stable : SURPLUS_TOLERANCE_BPS.volatile);
        if (expected - deposit > (expected * surplusBps) / 10_000n) {
            return { chain: chainId, pair, ok: false, detail: `prepare would refuse: surplus (ReshieldQuoteMoved surplus) expected ${expected} vs deposit ${deposit}` };
        }

        if (!nativeOut || inputToken.toLowerCase() !== NATIVE_ASSET_ADDRESS.toLowerCase()) {
            if (inputToken.toLowerCase() !== NATIVE_ASSET_ADDRESS.toLowerCase()) {
                const approveHash = await client.writeContract({ address: inputToken, abi: erc20Abi, functionName: "approve", args: [executor.erc20Proxy, inputAmount], chain: null });
                await client.waitForTransactionReceipt({ hash: approveHash });
            }
        }
        const execBefore = await balanceOf(client, outputToken, executor.executor);
        const sinkBefore = await balanceOf(client, outputToken, SINK);
        const outBefore = await balanceOf(client, outputToken, ACCOUNT.address);
        const hash = await client.sendTransaction({ to: executor.executor, data: composed.transactionData, value: composed.msgValue, chain: null, gas: 3_000_000n });
        const r = await client.waitForTransactionReceipt({ hash });
        if (r.status !== "success") {
            if (process.env.TRACE) {
                const { execSync } = await import("child_process");
                try {
                    console.log(execSync(`cast run ${hash} --rpc-url ${(client.transport as { url?: string }).url} 2>&1 | tail -60`).toString());
                } catch (e) { console.log(String(e)); }
            }
            return { chain: chainId, pair, ok: false, detail: `swapAndExecute reverted (tx ${hash})` };
        }
        const sinkGot = (await balanceOf(client, outputToken, SINK)) - sinkBefore;
        const stranded = (await balanceOf(client, outputToken, executor.executor)) - execBefore;
        let leftover = (await balanceOf(client, outputToken, ACCOUNT.address)) - outBefore;
        if (nativeOut) leftover += r.gasUsed * r.effectiveGasPrice; // the sender paid gas in native
        if (process.env.TRACE && nativeOut) {
            const { execSync } = await import("child_process");
            console.log(`TRACE ${chainId} ${pair} tx ${hash} gasCost ${r.gasUsed * r.effectiveGasPrice}`);
            try {
                console.log(execSync(`cast run ${hash} --rpc-url ${(client.transport as { url?: string }).url} 2>&1 | grep -iE "transfer|withdraw|deposit|value:|Leftover|0x[0-9a-f]{40}::.*\\{value" | head -40`).toString());
            } catch (e) { console.log(String(e)); }
        }
        const delivered = sinkGot + leftover;
        const dustBps = Number((leftover * 1_000_000n) / (delivered === 0n ? 1n : delivered)) / 100;
        const ok = sinkGot === deposit && stranded === 0n;
        return {
            chain: chainId, pair, ok, dustBps,
            detail: `slippage ${composed.slippageBps}bps${est.stable ? " stable" : ""}, deposit ${deposit}, sink got ${sinkGot}, leftover ${leftover} (${dustBps.toFixed(2)} bps), left in executor ${stranded}, quoted out ${expected}, gas ${r.gasUsed}`,
        };
    } catch (error) {
        return { chain: chainId, pair, ok: false, detail: error instanceof Error ? error.message.split("\n")[0] : String(error) };
    }
}

async function runChain(c: ChainCase, port: number): Promise<Result[]> {
    const rpc = process.env[`RPC_${c.chainId}`] ?? c.rpc;
    const fork = await startFork(rpc, port);
    try {
        const client = makeClient(fork.url);
        const test = createTestClient({ mode: "anvil", transport: http(fork.url) });
        await test.setCode({ address: SINK, bytecode: SINK_CODE });
        await test.setBalance({ address: ACCOUNT.address, value: parseEther("100") });
        const results: Result[] = [];
        results.push(await runCase(client, c.chainId, "native->USDC", NATIVE_ASSET_ADDRESS, c.usdc, c.nativeIn));
        const stableAmt = await acquire(client, c.chainId, c.stableIn, c.nativeIn * 2n);
        results.push(await runCase(client, c.chainId, "stable->USDC", c.stableIn, c.usdc, stableAmt));
        const usdcAmt = await acquire(client, c.chainId, c.usdc, c.nativeIn);
        results.push(await runCase(client, c.chainId, "USDC->native", c.usdc, NATIVE_ASSET_ADDRESS, usdcAmt));
        return results;
    } catch (error) {
        return [{ chain: c.chainId, pair: "setup", ok: false, detail: error instanceof Error ? error.message.split("\n")[0] : String(error) }];
    } finally {
        fork.proc.kill("SIGKILL");
    }
}

async function main(): Promise<void> {
    const only = process.env.CHAINS?.split(",").map(Number);
    const chains = CHAINS.filter((c) => LIFI_SWAP_EXECUTORS[c.chainId] && (!only || only.includes(c.chainId)));
    const all = await Promise.all(chains.map((c, i) => runChain(c, 8600 + i)));
    let failed = 0;
    for (const r of all.flat()) {
        if (!r.ok) failed++;
        console.log(`${r.ok ? "PASS" : "FAIL"}  chain ${r.chain}  ${r.pair.padEnd(13)} ${r.detail}`);
    }
    process.exit(failed ? 1 : 0);
}

void main();
