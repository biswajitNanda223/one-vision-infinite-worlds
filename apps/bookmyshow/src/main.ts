import { systemClock } from "@ovw/common";
import { createJsonServer } from "@ovw/http";
import { buildRouter } from "./api.ts";
import { BookingService } from "./booking-service.ts";
import { InMemorySeatInventory } from "./inventory.ts";
import { FakePaymentGateway } from "./payments.ts";
import { buildDemoCatalog } from "./seed.ts";

const clock = systemClock;
const catalog = buildDemoCatalog(clock.now() + 24 * 3600_000);
const inventory = new InMemorySeatInventory(clock);
const bookings = new BookingService({
  catalog,
  inventory,
  payments: new FakePaymentGateway(),
  clock,
});
await bookings.openShow("shw_1");

// Janitor for lapsed holds (correctness does not depend on it; it keeps state tidy).
setInterval(() => void inventory.sweepExpired(), 30_000).unref();

const port = Number(process.env["PORT"] ?? 3001);
createJsonServer(buildRouter({ catalog, bookings, clock })).listen(port, () => {
  process.stdout.write(`bookmyshow listening on :${port}\n`);
});
