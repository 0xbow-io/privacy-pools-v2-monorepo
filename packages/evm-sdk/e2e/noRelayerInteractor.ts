import type { Address, IRelayerInteractor, RelayerInfo } from "../src/internal.js";
import { InvalidBuilderConfig } from "../src/internal.js";

/**
 * A relayer interactor whose `getRelayers()` resolves an empty list and every other method
 * throws — what a self-submit session is built with. `PoolSessionBuilder` refuses a config with no
 * `relayers` unless a `RelayerInteractor` override is supplied, and
 * `PoolSessionWithdraw.prepareWithdraw` calls `relayerInteractor.getRelayers()` unconditionally
 * before witness building, so the override must answer that one call. (Stellar's builder installs
 * an equivalent default itself, so its e2e needs no such stub.)
 */
// Deliberately implements only `getRelayers` — the other ~11 IRelayerInteractor methods are
// supplied by the Proxy in createNoRelayerInteractor below, not by this class, so it does not
// (and must not) declare `implements IRelayerInteractor<Address>` itself.
class NoRelayerInteractorBase {
    async getRelayers(): Promise<RelayerInfo<Address>[]> {
        return [];
    }
}

// Every other IRelayerInteractor method throws via this Proxy trap — cheaper than hand-writing
// ~11 near-identical rejected-promise methods for paths this test never exercises through this
// stub (only getRelayers() is ever actually called on a self-submit session).
export function createNoRelayerInteractor(): IRelayerInteractor<Address> {
    const base = new NoRelayerInteractorBase();
    return new Proxy(base as unknown as IRelayerInteractor<Address>, {
        get(target, prop, receiver) {
            if (prop === "getRelayers") {
                return Reflect.get(target, prop, receiver);
            }
            return (): never => {
                throw new InvalidBuilderConfig(
                    `Relaying is not configured in this e2e run — supply a real relayer to use ${String(prop)}()`,
                );
            };
        },
    });
}
