import { resolve } from "node:path";
import pg from "pg";
import { migrate } from "./postgres.js";

// Run from the repository root (`npm run migrate`); override with MIGRATIONS_DIR.
const dir = resolve(process.env.MIGRATIONS_DIR ?? "src/store/migrations");

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
try {
  const applied = await migrate(pool, dir);
  console.log(`applied ${applied.length} migration file(s): ${applied.join(", ")}`);
} finally {
  await pool.end();
}
