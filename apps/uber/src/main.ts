import { systemClock } from "@ovw/common";
import { createJsonServer } from "@ovw/http";
import { buildRouter } from "./api.ts";
import { DriverLocationIndex } from "./location-index.ts";
import { RecordingNotifier } from "./notifier.ts";
import { SurgeTracker } from "./pricing.ts";
import { RideService } from "./ride-service.ts";

const clock = systemClock;
const index = new DriverLocationIndex();
const rides = new RideService({
  clock,
  index,
  surge: new SurgeTracker({ clock, index }),
  notifier: new RecordingNotifier(),
});

// Dispatch heartbeat: expires stale offers and moves trips to the next driver.
setInterval(() => rides.tick(), 1_000).unref();

const port = Number(process.env["PORT"] ?? 3002);
createJsonServer(buildRouter(rides)).listen(port, () => {
  process.stdout.write(`uber listening on :${port}\n`);
});
