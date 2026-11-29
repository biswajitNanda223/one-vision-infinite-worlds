import { randomBytes } from "node:crypto";
import pg from "pg";
import { migrate } from "../../db/migrate.ts";
import { createMemoryStore } from "../../src/adapters/store-memory.ts";
import { createPgStore } from "../../src/adapters/store-pg.ts";
import type { Store } from "../../src/ports.ts";

export interface StoreBackend {
  name: "memory" | "pg";
  available: boolean;
  make(): Promise<{ store: Store; close(): Promise<void> }>;
}

const DATABASE_URL = process.env["DATABASE_URL"];

export const storeBackends: StoreBackend[] = [
  {
    name: "memory",
    available: true,
    make: async () => ({ store: createMemoryStore(), close: async () => undefined }),
  },
  {
    name: "pg",
    available: Boolean(DATABASE_URL),
    async make() {
      const schema = `wp_${randomBytes(6).toString("hex")}`;
      const admin = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
      await admin.query(`CREATE SCHEMA ${schema}`);
      const pool = new pg.Pool({
        connectionString: DATABASE_URL,
        max: 4,
        options: `-c search_path=${schema}`,
      });
      await migrate(pool);
      return {
        store: createPgStore(pool),
        async close() {
          await pool.end();
          await admin.query(`DROP SCHEMA ${schema} CASCADE`);
          await admin.end();
        },
      };
    },
  },
];
