# Uber 08: Code map and interview Q&A

## Where each idea lives in the code

| Concept                               | File                                           |
| ------------------------------------- | ---------------------------------------------- |
| Geohash, haversine                    | `libs/geo/src/`                                |
| Live driver index, ring search        | `apps/uber/src/location-index.ts`              |
| Fare formula, surge                   | `apps/uber/src/pricing.ts`                     |
| Trip state machine                    | `apps/uber/src/trip-state.ts`                  |
| Dispatch, offers, timeouts, lifecycle | `apps/uber/src/ride-service.ts`                |
| HTTP API                              | `apps/uber/src/api.ts` (router in `libs/http`) |
| SQL schema                            | `apps/uber/db/schema.sql`                      |

## Run it

```bash
npm run mono -- checkout uber          # (optional) fetch only this project + deps
npm ci --workspace=@ovw/uber --include-workspace-root
npm test --workspace=@ovw/uber
npm start --workspace=@ovw/uber        # :3002
```

```bash
J='content-type: application/json'
curl -s -XPOST localhost:3002/drivers -H "$J" -d '{"id":"d1","name":"Asha","vehicleType":"MINI"}'
curl -s -XPOST localhost:3002/drivers/d1/online -H "$J" -d '{"location":{"lat":12.98,"lng":77.6065}}'
curl -s -XPOST localhost:3002/trips -H "$J" -H 'x-rider-id: r1' \
  -d '{"pickup":{"lat":12.9755,"lng":77.6065},"dropoff":{"lat":12.9352,"lng":77.6245},"vehicleType":"MINI"}'
# then, as the driver:  POST /trips/<id>/accept  /arrive  /start  /complete   (header x-driver-id: d1)
```

## Practice questions

**Q: How do you find nearby drivers fast?**
In-memory geohash/H3 grid. Search the rider's cell and neighbour rings, then an exact
distance filter and sort. Index update is O(1) per ping.

**Q: Why not store locations in the database?**
375k writes/s of data only valid for seconds. Use memory fed from Kafka; the index is
rebuildable, so it needs no durability.

**Q: How do you stop two riders getting the same driver?**
Claim before offering. A conditional state change `AVAILABLE → OFFERED` that exactly one
dispatcher wins; plus partial unique indexes in the DB as a backstop.

**Q: What if the driver never responds?**
Every offer has an expiry. A tick finds expired offers, releases the driver, and offers
the next candidate. After a match timeout the rider gets `NO_DRIVERS_FOUND`.

**Q: How would you improve matching?**
Rank by road ETA and driver quality, then move from greedy to batch matching (assignment
problem) over 2-second windows.

**Q: How does surge work and how do you keep it stable?**
Demand/supply ratio per cell over a sliding window, capped, smoothed over time and
across neighbouring cells, locked into the upfront quote.

**Q: What is the hardest scaling problem?**
Location ingestion: connection count and write rate. Solved with stateless gateways,
Kafka buffering, adaptive ping rates, and geographic cells.

**Q: Consistency model?**
Strong for assignment and trip state, eventual for locations/surge/maps. Pick strictness only
where being wrong costs money or trust.

**Q: What happens if the trip DB goes down mid-ride?**
The ride continues; the apps hold local state. New requests are shed. After failover,
state reconciles from apps and the event log.

## Extensions

Pool/shared rides (matching becomes a routing problem), scheduled rides, driver heat-maps,
airport queues (FIFO virtual queue per zone), ETA accuracy via ML, safety (route deviation
detection), multi-stop trips.
