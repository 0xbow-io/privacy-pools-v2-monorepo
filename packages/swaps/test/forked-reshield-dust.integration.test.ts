/**
 * Forked-mainnet reshield dust check (2026-11-18/19, fat/cheaper-swaps: seed-buffer change and the
 * unpadded executor swap quote).
 *
 * STATUS: does not complete reliably yet. Note discovery rescans the pool from the V2 deploy block
 * through the fork's public upstream RPC (20+ min, sometimes stalls), so by the time the relay runs
 * the fork's DEX state is stale against LiFi's live quotes. The swap-leg assumption the change rests
 * on (an exact-out LiFi quote delivers >= the requested amount) was verified separately on a fresh
 * fork, 2026-11-19.
 *
 * The same-chain reshield estimate used to size the redeposit from 99% of the plain quote's
 * `toAmountMin`; on executor chains that 1% was swept to the relayer as dust on every reshield
 * (mainnet scan: ~1.5% total dust on stable<->stable). The estimate now seeds from the full
 * `toAmountMin` and lets `fitDepositToExecutorRoute` size the deposit. This suite replays the
 * prod flows on a mainnet fork with REAL LiFi quotes and the PROD RelaySwaps (0xd0395c08,
 * permissionless `execute`, LiFi periphery and zaps already approved) and measures the dust:
 *
 *   1. ppUSDT note -> RelaySwaps unwrap -> USDT -> LiFi -> USDC -> ppUSDC note (the reported flow)
 *   2. ETH note -> LiFi -> USDC -> ppUSDC note
 *
 * Dust goes to a dedicated recipient (anvil #4), so its balance deltas are exactly the sweep.
 *
 * Requires: anvil on PATH, relayer built (`pnpm build` in packages/relayer/relayer), evm-sdk built,
 * circuits at ../../circuits/build, RESHIELD_FORKED_CONFIRM=yes (hits the real LiFi API).
 * Optional env: RESHIELD_FORK_UPSTREAM, RESHIELD_FORK_BLOCK, RESHIELD_FORK_PORT (8547),
 * RESHIELD_RELAYER_PORT (3057), LIFI_API_KEY, RESHIELD_FORK_VERBOSE, RESHIELD_KEEP_FORK,
 * USDT_DEPOSIT (default 1000), ETH_DEPOSIT (default 0.3).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  createPublicClient,
  createWalletClient,
  encodeAbiParameters,
  formatUnits,
  http,
  keccak256,
  parseUnits,
  stringToHex,
  toHex,
  type Hash,
  type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { mainnet } from "viem/chains";
import { resolve } from "path";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "fs";
import { execFileSync, spawn, type ChildProcess } from "child_process";
import {
  APP_IDENTIFIER,
  PoolSessionBuilder,
  CryptoService,
  KeystoreManager,
  LiFiSwapQuoteProvider,
  prepareYieldSwapDeposit,
} from "@privacy-pools-v2/evm-sdk";
import type {
  Address,
  ILogger,
  EvmPoolSession,
  RelayerInfo,
} from "@privacy-pools-v2/evm-sdk";
import { LocalASPTreeService } from "./helpers/local-asp-tree.js";
import {
  startAnvilFork,
  anvilSetBalance,
  ANVIL_ACCOUNT_0,
  type AnvilFork,
} from "./helpers/anvil-fork.js";

const CHAIN_ID = 1;
const CONFIRM = process.env.RESHIELD_FORKED_CONFIRM === "yes";
const UPSTREAM_RPC =
  process.env.RESHIELD_FORK_UPSTREAM ??
  // Serves historical eth_getLogs (note discovery from the V2 deploy block); publicnode
  // now refuses those without a token.
  "https://mainnet.gateway.tenderly.co";
const FORK_PORT = Number(process.env.RESHIELD_FORK_PORT ?? "8547");
const FORK_BLOCK = process.env.RESHIELD_FORK_BLOCK
  ? Number(process.env.RESHIELD_FORK_BLOCK)
  : undefined;
const RELAYER_PORT = Number(process.env.RESHIELD_RELAYER_PORT ?? "3057");
const USDT_DEPOSIT = parseUnits(process.env.USDT_DEPOSIT ?? "1000", 6);
const ETH_DEPOSIT = parseUnits(process.env.ETH_DEPOSIT ?? "0.3", 18);

// V2 PROD mainnet stack (packages/swaps/contracts/deployments-prod.json).
const POOL_VAULT = "0x0Eb42804BF897662aF851370eaeAdcDBEC1b97ed" as Address;
const ENTRYPOINT = "0xca1e072236D231130059eeA6Bfceb7F4e9a1F0C3" as Address;
const KEYSTORE = "0x6E463391c79b7e1A88eF26E0B023f9A6C9938a71" as Address;
const ASP_REGISTRY = "0x259C0BEa1d783c202509BD3b2688d23b8AEf58B0" as Address;
const ACCESS_ROUTER = "0x40a6bC296D87f71Ab31Ca3Bfb50513441fBD5160" as Address;
const RELAY_SWAPS = "0xd0395c08DD8eA7671a7A65bDca8E473e8E8260a8" as Address;
const V2_PROD_DEPLOY_BLOCK = 25_884_330;
const NATIVE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE" as Address;
const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" as Address;
const USDT = "0xdAC17F958D2ee523a2206206994597C13D831ec7" as Address;
const PP_USDC_DEPLOYMENT = {
  ppRouter: "0xe76E793d776c1e207aD7a7fa7C57d27420d85110" as Address,
  zap: "0x9Ea986BcDF6784D85B518b15bEEE1E65b585817B" as Address,
  ppUSDC: "0xC246aFb23482fF9596E9cee5f1f678eFe0EB1ad6" as Address,
  ppUSDCDecimals: 18,
  underlying: USDC,
  underlyingDecimals: 6,
  underlyingSymbol: "USDC",
};
const PP_USDT_DEPLOYMENT = {
  ppRouter: "0x13a0b86bac3e0C29bd64fED7BCD2EE84f371f41C" as Address,
  zap: "0xDC3D922df81FC7B7f58229431ED91acB0482f3A5" as Address,
  ppUSDC: "0xA4cF419558Ef36CC6FfB666195684dC963910426" as Address, // ppUSDT
  ppUSDCDecimals: 18,
  underlying: USDT,
  underlyingDecimals: 6,
  underlyingSymbol: "USDT",
};
const PP_USDC = PP_USDC_DEPLOYMENT.ppUSDC;
const PP_USDT = PP_USDT_DEPLOYMENT.ppUSDC;

// Well-known anvil keys: #0 POSTMAN, #1 relayer signer, #3 fee receiver, #4 dust recipient.
const RELAYER_SIGNER = {
  address: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as Address,
  privateKey:
    "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as Hex,
};
const FEE_RECEIVER = "0x90F79bf6EB2c4f870365E785982E1f101E93b906" as Address;
const DUST_RECIPIENT = "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65" as Address;
const USER_KEY = generatePrivateKey();

const TRANSFER_TOPIC =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f179c63c1fc4241e728f6c8f3b";
const T0 = Date.now();
const stamp = () => `+${((Date.now() - T0) / 1000).toFixed(0)}s`;

const CIRCUIT_ARTIFACTS_DIR = resolve(__dirname, "../../circuits/build");
const NOTE_STORAGE_ROOT = resolve(__dirname, "../.reshield-forked-notes");
const RELAYER_DIST = resolve(__dirname, "../../relayer/relayer/dist/main.js");
const RELAYER_CONFIG_FILE = resolve(
  __dirname,
  "../.relayer-reshield-fork-config.json",
);

const consoleLogger: ILogger = {
  level: "info",
  child(service: string): ILogger {
    return {
      ...consoleLogger,
      debug: (m, o) => console.log(`[${service}]`, m, o ?? ""),
    };
  },
  debug: () => {},
  info: (m, o) => console.log("[sdk]", m, o ?? ""),
  warn: (m, o) => console.warn("[sdk]", m, o ?? ""),
  error: (m, o) => console.error("[sdk]", m, o ?? ""),
  fatal: (m, o) => console.error("[sdk:fatal]", m, o ?? ""),
};

const ERC20_ABI = [
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ type: "address" }],
    outputs: [{ type: "uint256" }],
  },
] as const;

function roleSlot(role: Hex, account: Address): Hex {
  const inner = keccak256(
    encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [role, 0n]),
  );
  return keccak256(
    encodeAbiParameters(
      [{ type: "address" }, { type: "bytes32" }],
      [account, inner],
    ),
  );
}

async function rpc(
  url: string,
  method: string,
  params: unknown[],
): Promise<unknown> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = (await res.json()) as {
    result?: unknown;
    error?: { message: string };
  };
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result;
}

function relayerConfig(forkRpc: string): unknown {
  return {
    chains: {
      evm: [
        {
          id: CHAIN_ID,
          name: "mainnet-fork",
          rpc_url: forkRpc,
          entrypoint_contract: ENTRYPOINT,
          relay_contract: "0x01a8Fa4dbb60187aD8d3c3d08E7Fb8C14198A461",
          pool_vault_contract: POOL_VAULT,
          relay_swaps_contract: RELAY_SWAPS,
          allowed_processors: [
            PP_USDC_DEPLOYMENT.ppRouter,
            PP_USDT_DEPLOYMENT.ppRouter,
          ],
          fee_receiver_address: FEE_RECEIVER,
          signer_private_key: RELAYER_SIGNER.privateKey,
          flat_fee_amount: "21000",
          native_currency: { name: "Ether", symbol: "ETH", decimals: 18 },
          supported_assets: [
            {
              address: NATIVE,
              ticker: "ETH",
              quoter: "Native",
              fee_bps: "10",
              decimals: 18,
            },
            { address: USDC, ticker: "USDC", quoter: "Uniswap", decimals: 6 },
            { address: USDT, ticker: "USDT", quoter: "Uniswap", decimals: 6 },
            {
              address: PP_USDC,
              ticker: "ppUSDC",
              quoter: "Underlying",
              underlying: USDC,
              zap: PP_USDC_DEPLOYMENT.zap,
              decimals: 18,
            },
            {
              address: PP_USDT,
              ticker: "ppUSDT",
              quoter: "Underlying",
              underlying: USDT,
              zap: PP_USDT_DEPLOYMENT.zap,
              decimals: 18,
            },
          ],
        },
      ],
    },
  };
}

async function waitForRelayer(url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/v1/details/evm/${CHAIN_ID}`);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`relayer at ${url} did not come up within ${timeoutMs}ms`);
}

const hasCircuits = existsSync(resolve(CIRCUIT_ARTIFACTS_DIR, "deposit"));

describe.skipIf(!hasCircuits || !CONFIRM)(
  "Forked mainnet reshield: dust after the seed-buffer change",
  () => {
    let fork: AnvilFork;
    let relayerProc: ChildProcess | undefined;
    let account: ReturnType<typeof privateKeyToAccount>;
    let session: EvmPoolSession;
    let relayerInfo: RelayerInfo;
    let publicClient: ReturnType<typeof createPublicClient>;
    let walletClient: ReturnType<typeof createWalletClient>;
    let localAsp: LocalASPTreeService;
    const results: string[] = [];

    const erc20Balance = (token: Address, who: Address) =>
      publicClient.readContract({
        address: token,
        abi: ERC20_ABI,
        functionName: "balanceOf",
        args: [who],
      }) as Promise<bigint>;
    const tokenBalance = (token: Address, who: Address) =>
      token === NATIVE
        ? publicClient.getBalance({ address: who })
        : erc20Balance(token, who);

    async function sendAll(
      txs: Array<{ to: Address; data: Hex; value: Hex | string } | undefined>,
    ) {
      for (const tx of txs) {
        if (!tx) continue;
        const hash = await walletClient.sendTransaction({
          to: tx.to,
          data: tx.data,
          value: BigInt(tx.value),
          // The router's pool insert is under-estimated now and then (OutOfGas inside the
          // Merkle insert, the known intermittent pp* deposit issue); a fixed limit avoids it.
          gas: 3_000_000n,
          account,
          chain: walletClient.chain,
        });
        const receipt = await publicClient.waitForTransactionReceipt({ hash });
        if (receipt.status !== "success") {
          const reason = await publicClient
            .call({
              account,
              to: tx.to,
              data: tx.data,
              value: BigInt(tx.value),
              blockNumber: receipt.blockNumber - 1n,
            })
            .then(() => "replay succeeded one block earlier")
            .catch((e: Error) => e.message.slice(0, 600));
          throw new Error(`deposit tx ${hash} to ${tx.to} reverted: ${reason}`);
        }
      }
    }

    async function activate(label: Hex) {
      await localAsp.registerLabel(label);
      const block = await publicClient.getBlockNumber();
      await session.discoverNotes({
        fromBlock: `0x${(block - 3n).toString(16)}` as Hex,
      });
    }

    /**
     * Estimate -> size the ppUSDC redeposit -> prepare -> relay, then measure what the dust
     * recipient received in the swap input token and in USDC (the swap output).
     */
    async function reshieldToPpUsdc(opts: {
      label: string;
      commitment: Hash;
      amount: bigint;
      tokenId: Address;
      inputUnderlying: Address;
      inputDecimals: number;
      /** Caller slippage (0-1) passed to estimate and prepare, as the frontend does. */
      slippage?: number;
    }) {
      const slippageArg =
        opts.slippage !== undefined ? { slippage: opts.slippage } : {};
      const estimate = await session.estimateReshieldAmount({
        relayerInfo,
        amount: `0x${opts.amount.toString(16)}` as Hex,
        tokenId: opts.tokenId,
        outputToken: PP_USDC,
        ...slippageArg,
      });
      const minOut = BigInt(estimate.estimatedMinOutput);
      const newCost = BigInt(estimate.totalDepositCost);
      const legacyCost = (minOut * 99n) / 100n;
      console.log(
        stamp(),
        `[${opts.label}] estimate: net ${estimate.netSwapAmount}, est out ${formatUnits(BigInt(estimate.estimatedOutput), 6)} USDC, ` +
          `min ${formatUnits(minOut, 6)}, deposit cost ${formatUnits(newCost, 6)} (old 99% seed ${formatUnits(legacyCost, 6)}), ` +
          `note ${formatUnits(BigInt(estimate.noteValue), 18)} ppUSDC`,
      );

      const depositResult = await prepareYieldSwapDeposit(
        session.yieldFor(PP_USDC)!,
        newCost,
      );
      const prepared = await session.prepareReshieldQuote({
        relayerInfo,
        amount: `0x${opts.amount.toString(16)}` as Hex,
        tokenId: opts.tokenId,
        outputToken: PP_USDC,
        depositResult,
        totalDepositCost: estimate.totalDepositCost,
        dustRecipient: DUST_RECIPIENT,
        ...slippageArg,
      });
      console.log(
        stamp(),
        `[${opts.label}] prepared: route ${prepared.executorCall ? "executor (composed)" : "LiFi contract-calls"}, ` +
          `swapTarget ${prepared.swapTarget}, predicted input dust ${prepared.dustAmount}`,
      );

      const dustInBefore = await tokenBalance(
        opts.inputUnderlying,
        DUST_RECIPIENT,
      );
      const dustOutBefore = await erc20Balance(USDC, DUST_RECIPIENT);
      const receipt = await session.relayReshield({
        inputCommitments: [opts.commitment],
        amount: prepared.netAmount,
        tokenId: opts.tokenId,
        outputToken: PP_USDC,
        swapCalldata: prepared.swapCalldata,
        selectedQuote: prepared.selectedQuote,
        dustRecipient: prepared.dustRecipient,
        swapTarget: prepared.swapTarget,
        approvalAddress: prepared.approvalAddress,
        depositNote: prepared.depositNote,
        executorCall: prepared.executorCall,
      });
      expect(receipt.status).toBe(true);

      // Measure from THIS tx's Transfer logs, so nothing else on the fork can leak in.
      const txReceipt = await publicClient.getTransactionReceipt({
        hash: receipt.txHash as Hash,
      });
      const transfers = txReceipt.logs
        .filter((l) => l.topics[0] === TRANSFER_TOPIC && l.topics.length === 3)
        .map((l) => ({
          token: l.address.toLowerCase(),
          from: `0x${l.topics[1]!.slice(26)}`.toLowerCase(),
          to: `0x${l.topics[2]!.slice(26)}`.toLowerCase(),
          value: BigInt(l.data),
        }));
      const sum = (pred: (t: (typeof transfers)[number]) => boolean) =>
        transfers.filter(pred).reduce((a, t) => a + t.value, 0n);
      const rs = RELAY_SWAPS.toLowerCase();
      const dust = DUST_RECIPIENT.toLowerCase();
      const usdc = USDC.toLowerCase();
      const dustOut = sum(
        (t) => t.token === usdc && t.from === rs && t.to === dust,
      );
      // Native input dust leaves as an internal transfer (no log): the balance delta is safe
      // here because only this tx can pay the dedicated recipient between the two reads.
      const dustIn =
        opts.inputUnderlying === NATIVE
          ? (await tokenBalance(NATIVE, DUST_RECIPIENT)) - dustInBefore
          : sum(
              (t) =>
                t.token === opts.inputUnderlying.toLowerCase() &&
                t.from === rs &&
                t.to === dust,
            );
      void dustOutBefore;
      const net = BigInt(estimate.netSwapAmount);
      // Swap output = USDC the DEX legs delivered to the executor (everything into it except
      // RelaySwaps' own top-ups, which a USDC-output reshield never makes).
      const executor = prepared.swapTarget.toLowerCase();
      const outputTotal = sum(
        (t) => t.token === usdc && t.to === executor && t.from !== rs,
      );
      console.log(
        `[${opts.label}] swap delivered ${formatUnits(outputTotal, 6)} USDC to the executor; deposit cost ${formatUnits(newCost, 6)}; ` +
          `est out ${formatUnits(BigInt(estimate.estimatedOutput), 6)}`,
      );
      const inPct = Number((dustIn * 1_000_000n) / net) / 10_000;
      const outPct = Number((dustOut * 1_000_000n) / outputTotal) / 10_000;
      const line =
        `[${opts.label}] tx ${receipt.txHash}: dust ${formatUnits(dustIn, opts.inputDecimals)} input (${inPct}%) + ` +
        `${formatUnits(dustOut, 6)} USDC (${outPct}%) = ~${(inPct + outPct).toFixed(2)}% ` +
        `| old seed would have deposited ${formatUnits(newCost - legacyCost, 6)} USDC less`;
      console.log(line);
      results.push(line);

      // RelaySwaps keeps nothing across the call.
      expect(await erc20Balance(USDC, RELAY_SWAPS)).toBe(0n);
      expect(await erc20Balance(USDT, RELAY_SWAPS)).toBe(0n);
      // Measurement first: prod (old sizing) swept ~1.5% on these pairs.
      expect(outputTotal).toBeGreaterThan(0n);
    }

    beforeAll(async () => {
      account = privateKeyToAccount(USER_KEY);
      const upstream = createPublicClient({
        chain: mainnet,
        transport: http(UPSTREAM_RPC),
      });
      const pinBlock =
        FORK_BLOCK ?? Number((await upstream.getBlockNumber()) - 8n);
      console.log(
        `Forking mainnet at ${pinBlock} on :${FORK_PORT}; user ${account.address}`,
      );
      fork = await startAnvilFork({
        forkUrl: UPSTREAM_RPC,
        forkBlockNumber: pinBlock,
        port: FORK_PORT,
        chainId: CHAIN_ID,
        verbose: !!process.env.RESHIELD_FORK_VERBOSE,
      });
      const chain = {
        ...mainnet,
        rpcUrls: { default: { http: [fork.rpcUrl] } },
      };
      publicClient = createPublicClient({
        chain,
        transport: http(fork.rpcUrl),
      }) as never;
      walletClient = createWalletClient({
        account,
        chain,
        transport: http(fork.rpcUrl),
      });

      const postmanRole = keccak256(stringToHex("POSTMAN_ROLE"));
      await rpc(fork.rpcUrl, "anvil_setStorageAt", [
        ACCESS_ROUTER,
        roleSlot(postmanRole, ANVIL_ACCOUNT_0.address),
        `0x${"0".repeat(63)}1`,
      ]);
      for (const who of [
        account.address as Address,
        RELAYER_SIGNER.address,
        ANVIL_ACCOUNT_0.address,
      ]) {
        await anvilSetBalance(fork.rpcUrl, who, parseUnits("10", 18));
      }
      // USDT `balances` mapping lives at slot 2; writing it directly avoids depending on a
      // whale whose impersonated transfer may revert (delegated code, frozen, drained).
      await rpc(fork.rpcUrl, "anvil_setStorageAt", [
        USDT,
        keccak256(
          encodeAbiParameters(
            [{ type: "address" }, { type: "uint256" }],
            [account.address as Address, 2n],
          ),
        ),
        `0x${(USDT_DEPOSIT * 2n).toString(16).padStart(64, "0")}`,
      ]);
      expect(await erc20Balance(USDT, account.address as Address)).toBe(
        USDT_DEPOSIT * 2n,
      );

      execFileSync("bash", [
        "-c",
        `fuser -k ${RELAYER_PORT}/tcp >/dev/null 2>&1 || true`,
      ]);
      writeFileSync(
        RELAYER_CONFIG_FILE,
        JSON.stringify(relayerConfig(fork.rpcUrl), null, 2),
      );
      const relayerUrl = `http://127.0.0.1:${RELAYER_PORT}`;
      const childEnv = Object.fromEntries(
        Object.entries(process.env).filter(
          ([k]) =>
            !/^(RPC_URL_|RPC_URL_EVM_|SIGNER_PRIVATE_KEY_|FEE_RECEIVER_ADDRESS_|ASP_POSTMAN_PRIVATE_KEY$)/.test(
              k,
            ),
        ),
      );
      relayerProc = spawn("node", [RELAYER_DIST], {
        cwd: resolve(RELAYER_DIST, "../.."),
        env: {
          ...childEnv,
          CONFIG_PATH: RELAYER_CONFIG_FILE,
          PORT: String(RELAYER_PORT),
          RPC_TIMEOUT_MS: "20000",
          RPC_WRITE_TIMEOUT_MS: "60000",
          QUOTE_DEADLINE_MS: "60000",
        },
        stdio: process.env.RESHIELD_FORK_VERBOSE ? "inherit" : "pipe",
      });
      relayerProc.stderr?.on("data", (d) =>
        console.error("[relayer:err]", String(d).trimEnd()),
      );
      // Keep the relayer's own log (its simulate errors carry the revert data the HTTP 400 drops).
      const relayerLog =
        process.env.RESHIELD_RELAYER_LOG ??
        resolve(__dirname, "../.reshield-fork-relayer.log");
      writeFileSync(relayerLog, "");
      relayerProc.stdout?.on("data", (d) =>
        appendFileSync(relayerLog, String(d)),
      );
      relayerProc.stderr?.on("data", (d) =>
        appendFileSync(relayerLog, String(d)),
      );
      relayerProc.on("exit", (code, signal) =>
        console.error(`[relayer] exited code=${code} signal=${signal}`),
      );
      await waitForRelayer(relayerUrl, 120_000);
      const details = (await (
        await fetch(`${relayerUrl}/v1/details/evm/${CHAIN_ID}`)
      ).json()) as {
        address?: string;
        relayerAddress?: string;
      };
      const relayerSigner =
        ((details.address ?? details.relayerAddress) as Address | undefined) ??
        RELAYER_SIGNER.address;
      await anvilSetBalance(fork.rpcUrl, relayerSigner, parseUnits("10", 18));
      relayerInfo = {
        url: relayerUrl,
        name: "local-reshield-fork",
        chainId: CHAIN_ID,
        chainType: "evm",
        status: "active",
        address: relayerSigner,
        processorAddress: RELAY_SWAPS,
      };

      localAsp = await LocalASPTreeService.create({
        aspRegistryAddress: ASP_REGISTRY,
        walletClient: createWalletClient({
          account: privateKeyToAccount(ANVIL_ACCOUNT_0.privateKey),
          chain,
          transport: http(fork.rpcUrl),
        }) as never,
        publicClient: publicClient as never,
      });
      const noteStorageDir = resolve(
        NOTE_STORAGE_ROOT,
        account.address.toLowerCase(),
      );
      mkdirSync(noteStorageDir, { recursive: true });
      const lifi = new LiFiSwapQuoteProvider(
        process.env.LIFI_API_KEY ? { apiKey: process.env.LIFI_API_KEY } : {},
      );
      session = (await PoolSessionBuilder.fromConfig({
        chainId: CHAIN_ID,
        rpcUrl: fork.rpcUrl,
        httpClientConfig: { timeout: 300_000, retryAttempts: 0 },
        ownerAddress: account.address as Address,
        deployment: {
          poolAddress: POOL_VAULT,
          entrypointAddress: ENTRYPOINT,
          keystoreAddress: KEYSTORE,
          aspRegistryAddress: ASP_REGISTRY,
          relaySwapsAddress: RELAY_SWAPS,
        },
        protocolKeys: await deriveProtocolKeys(account, walletClient),
        circuitArtifactsDir: CIRCUIT_ARTIFACTS_DIR,
        relayers: [relayerInfo],
        persistentStorage: { type: "file", dirPath: noteStorageDir },
        walletInteractor: { type: "viem", walletClient: walletClient as never },
        logger: consoleLogger,
        deploymentBlock: `0x${V2_PROD_DEPLOY_BLOCK.toString(16)}`,
      } as any)
        .withAspDataProvider(localAsp)
        .withSwapQuoteProvider(lifi)
        .withSwapAndDepositQuoteProvider(lifi)
        .withYieldDeployments([PP_USDC_DEPLOYMENT, PP_USDT_DEPLOYMENT])
        .create()) as EvmPoolSession;

      if (!(await session.isKeystoreRegistered())) {
        const receipts = await session.registerKeystore();
        expect(receipts.every((r) => r.status)).toBe(true);
      }
    }, 600_000);

    afterAll(() => {
      console.log(`\n==== Reshield dust summary ====\n${results.join("\n")}\n`);
      if (process.env.RESHIELD_KEEP_FORK) return;
      relayerProc?.kill("SIGKILL");
      fork?.stop();
    });

    it("reshields a ppUSDT note into ppUSDC (the reported flow) and measures the dust", async () => {
      const ppUsdt = session.yieldFor(PP_USDT)!;
      const shares = await ppUsdt.deposit.sharesForUnderlying(USDT_DEPOSIT);
      const prepared = await ppUsdt.deposit.prepareYieldDeposit({
        value: shares,
      });
      await sendAll([prepared.approvalTx, prepared.depositTx] as never);
      await activate(prepared.pendingNote.label as Hex);
      console.log(
        `ppUSDT note: ${formatUnits(shares, 18)} shares for ${formatUnits(USDT_DEPOSIT, 6)} USDT`,
      );

      await reshieldToPpUsdc({
        label: "ppUSDT->ppUSDC",
        commitment: prepared.pendingNote.commitment as Hash,
        amount: shares,
        tokenId: PP_USDT,
        inputUnderlying: USDT,
        inputDecimals: 6,
        slippage: Number(process.env.RESHIELD_STABLE_SLIPPAGE ?? "0.001"),
      });
    }, 2_400_000);

    it("reshields an ETH note into ppUSDC and measures the dust", async () => {
      const deposit = await session.prepareDeposit({
        tokenId: NATIVE,
        value: `0x${ETH_DEPOSIT.toString(16)}` as Hex,
      });
      await session.executeDeposit(deposit);
      await activate(deposit.pendingNote.label as Hex);

      await reshieldToPpUsdc({
        label: "ETH->ppUSDC",
        commitment: deposit.pendingNote.commitment as Hash,
        amount: ETH_DEPOSIT,
        tokenId: NATIVE,
        inputUnderlying: NATIVE,
        inputDecimals: 18,
      });
    }, 2_400_000);
  },
);

