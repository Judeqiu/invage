import { bindDatabaseRuntime, openDatabaseRuntime } from 'utarus/database';
import { createPortfolioProjectionRefresher } from './portfolio-projections.js';
import { loadInvestor } from './investor-store.js';
import { openPortfolioRepository } from './projection-db.js';
import { existsSync } from 'node:fs';
import { projectionLocation } from './projection-files.js';
import {
  portfolioFingerprint, portfolioSnapshotsKey, readDailyAggregateHistory, readPortfolioProjection, readPriorQuoteDashboard,
} from './projection-store.js';

async function run(userId: string, force: boolean, retainedOnly: boolean) {
  const database = await openDatabaseRuntime({ env: process.env, mode: 'personal', onError(error) { console.error('[portfolio/database]', error); } });
  const release = bindDatabaseRuntime(database);
  const { repository, close } = openPortfolioRepository(process.env);
  try {
    const source = await repository.source(userId);
    const input = {
      fingerprint: source.fingerprint,
      displayName: source.state.profile.display_name,
      snapshotsKey: portfolioSnapshotsKey(userId),
    };
    const current = (await repository.read(userId, [])).projection;
    if (current && !force) return;
    if (!current && !force && existsSync(projectionLocation(userId).file) && !await repository.prior(userId, 'dashboard')) {
      const original = await loadInvestor(userId);
      const retained = readPortfolioProjection(original.state);
      if (retained && original.revision === source.revision && await repository.publish(retained, input)) return;
    }
    if (retainedOnly) return;
    const refresh = createPortfolioProjectionRefresher({}, {
      current: async () => false,
      priorQuotes: async id => await repository.prior(id, 'dashboard') ?? readPriorQuoteDashboard(id),
      priorHistory: async id => await repository.prior(id, 'dailyAggregateHistory') ?? readDailyAggregateHistory(id),
      async publish(entry) {
        const latestSource = await repository.source(userId);
        const latest = await loadInvestor(userId);
        if (latest.revision !== latestSource.revision || portfolioFingerprint(latest.state) !== entry.fingerprint) return false;
        return repository.publish(entry, {
          fingerprint: latestSource.fingerprint, displayName: latestSource.state.profile.display_name,
          snapshotsKey: portfolioSnapshotsKey(userId),
        });
      },
    });
    await refresh(userId, force);
  } finally {
    release();
    await Promise.all([database.close(), close()]);
  }
}

const [userId, mode] = process.argv.slice(2);
await run(userId, mode === 'true', mode === 'retained').then(
  () => process.send?.({ ready: true }),
  error => {
    console.error('[portfolio/calculation]', error);
    process.exitCode = 1;
  },
);
process.disconnect?.();
