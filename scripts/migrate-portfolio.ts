import { config } from 'dotenv';
import { migratePortfolioRepository, openPortfolioRepository } from '../src/state/projection-db.js';

config({ path: new URL('../.env', import.meta.url) });
const { pool, close } = openPortfolioRepository(process.env);
try {
  await migratePortfolioRepository(pool);
} finally {
  await close();
}
