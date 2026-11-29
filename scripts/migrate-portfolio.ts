import { config } from 'dotenv';
import { runProjectionProcess } from '../src/state/projection-process.js';

config({ path: new URL('../.env', import.meta.url) });
const { bindDatabaseRuntime, openDatabaseRuntime } = await import('utarus/database');
const { migratePortfolioRepository, openPortfolioRepository } = await import('../src/state/projection-db.js');
const { prepareBrokerConnectionMetadata } = await import('../src/brokers/connection-metadata.js');
const database = await openDatabaseRuntime({ env: process.env, mode: 'personal', onError: error => console.error(error) });
const release = bindDatabaseRuntime(database);
const { pool, repository, close } = openPortfolioRepository(process.env);
try {
  await migratePortfolioRepository(pool);
  const importRetained = process.argv.includes('--import-retained');
  let accounts = 0;
  let ready = 0;
  for (const userId of await database.users.listIds('active')) {
    accounts++;
    await repository.writeBrokerConnectionMetadata(userId, async client => {
      const { state } = await database.users.readByIdInTransaction(client, userId);
      return prepareBrokerConnectionMetadata(state);
    });
    if (importRetained) {
      await runProjectionProcess(userId, 'retained');
      if ((await repository.read(userId, [])).projection) ready++;
      console.log(JSON.stringify({ step: 'saved-portfolio', accounts, ready }));
    }
  }
  console.log(JSON.stringify({ step: 'portfolio-migration-complete', accounts, ready, importRetained }));
} finally {
  release();
  await Promise.all([close(), database.close()]);
}
