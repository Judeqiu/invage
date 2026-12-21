/** One-time upgrade of pending retries recorded before access revisions existed.
 * Run with the service environment and data root. Defaults to a read-only preview. */
import { pathToFileURL } from 'node:url';
import type { Pool } from 'pg';
import { withTransaction } from 'utarus/database';
import { openPortfolioRepository } from '../src/state/projection-db.js';
import { FlexHttpError } from '../src/ibkr/flex-client.js';
import { BrokerHttpError } from '../src/brokers/errors.js';
import { listBrokerSyncRuns, type BrokerSyncRun } from '../src/brokers/sync-history.js';
import { withBrokerSyncLease } from '../src/brokers/sync-lease.js';
import { pauseMessage, syncPauseReason, type SyncPauseReason } from '../src/brokers/sync-pause.js';
import { dueBrokerSyncs, pauseBrokerSync, type BrokerSyncIntent } from '../src/brokers/sync-retries.js';

// These are the old clients' serialized protocol fields. Never classify the
// vendor's free text or treat a rate limit / lockout alone as token expiry.
const authorization401 = 'MooMoo /api/v1.0/accounts/authorized_trd_accs HTTP 401';
export function priorRejection(broker: string, runs: Iterable<BrokerSyncRun>): SyncPauseReason | undefined {
  let denied = false;
  for (const run of runs) {
    if (run.ok !== false || !run.error) return;
    if (broker === 'ibkr') {
      const code = /^IBKR Flex \[(\d{4})\] /.exec(run.error)?.[1];
      if (code === '1025') continue; // Failed-attempt lockout can hide the original rejection.
      return code ? syncPauseReason(broker, new FlexHttpError(code, '')) : undefined;
    }
    if (broker === 'webull') {
      const code = /^Webull \/\S+ HTTP \d{3} ([A-Z_]+)(?=: |\.)/.exec(run.error)?.[1];
      return code ? syncPauseReason(broker, new BrokerHttpError('', code)) : undefined;
    }
    if ((broker === 'moomoo' || broker === 'futubull') && run.error === authorization401) {
      // Confirm that a scheduled retry of the signed authorization request
      // itself was also denied. A single 401 may be a clock skew problem.
      if (denied) return 'access';
      if (run.trigger !== 'scheduled') return;
      denied = true;
      continue;
    }
    return;
  }
}

function* failedAttempts(job: BrokerSyncIntent, channel: string, latest: BrokerSyncRun) {
  yield latest;
  let offset = 1;
  while (offset < job.attempts) {
    const page = listBrokerSyncRuns(job.userId, channel, offset, Math.min(100, job.attempts - offset));
    yield* page.runs;
    if (page.next_offset == null) return;
    offset = page.next_offset;
  }
}

// Include backed-off jobs before their next retry as well as interrupted publishes.
const pending = () => dueBrokerSyncs(new Date(8.64e15) /* ECMAScript maximum date */, true);
export async function migrateSyncPauses(pool: Pool, apply: boolean) {
  const counts: Record<string, number> = {};
  for (const candidate of pending()) {
    if (candidate.request || candidate.ownerPid || candidate.accessRevision) continue;
    const { userId, connectionId } = candidate;
    const reconcile = async () => {
      const job = pending().find(item => item.id === candidate.id && item.userId === userId &&
        item.connectionId === connectionId && item.binding === candidate.binding);
      if (!job || job.request || job.ownerPid || job.accessRevision) return;
      // Read the immutable channel's history under the sync lease, outside
      // the short user-row lock. A concurrent credential save wins below.
      const [broker, , channel] = JSON.parse(job.binding);
      const [latest] = listBrokerSyncRuns(userId, channel, 0, 1).runs;
      if (!latest || latest.ok) return;
      const reason = job.paused ?? priorRejection(broker, failedAttempts(job, channel, latest));
      if (!reason) return;
      return withTransaction(pool, async client => {
        if (apply) await client.query('SELECT id FROM utarus.users WHERE id=$1 FOR UPDATE', [userId]);
        const { rows } = await client.query(`
          SELECT m.metadata->>'sync_pause' AS pause
          FROM invage_portfolio.broker_connection_metadata m
          JOIN utarus.users u ON u.id=m.user_id AND u.deleted_at IS NULL
          JOIN utarus.user_extension_state s ON s.user_id=u.id AND s.revision=u.revision
          CROSS JOIN LATERAL (SELECT s.data->'broker_connections'->m.connection_id AS c) current_connection
          WHERE m.user_id=$1 AND m.connection_id=$2
            AND c->>'enabled'='true' AND c->>'access_revision' IS NULL
            AND jsonb_build_array(c->>'broker_id',c->>'account_id',c->>'channel',c->>'source_id')=$3::jsonb
            AND jsonb_build_array(m.metadata->>'broker_id',m.metadata->>'account_id',m.channel,m.access_id)=$3::jsonb
            AND c#>>'{last_sync,ok}'='false' AND c#>>'{last_sync,at}'=$4
            AND m.metadata#>>'{last_sync,at}'=$4`, [userId, connectionId, job.binding, latest.at]);
        if (rows.length !== 1 || (job.paused && rows[0].pause === pauseMessage(reason))) return;
        if (apply) {
          // Disk first, as for a live rejection. Rerunning repairs an interrupted
          // metadata publish without overwriting history or touching the books.
          if (!job.paused) pauseBrokerSync(job, reason);
          if (job.paused !== reason) throw new Error('Broker retry changed during migration');
          const result = await client.query(`
            UPDATE invage_portfolio.broker_connection_metadata
            SET metadata = metadata || jsonb_build_object('status','paused','sync_pause',$3::text,'sync_retry',null)
            WHERE user_id=$1 AND connection_id=$2`, [userId, connectionId, pauseMessage(reason)]);
          if (result.rowCount !== 1) throw new Error('Broker metadata changed during migration');
        }
        return reason;
      });
    };
    const reason = apply ? await withBrokerSyncLease(userId, connectionId, reconcile) : await reconcile();
    if (reason) counts[reason] = (counts[reason] ?? 0) + 1;
  }
  return counts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.env.UTARUS_DATA_ROOT || process.argv.slice(2).some(arg => arg !== '--apply')) {
    throw new Error('Provide the service data root and optionally --apply');
  }
  const { pool, close } = openPortfolioRepository(process.env);
  try {
    const apply = process.argv.includes('--apply');
    console.log(JSON.stringify({ apply, counts: await migrateSyncPauses(pool, apply) }));
  } finally { await close(); }
}
