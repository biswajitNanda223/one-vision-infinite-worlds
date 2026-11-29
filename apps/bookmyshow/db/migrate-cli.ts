import pg from "pg";
import { migrate } from "./migrate.ts";

const url = process.env["DATABASE_URL"];
if (!url) {
  process.stderr.write("DATABASE_URL is required\n");
  process.exit(2);
}
const pool = new pg.Pool({ connectionString: url, max: 1 });
try {
  const applied = await migrate(pool);
  process.stdout.write(
    applied.length ? `applied: ${applied.join(", ")}\n` : "up to date\n",
  );
} finally {
  await pool.end();
}
