/**
 * Native-output executor composition on a mainnet fork, with a Uniswap V3 swap leg instead of a
 * LiFi quote (deterministic, no API): USDC -> ETH exact-input, then the deposit call handed exactly
 * `deposit` wei, leftovers to the receiver. Reports where every wei of the swap output ends up.
 *
 *   node <vite-node> scripts/fork-reshield-exactin/native-output.ts
 */
import { spawn, execSync } from "child_process";
import {
    createPublicClient, createTestClient, createWalletClient, encodeFunctionData, erc20Abi, http,
    parseAbi, parseEther, publicActions, type Address, type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { EvmSwapChainAdapter, LIFI_SWAP_EXECUTORS, NATIVE_ASSET_ADDRESS } from "../../src/internal.js";

const RPC = process.env.RPC_1 ?? "https://ethereum-rpc.publicnode.com";
const PORT = 8650;
// A fresh key, never anvil's well-known dev account: on mainnet that address carries an EIP-7702
// delegation to a sweeper that forwards any ETH it receives, which hides native leftovers.
const ACCOUNT = privateKeyToAccount(generatePrivateKey());
const SINK = "0x00000000000000000000000000000000005157ab" as Address;
const SINK_CODE = "0x608060405260043610610028575f3560e01c80636da77ec31461002c578063aa3d7a4d14610048575b5f5ffd5b6100466004803603810190610041919061023c565b610070565b005b348015610053575f5ffd5b5061006e600480360381019061006991906102c1565b6100b5565b005b8034146100b2576040517f08c379a00000000000000000000000000000000000000000000000000000000081526004016100a990610359565b60405180910390fd5b50565b5f5f8373ffffffffffffffffffffffffffffffffffffffff166323b872dd60e01b3330866040516024016100eb93929190610395565b604051602081830303815290604052907bffffffffffffffffffffffffffffffffffffffffffffffffffffffff19166020820180517bffffffffffffffffffffffffffffffffffffffffffffffffffffffff8381831617835250505050604051610155919061041c565b5f604051808303815f865af19150503d805f811461018e576040519150601f19603f3d011682016040523d82523d5f602084013e610193565b606091505b50915091508180156101c057505f815114806101bf5750808060200190518101906101be9190610467565b5b5b6101ff576040517f08c379a00000000000000000000000000000000000000000000000000000000081526004016101f6906104dc565b60405180910390fd5b50505050565b5f5ffd5b5f819050919050565b61021b81610209565b8114610225575f5ffd5b50565b5f8135905061023681610212565b92915050565b5f6020828403121561025157610250610205565b5b5f61025e84828501610228565b91505092915050565b5f73ffffffffffffffffffffffffffffffffffffffff82169050919050565b5f61029082610267565b9050919050565b6102a081610286565b81146102aa575f5ffd5b50565b5f813590506102bb81610297565b92915050565b5f5f604083850312156102d7576102d6610205565b5b5f6102e4858286016102ad565b92505060206102f585828601610228565b9150509250929050565b5f82825260208201905092915050565b7f77726f6e672076616c75650000000000000000000000000000000000000000005f82015250565b5f610343600b836102ff565b915061034e8261030f565b602082019050919050565b5f6020820190508181035f83015261037081610337565b9050919050565b61038081610286565b82525050565b61038f81610209565b82525050565b5f6060820190506103a85f830186610377565b6103b56020830185610377565b6103c26040830184610386565b949350505050565b5f81519050919050565b5f81905092915050565b8281835e5f83830152505050565b5f6103f6826103ca565b61040081856103d4565b93506104108185602086016103de565b80840191505092915050565b5f61042782846103ec565b915081905092915050565b5f8115159050919050565b61044681610432565b8114610450575f5ffd5b50565b5f815190506104618161043d565b92915050565b5f6020828403121561047c5761047b610205565b5b5f61048984828501610453565b91505092915050565b7f70756c6c206661696c65640000000000000000000000000000000000000000005f82015250565b5f6104c6600b836102ff565b91506104d182610492565b602082019050919050565b5f6020820190508181035f8301526104f3816104ba565b905091905056fea2646970667358221220745f5d1e385d8eab282dfaaca42e6b01ec82c22a57a6000ffe57aa5f116c791b64736f6c63430008210033" as Hex;
const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as Address;
const WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2" as Address;
const ROUTER = "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45" as Address; // SwapRouter02
const QUOTER = "0x61fFE014bA17989E743c5F6cB21bF9697530B21e" as Address; // QuoterV2
const ADDRESS_THIS = "0x0000000000000000000000000000000000000002" as Address;
const ROUTER_ABI = parseAbi([
    "function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96)) payable returns (uint256)",
    "function unwrapWETH9(uint256 amountMinimum, address recipient) payable",
    "function multicall(bytes[] data) payable returns (bytes[])",
]);
const QUOTER_ABI = parseAbi([
    "function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96)) returns (uint256 amountOut,uint160,uint32,uint256)",
]);
const SINK_ABI = parseAbi(["function takeNative(uint256 expected) payable"]);

async function main(): Promise<void> {
    const proc = spawn("anvil", ["--fork-url", RPC, "--port", String(PORT), "--silent"], { stdio: "ignore" });
    const url = `http://127.0.0.1:${PORT}`;
    try {
        const probe = createPublicClient({ transport: http(url) });
        for (let i = 0; ; i++) {
            try { await probe.getBlockNumber(); break; } catch { if (i > 120) throw new Error("anvil"); await new Promise((r) => setTimeout(r, 500)); }
        }
        const client = createWalletClient({ account: ACCOUNT, transport: http(url) }).extend(publicActions);
        const test = createTestClient({ mode: "anvil", transport: http(url) });
        await test.setCode({ address: SINK, bytecode: SINK_CODE });
        await test.setBalance({ address: ACCOUNT.address, value: parseEther("100") });
        const executor = LIFI_SWAP_EXECUTORS[1]!;
        const bal = (t: Address, who: Address) => t === NATIVE_ASSET_ADDRESS
            ? client.getBalance({ address: who })
            : client.readContract({ address: t, abi: erc20Abi, functionName: "balanceOf", args: [who] });

        // Buy ~500 USDC.
        const buy = await client.writeContract({
            address: ROUTER, abi: ROUTER_ABI, functionName: "exactInputSingle", chain: null, value: parseEther("0.2"),
            args: [{ tokenIn: WETH, tokenOut: USDC, fee: 500, recipient: ACCOUNT.address, amountIn: parseEther("0.2"), amountOutMinimum: 0n, sqrtPriceLimitX96: 0n }],
        });
        await client.waitForTransactionReceipt({ hash: buy });
        const usdcIn = await bal(USDC, ACCOUNT.address);

        // "Quote": expected ETH out, min at 50 bps, deposit 10 bps under the min (the SDK's volatile sizing).
        const { result } = await client.simulateContract({
            address: QUOTER, abi: QUOTER_ABI, functionName: "quoteExactInputSingle",
            args: [{ tokenIn: USDC, tokenOut: WETH, amountIn: usdcIn, fee: 500, sqrtPriceLimitX96: 0n }],
        });
        const expected = result[0];
        const min = (expected * 9_950n) / 10_000n;
        const deposit = min - (min * 10n) / 10_000n;

        const swapCallData = encodeFunctionData({
            abi: ROUTER_ABI, functionName: "multicall",
            args: [[
                encodeFunctionData({ abi: ROUTER_ABI, functionName: "exactInputSingle", args: [{ tokenIn: USDC, tokenOut: WETH, fee: 500, recipient: ADDRESS_THIS, amountIn: usdcIn, amountOutMinimum: min, sqrtPriceLimitX96: 0n }] }),
                encodeFunctionData({ abi: ROUTER_ABI, functionName: "unwrapWETH9", args: [min, executor.executor] }),
            ]],
        });
        const adapter = new EvmSwapChainAdapter({ rpcInteractor: undefined as never });
        const data = adapter.encodeSwapThenCall({
            swapTarget: ROUTER, swapApprovalAddress: ROUTER, swapCallData,
            inputToken: USDC, inputAmount: usdcIn, outputToken: NATIVE_ASSET_ADDRESS,
            callTarget: SINK, callData: encodeFunctionData({ abi: SINK_ABI, functionName: "takeNative", args: [deposit] }),
            callValue: deposit, receiver: ACCOUNT.address,
        });

        const approve = await client.writeContract({ address: USDC, abi: erc20Abi, functionName: "approve", args: [executor.erc20Proxy, usdcIn], chain: null });
        await client.waitForTransactionReceipt({ hash: approve });
        const before = { me: await bal(NATIVE_ASSET_ADDRESS, ACCOUNT.address), exec: await bal(NATIVE_ASSET_ADDRESS, executor.executor), sink: await bal(NATIVE_ASSET_ADDRESS, SINK), execWeth: await bal(WETH, executor.executor), meWeth: await bal(WETH, ACCOUNT.address), meUsdc: await bal(USDC, ACCOUNT.address) };
        const hash = await client.sendTransaction({ to: executor.executor, data, chain: null, gas: 3_000_000n });
        const r = await client.waitForTransactionReceipt({ hash });
        const gasCost = r.gasUsed * r.effectiveGasPrice;
        const after = { me: await bal(NATIVE_ASSET_ADDRESS, ACCOUNT.address), exec: await bal(NATIVE_ASSET_ADDRESS, executor.executor), sink: await bal(NATIVE_ASSET_ADDRESS, SINK), execWeth: await bal(WETH, executor.executor), meWeth: await bal(WETH, ACCOUNT.address), meUsdc: await bal(USDC, ACCOUNT.address) };
        console.log(JSON.stringify({
            status: r.status, usdcIn: usdcIn.toString(), expectedEth: expected.toString(), min: min.toString(), deposit: deposit.toString(),
            sinkGot: (after.sink - before.sink).toString(),
            receiverEthBack: (after.me - before.me + gasCost).toString(),
            executorEthDelta: (after.exec - before.exec).toString(),
            executorWethDelta: (after.execWeth - before.execWeth).toString(),
            receiverWethDelta: (after.meWeth - before.meWeth).toString(),
            receiverUsdcBack: (after.meUsdc - before.meUsdc).toString(),
            gasCost: gasCost.toString(),
        }, null, 1));
        if (process.env.TRACE) console.log(execSync(`cast run ${hash} --rpc-url ${url} 2>&1 | tail -80`).toString());
    } finally {
        proc.kill("SIGKILL");
    }
}
void main();
