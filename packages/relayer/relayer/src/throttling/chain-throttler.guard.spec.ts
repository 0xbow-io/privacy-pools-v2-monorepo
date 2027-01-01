import { Controller, HttpCode, HttpStatus, Post, VersioningType } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import { SkipThrottle, Throttle, ThrottlerModule } from "@nestjs/throttler";
import request from "supertest";
import { AppController } from "../app.controller";
import { DetailsController } from "../details/details.controller";
import { DETAILS_SERVICE, type IDetailsService } from "../details/details.interface";
import { FATLoggerService } from "../logger/fat.logger.provider";
import { ChainScopedThrottlerGuard, resolveTrustProxy } from "./chain-throttler.guard";

@Controller("relay/:chainType/:chainId")
@SkipThrottle({ quote: true, details: true })
class StubRelayController {
    @Post("withdrawal")
    @HttpCode(HttpStatus.ACCEPTED)
    @Throttle({ relay: {} })
    withdrawal() {
        return { accepted: true };
    }
}

@Controller("quote/:chainType/:chainId")
@SkipThrottle({ relay: true, details: true })
class StubQuoteController {
    @Post("send")
    @Throttle({ quote: {} })
    send() {
        return { feeAmount: "100" };
    }
}

describe("resolveTrustProxy (Audit #011)", () => {
    it("returns false when unset, empty, 0, or false", () => {
        expect(resolveTrustProxy(undefined)).toBe(false);
        expect(resolveTrustProxy("")).toBe(false);
        expect(resolveTrustProxy("0")).toBe(false);
        expect(resolveTrustProxy("false")).toBe(false);
        expect(resolveTrustProxy(" FALSE ")).toBe(false);
    });

    it("parses positive integer proxy hop counts", () => {
        expect(resolveTrustProxy("1")).toBe(1);
        expect(resolveTrustProxy("2")).toBe(2);
        expect(resolveTrustProxy(" 3 ")).toBe(3);
    });

    it('rejects boolean "true" and invalid strings to prevent X-Forwarded-For spoofing', () => {
        expect(() => resolveTrustProxy("true")).toThrow(/X-Forwarded-For spoofing/i);
        expect(() => resolveTrustProxy("-1")).toThrow(/Invalid TRUST_PROXY/);
        expect(() => resolveTrustProxy("1.5")).toThrow(/Invalid TRUST_PROXY/);
        expect(() => resolveTrustProxy("loopback")).toThrow(/Invalid TRUST_PROXY/);
    });
});

