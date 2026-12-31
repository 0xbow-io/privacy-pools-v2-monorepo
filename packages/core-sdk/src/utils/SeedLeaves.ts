import type { Hash } from "../internal.js";
import { BN254_SCALAR_MODULUS, bigintToHex, HexSchema, InvalidLeaves } from "../internal.js";

/**
 * Rewrites caller-supplied seed leaves to the 0x-prefixed, lowercase, 32-byte form the chain
 * adapters produce, so text comparisons against them match. `0xa` and `0x00…0a` are one leaf.
 * @param leaves - The leaves of a `LeafCacheSeed`.
 * @returns A new array of canonical leaves, in the same order.
 * @throws {InvalidLeaves} If a leaf is not a 0x-prefixed hex string, or is not a BN254 field element.
 */
export function normalizeSeedLeaves(leaves: Hash[]): Hash[] {
    return leaves.map((leaf, index) => {
        const parsed = HexSchema.safeParse(leaf);
        if (!parsed.success) {
            throw new InvalidLeaves(`Seed leaf ${index}: ${parsed.error.issues[0].message}`);
        }
        const value = BigInt(parsed.data);
        if (value >= BN254_SCALAR_MODULUS) {
            throw new InvalidLeaves(`Seed leaf ${index}: not a BN254 field element`);
        }
        return bigintToHex(value);
    });
}
