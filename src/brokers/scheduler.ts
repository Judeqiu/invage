import { portfolioRepository } from '../state/projection-db.js';
import { withBrokerSyncLease } from './sync-lease.js';
import type { BrokerAccountConnection } from '../state/portfolio-state.js';
import { dueBrokerSyncs, finishBrokerSync, brokerSyncBinding, recoveryKey, type BrokerSyncIntent } from './sync-retries.js';
import { loadInvestor } from '../state/investor-store.js';
import { brokerSyncInProgress, readBrokerAccountModel, syncBrokerAccount } from './accounts.js';

function stillPaused(job: BrokerSyncIntent, connection?: BrokerAccountConnection): boolean {
  return !!job.paused && !!connection && brokerSyncBinding(connection) === job.binding &&
    (!connection.enabled || connection.access_revision === job.accessRevision);
}

const retryRuntime = { dueBrokerSyncs, finishBrokerSync, loadInvestor, brokerSyncInProgress, readBrokerAccountModel, syncBrokerAccount };
export async function retryBrokerSyncs(now = new Date(), overrides: Partial<typeof retryRuntime> = {}) {
  const resumed = new Map<string, 'succeeded' | 'failed'>();
  const deps = { ...retryRuntime, ...overrides };
  for (const job of deps.dueBrokerSyncs(now, true)) {
    try {
      // Credential changes and the disk queue commit independently. Reconcile
      // their revisions on startup and on each scan, even with daily sync off.
      const repository = portfolioRepository();
      if (job.paused && repository) {
        const { state } = await repository.source(job.userId, true);
        const current = deps.readBrokerAccountModel(state).connections[job.connectionId];
        if (stillPaused(job, current)) continue;
      }
      const snapshot = await deps.loadInvestor(job.userId);
      const connection = deps.readBrokerAccountModel(snapshot.state).connections[job.connectionId];
      if (stillPaused(job, connection)) continue;
      if (!connection?.enabled || brokerSyncBinding(connection) !== job.binding) {
        await withBrokerSyncLease(job.userId,job.connectionId,async()=>{
          const fresh=await deps.loadInvestor(job.userId);
          const current=deps.readBrokerAccountModel(fresh.state).connections[job.connectionId];
          if (!stillPaused(job, current) && (!current?.enabled || brokerSyncBinding(current) !== job.binding)) {
            deps.finishBrokerSync(job, true);
          }
        }); // Revalidate cancellation while excluding another attempt.
        continue;
      }
      if (deps.brokerSyncInProgress(job.userId, job.connectionId)) continue;
      if (connection.account_id) {
        const key = recoveryKey(job.userId, job.connectionId, connection);
        if (job.paused) resumed.set(key, 'failed');
        await deps.syncBrokerAccount(snapshot, job.connectionId, undefined, 'scheduled', job.full);
        if (job.paused) resumed.set(key, 'succeeded');
      } else {
        const {syncBrokerConnection}=await import('./connections.js');
        await syncBrokerConnection(snapshot,job.connectionId,{full:job.full, scheduled:true});
      }
    } catch (error) {
      // If SQL is unavailable even before sync starts, keep the disk-backed intent.
      // An entered sync manages its own intent. A pre-load SQL failure leaves
      // the due entry intact for the next tick; never race a newer job writer.
      console.error('[broker/scheduler] retry', job.userId, job.connectionId, error);
    }
  }
  return resumed;
}

import { runDailyBrokerSyncs } from './daily-sync.js';

const TICK_MS = 60_000;

export function startBrokerSyncScheduler(): { stop: () => Promise<void> } {
  let active: Promise<void> | undefined;
  let stopped = false;
  const tick = () => {
    if (stopped || active) return;
    active = (async () => {
      const now = new Date();
      const resumed = await retryBrokerSyncs(now).catch(error => {
        console.error('[broker/scheduler] recovery scan', error);
        return undefined;
      });
      await runDailyBrokerSyncs(now, {}, resumed);
    })().catch(error => console.error('[broker/scheduler]', error))
      .finally(() => { active = undefined; });
  };
  const timer = setInterval(tick, TICK_MS);
  tick();
  return { stop: async () => { stopped = true; clearInterval(timer); await active; } };
}
