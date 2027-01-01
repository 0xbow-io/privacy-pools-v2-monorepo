import { Controller, Get } from "@nestjs/common";
import { SkipThrottle } from "@nestjs/throttler";
import { FATLoggerService } from "./logger/fat.logger.provider";

@Controller()
@SkipThrottle({ quote: true, relay: true })
export class AppController {
    constructor(private readonly logger: FATLoggerService) {}

    @Get("ping")
    ping(): string {
        this.logger.log("ping endpoint called");
        return "pong";
    }
}