async function deriveProtocolKeys(
  account: ReturnType<typeof privateKeyToAccount>,
  walletClient: ReturnType<typeof createWalletClient>,
) {
  const addressHash = keccak256(account.address as `0x${string}`);
  const signature = await walletClient.signTypedData({
    domain: {
      name: "Standardized Secret Derivation",
      version: "1",
      verifyingContract: "0x0000000000000000000000000000000000000000",
      salt: keccak256(toHex(APP_IDENTIFIER)),
    },
    types: {
      SecretDerivation: [
        { name: "purpose", type: "string" },
        { name: "addressHash", type: "bytes32" },
      ],
    },
    primaryType: "SecretDerivation",
    message: {
      purpose:
        "This signature is used to deterministically derive application-specific secrets from your master seed. It is not a transaction and will not cost any gas.",
      addressHash,
    },
    account,
  } as any);
  const km = KeystoreManager.fromSignature(
    {
      signature: signature as Hex,
      signerAddress: account.address as Address,
      revocableKeyIndex: "0x0" as Hex,
      addressHash: addressHash as Hex,
    },
    { cryptoService: new CryptoService() },
  );
  const viewingKeyPair = km.getViewingKeyPair();
  return {
    privateNullifyingKey: km.getPrivateNullifyingKey(),
    privateRevocableKey: km.getPrivateRevocableKey(),
    revocableKeyIndex: km.getRevocableKeyIndex(),
    viewingPrivateKey: viewingKeyPair.privateKey,
    viewingPublicKey: viewingKeyPair.publicKey,
  };
}
