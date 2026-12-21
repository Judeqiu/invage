import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { expect, it, vi } from 'vitest';
import { migrateSyncPauses, priorRejection } from '../scripts/migrate-broker-sync-pauses.js';
import { addBrokerAccount, addBrokerSource, patchBrokerSource, readBrokerAccountModel } from '../src/brokers/accounts.js';
import { retryBrokerSyncs } from '../src/brokers/scheduler.js';
import { recordBrokerSyncRun, type BrokerSyncRun } from '../src/brokers/sync-history.js';
import { beginBrokerSync, brokerSyncBinding, dueBrokerSyncs, finishBrokerSync } from '../src/brokers/sync-retries.js';
import { loadInvestor, saveInvestor } from '../src/state/investor-store.js';
import * as db from '../src/state/projection-db.js';
import { useTestDatabase } from './helpers/database.js';

const expired = 'IBKR Flex [1012] token';
const locked = 'IBKR Flex [1025] lockout';
const auth = 'MooMoo /api/v1.0/accounts/authorized_trd_accs HTTP 401';
function failed(error: string): BrokerSyncRun {
  return { at: '2026-01-01T00:00:00Z', id: randomUUID(), trigger: 'scheduled', ok: false, error };
}

it('requires broker protocol evidence in an uninterrupted failure sequence', () => {
  expect(priorRejection('ibkr', [failed(locked), failed(locked), failed(expired)])).toBe('expired');
  expect(priorRejection('ibkr', [failed(locked)])).toBeUndefined();
  expect(priorRejection('ibkr', [failed(locked), { ...failed(''), ok: true }, failed(expired)])).toBeUndefined();
  expect(priorRejection('ibkr', [failed('IBKR Flex [1018] token expired'), failed(expired)])).toBeUndefined();
  expect(priorRejection('ibkr', [failed('Error: ' + expired)])).toBeUndefined();
  expect(priorRejection('webull', [failed('Webull /account HTTP 401 INVALID_TOKEN: denied.')])).toBe('token');
  expect(priorRejection('moomoo', [failed(auth)])).toBeUndefined();
  expect(priorRejection('moomoo', [failed(auth), failed(auth)])).toBe('access');
  expect(priorRejection('moomoo', [failed(auth), failed('network timeout'), failed(auth)])).toBeUndefined();
  expect(priorRejection('moomoo', [failed(auth.replace('401', '429')), failed(auth)])).toBeUndefined();
  expect(priorRejection('moomoo', [failed(auth.replace('authorized_trd_accs', 'orders')), failed(auth)])).toBeUndefined();
});

const context = await useTestDatabase();

it('previews, migrates, and repairs metadata without a fetch, then resumes only the rotated full request', async () => {
  const pool = new pg.Pool({ connectionString: context.databaseUrl });
  try {
    await db.migratePortfolioRepository(pool);
    const repository = db.createPortfolioRepository(pool);
    vi.spyOn(db, 'portfolioRepository').mockReturnValue(repository);
    const userId = randomUUID();
    await context.runtime.registration.createUser({
      user: { id: userId, created_at: '2026-01-01' },
      profile: { display_name: 'Investor', contact_email: 'legacy@example.invalid' }, log: [],
    }, '2026-01-01T00:00:00.000Z');
    const initial = await loadInvestor(userId);
    const state = initial.state;
    const source = addBrokerSource(state, 'ibkr', { token: 'fixture' });
    const other = addBrokerSource(state, 'ibkr', { token: 'old' });
    function seed(account: string, access: string, errors: string[]) {
      const id = addBrokerAccount(state, { source_id: access, account_id: account, label: account, config: { activity_query_id: '123' } });
      const conn = state.broker_connections![id];
      const binding = brokerSyncBinding(readBrokerAccountModel(state).connections[id]);
      errors.forEach((error, i) => {
        const at = new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString();
        const intent = beginBrokerSync(userId, id, binding, true);
        recordBrokerSyncRun(userId, readBrokerAccountModel(state).connections[id].channel, { at, ok: false, trigger: 'scheduled', error });
        finishBrokerSync(intent, false);
        conn.last_sync = { at, ok: false, error };
      });
      return id;
    }
    const target = seed('A', source, [expired, locked, locked]);
    const changed = seed('B', other, [expired]);
    const disabled = seed('C', source, [expired]);
    state.broker_connections![disabled].enabled = false;
    seed('D', source, [locked]);
    patchBrokerSource(state, other, { token: 'replacement' });
    await saveInvestor(initial);
    const before = await repository.source(userId);
    const future = new Date('2099-01-01');
    const original = dueBrokerSyncs(future);
    expect(await migrateSyncPauses(pool, false)).toEqual({ expired: 1 });
    expect(dueBrokerSyncs(future)).toEqual(original);
    expect(await migrateSyncPauses(pool, true)).toEqual({ expired: 1 });
    expect(await migrateSyncPauses(pool, true)).toEqual({});
    expect((await repository.source(userId)).revision).toEqual(before.revision);
    expect(dueBrokerSyncs(future)).toEqual(original.filter(j => j.connectionId !== target));
    const metadata = async () => (await repository.brokerConnectionMetadata(userId)).connections;
    expect((await metadata()).find(c => c.id === target)).toMatchObject({ status: 'paused', enabled: true, sync_retry: null,
      sync_pause: expect.stringContaining('expired'), last_sync: { error: locked } });
    expect((await metadata()).find(c => c.id === changed)?.sync_pause).toBeUndefined();
    await pool.query("UPDATE invage_portfolio.broker_connection_metadata SET metadata=metadata-'sync_pause' WHERE connection_id=$1", [target]);
    expect(await migrateSyncPauses(pool, true)).toEqual({ expired: 1 });
    const sync = vi.fn();
    const jobs = () => dueBrokerSyncs(future, true).filter(j => j.connectionId === target);
    await retryBrokerSyncs(future, { syncBrokerAccount: sync, dueBrokerSyncs: jobs });
    expect(sync).not.toHaveBeenCalled();
    const fresh = await loadInvestor(userId);
    patchBrokerSource(fresh.state, source, { token: 'updated' });
    await saveInvestor(fresh);
    await retryBrokerSyncs(future, { syncBrokerAccount: sync, dueBrokerSyncs: jobs });
    expect(sync).toHaveBeenCalledExactlyOnceWith(expect.anything(), target, undefined, 'scheduled', true);
    expect(await migrateSyncPauses(pool, true)).toEqual({});
  } finally {
    vi.restoreAllMocks();
    await pool.end();
  }
});
