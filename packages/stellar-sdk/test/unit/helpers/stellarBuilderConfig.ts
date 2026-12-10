import { bytesToHex, hexToBytes, randomBytes } from "@noble/ciphers/utils.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { Keypair, StrKey } from "@stellar/stellar-sdk";

import type { Hex, ProtocolKeys, PublicKey, Secret } from "../../../src/internal.js";

/** Shared minimal `StellarPoolSessionBuilder.create` config for the builder wiring tests. */

export const POOL_CONTRACT_ID = StrKey.encodeContract(Buffer.alloc(32, 1));
export const KEYSTORE_CONTRACT_ID = StrKey.encodeContract(Buffer.alloc(32, 2));
export const ASP_REGISTRY_CONTRACT_ID = StrKey.encodeContract(Buffer.alloc(32, 3));

export function randomSecret(): Secret {
    return ("0x" + bytesToHex(randomBytes(32))) as Secret;
}

// Stellar's viewing key is X25519 (same curve as EVM). See StellarPublicKeySchema's doc
// comment for why the earlier secp256k1 choice was reverted.
export function derivePublicKey(privateKey: Secret): PublicKey {
    const bytes = hexToBytes(privateKey.slice(2));
    const pubBytes = x25519.getPublicKey(bytes);
    return ("0x" + bytesToHex(pubBytes)) as PublicKey;
}

export function validKeys(): ProtocolKeys {
    const viewingPrivateKey = randomSecret();
    return {
        privateNullifyingKey: randomSecret(),
        privateRevocableKey: randomSecret(),
        viewingPrivateKey,
        viewingPublicKey: derivePublicKey(viewingPrivateKey),
        revocableKeyIndex: "0x0" as Hex,
    };
}

export function minimalBuilderConfig(ownerAddress: string = Keypair.random().publicKey()) {
    return {
        chainId: 1,
        ownerAddress,
        rpcUrl: "https://soroban-testnet.example.com",
        networkPassphrase: "Test SDF Network ; September 2015",
        poolContractId: POOL_CONTRACT_ID,
        keystoreContractId: KEYSTORE_CONTRACT_ID,
        aspRegistryContractId: ASP_REGISTRY_CONTRACT_ID,
        protocolKeys: validKeys(),
        ipfsGatewayUrl: "https://ipfs.example.com",
        circuitArtifactsDir: "/tmp/circuits",
    };
}
