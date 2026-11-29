import { config } from 'dotenv';

config({ path: new URL('../.env', import.meta.url) });
const { bindDatabaseRuntime, openDatabaseRuntime } = await import('utarus/database');
const { migratePortfolioRepository, openPortfolioRepository } = await import('../src/state/projection-db.js');
const { prepareBrokerConnectionMetadata } = await import('../src/brokers/connection-metadata.js');
const database = await openDatabaseRuntime({ env: process.env, mode: 'personal', onError: error => console.error(error) });
const release = bindDatabaseRuntime(database);
const { pool, repository, close } = openPortfolioRepository(process.env);
try {
  await migratePortfolioRepository(pool);
  for (const userId of await database.users.listIds('active')) {
    await repository.writeBrokerConnectionMetadata(userId, async client => {
      const { state } = await database.users.readByIdInTransaction(client, userId);
      return prepareBrokerConnectionMetadata(state);
    });
  }
} finally {
  release();
  await Promise.all([close(), database.close()]);
}
