import pg from "pg";
import { seedCatalog } from "../src/pg/pg-catalog.ts";
import { buildDemoCatalog } from "../src/seed.ts";
import { migrate } from "./migrate.ts";

const url = process.env["DATABASE_URL"];
if (!url) {
  process.stderr.write("DATABASE_URL is required\n");
  process.exit(2);
}
const pool = new pg.Pool({ connectionString: url, max: 1 });
try {
  await migrate(pool);
  // A fixed far-future date keeps the demo show bookable and the seed idempotent.
  await seedCatalog(pool, buildDemoCatalog(Date.UTC(2099, 0, 1, 18, 30)));
  process.stdout.write("seeded demo catalog (shw_1)\n");
} finally {
  await pool.end();
}