describe("ChainScopedThrottlerGuard behind a trusted proxy hop (Audit #011)", () => {
    let app: NestExpressApplication;

    const mockDetailsService: IDetailsService = {
        allDetails: jest.fn().mockResolvedValue({ chains: [] }),
        chainDetails: jest.fn().mockResolvedValue({
            chainId: 97,
            relayerAddress: "0x0000000000000000000000000000000000000001",
            contracts: {},
            assets: [],
        }),
        assetDetails: jest.fn().mockResolvedValue({}),
    };

    const mockLogger = {
        log: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
    };

    beforeEach(async () => {
        const moduleRef = await Test.createTestingModule({
            imports: [
                ThrottlerModule.forRoot([
                    { name: "quote", ttl: 60_000, limit: 20 },
                    { name: "relay", ttl: 60_000, limit: 5 },
                    { name: "details", ttl: 60_000, limit: 60 },
                ]),
            ],
            controllers: [AppController, DetailsController, StubRelayController, StubQuoteController],
            providers: [
                { provide: DETAILS_SERVICE, useValue: mockDetailsService },
                { provide: FATLoggerService, useValue: mockLogger },
                { provide: APP_GUARD, useClass: ChainScopedThrottlerGuard },
            ],
        }).compile();

        app = moduleRef.createNestApplication<NestExpressApplication>();
        app.set("trust proxy", resolveTrustProxy("1"));
        app.enableVersioning({ type: VersioningType.URI, defaultVersion: "1" });
        await app.init();
    });

    afterEach(async () => {
        await app.close();
    });

    it("tracks two distinct client IPs independently behind trust proxy = 1", async () => {
        const server = app.getHttpServer();

        // Client A exhausts its 5/60s relay allowance on chain 97
        for (let i = 0; i < 5; i++) {
            const res = await request(server)
                .post("/v1/relay/evm/97/withdrawal")
                .set("X-Forwarded-For", "198.51.100.10")
                .send({});
            expect(res.status).toBe(HttpStatus.ACCEPTED);
        }

        // Client A's 6th request is rate-limited
        const sixthA = await request(server)
            .post("/v1/relay/evm/97/withdrawal")
            .set("X-Forwarded-For", "198.51.100.10")
            .send({});
        expect(sixthA.status).toBe(HttpStatus.TOO_MANY_REQUESTS);
        expect(sixthA.headers["retry-after-relay"]).toBeDefined();

        // Client B behind the same reverse proxy is unaffected
        const firstB = await request(server)
            .post("/v1/relay/evm/97/withdrawal")
            .set("X-Forwarded-For", "198.51.100.20")
            .send({});
        expect(firstB.status).toBe(HttpStatus.ACCEPTED);
    });

    it("prevents leftmost X-Forwarded-For spoofing when trust proxy = 1", async () => {
        const server = app.getHttpServer();

        // Attacker rotates forged leftmost X-Forwarded-For entries while the trusted proxy appends their real IP
        for (let i = 0; i < 5; i++) {
            const res = await request(server)
                .post("/v1/relay/evm/97/withdrawal")
                .set("X-Forwarded-For", `203.0.113.${i + 1}, 198.51.100.30`)
                .send({});
            expect(res.status).toBe(HttpStatus.ACCEPTED);
        }

        const sixthSpoofed = await request(server)
            .post("/v1/relay/evm/97/withdrawal")
            .set("X-Forwarded-For", "203.0.113.99, 198.51.100.30")
            .send({});
        expect(sixthSpoofed.status).toBe(HttpStatus.TOO_MANY_REQUESTS);
    });

    it("exempts DetailsController and AppController from the 5/60s relay limit (6th+ requests pass under details 60/60s)", async () => {
        const server = app.getHttpServer();

        for (let i = 0; i < 10; i++) {
            const detailsRes = await request(server)
                .get("/v1/details/evm/97")
                .set("X-Forwarded-For", "198.51.100.40");
            expect(detailsRes.status).toBe(HttpStatus.OK);
            expect(detailsRes.headers["x-ratelimit-limit-details"]).toBe("60");
            expect(detailsRes.headers["x-ratelimit-limit-relay"]).toBeUndefined();
            expect(detailsRes.headers["x-ratelimit-limit-quote"]).toBeUndefined();
        }

        for (let i = 0; i < 10; i++) {
            const pingRes = await request(server)
                .get("/v1/ping")
                .set("X-Forwarded-For", "198.51.100.40");
            expect(pingRes.status).toBe(HttpStatus.OK);
            expect(pingRes.text).toBe("pong");
            expect(pingRes.headers["x-ratelimit-limit-relay"]).toBeUndefined();
        }
    });

    it("isolates throttle buckets per :chainType/:chainId so load on one chain does not deny another", async () => {
        const server = app.getHttpServer();

        for (let i = 0; i < 5; i++) {
            const res = await request(server)
                .post("/v1/relay/evm/56/withdrawal")
                .set("X-Forwarded-For", "198.51.100.50")
                .send({});
            expect(res.status).toBe(HttpStatus.ACCEPTED);
        }

        const sixthChain56 = await request(server)
            .post("/v1/relay/evm/56/withdrawal")
            .set("X-Forwarded-For", "198.51.100.50")
            .send({});
        expect(sixthChain56.status).toBe(HttpStatus.TOO_MANY_REQUESTS);

        // Same client IP on a different chain still succeeds
        const firstChain97 = await request(server)
            .post("/v1/relay/evm/97/withdrawal")
            .set("X-Forwarded-For", "198.51.100.50")
            .send({});
        expect(firstChain97.status).toBe(HttpStatus.ACCEPTED);

        // Quote route on chain 56 also stays isolated from relay exhaustion
        const quoteChain56 = await request(server)
            .post("/v1/quote/evm/56/send")
            .set("X-Forwarded-For", "198.51.100.50")
            .send({});
        expect(quoteChain56.status).toBe(HttpStatus.CREATED);
    });
});
