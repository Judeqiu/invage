import pg from 'pg';
import { expect, it } from 'vitest';
import { createPortfolioRepository, migratePortfolioRepository } from '../src/state/projection-db.js';
import type { InvestorState } from '../src/state/portfolio-state.js';
import { prepareBrokerConnectionMetadata } from '../src/brokers/connection-metadata.js';
import { brokerSyncBinding } from '../src/brokers/sync-retries.js';
import { useTestDatabase } from './helpers/database.js';

it('publishes connection metadata with the account write and keeps it independent of financial reads', async () => {
  const { runtime, databaseUrl } = await useTestDatabase();
  const pool = new pg.Pool({ connectionString: databaseUrl });
  try {
    const userId = '00000000-0000-4000-8000-000000000075';
    const state: InvestorState = {
      user: { id: userId, created_at: '2026-01-01' },
      profile: { display_name: 'Investor', contact_email: 'broker-settings@example.invalid' }, log: [],
    };
    await runtime.registration.createUser(state, '2026-01-01T00:00:00.000Z');
    await migratePortfolioRepository(pool);
    const repository = createPortfolioRepository(pool);
    state.broker_sources = { access: { broker_id: 'ibkr', credentials: { token: 'test-secret' } } };
    state.broker_connections = { account: {
      broker_id: 'ibkr', source_id: 'access', channel: 'broker-a', account_id: 'verified-account',
      enabled: true, label: 'Investments', config: { activity_query_id: 'query-id' },
    } };
    const prepared = prepareBrokerConnectionMetadata(state);
    await repository.writeBrokerConnectionMetadata(userId, async client => {
      await runtime.users.updateInTransaction(client, state, 1);
      return prepared;
    });
    const read = await repository.brokerConnectionMetadata(userId);
    expect(read).toEqual(prepared);
    expect(JSON.stringify(read)).not.toContain('test-secret');
    expect(read.connections[0]).not.toHaveProperty('metrics');
    const binding = brokerSyncBinding({ broker_id: 'ibkr', account_id: 'verified-account', channel: 'broker-a', source_id: 'access' });
    const retry = { attempts: 1, retry_at: '2026-01-02T00:00:00.000Z' };
    await repository.updateBrokerRetryMetadata(userId, 'account', binding, retry);
    expect((await repository.brokerConnectionMetadata(userId)).connections[0].sync_retry).toEqual(retry);
    await repository.updateBrokerRetryMetadata(userId, 'account', binding, null);
    const disabled = prepareBrokerConnectionMetadata({ ...state, broker_connections: {} });
    await expect(repository.writeBrokerConnectionMetadata(userId, async client => {
      await runtime.users.updateInTransaction(client, state, 1);
      return disabled;
    })).rejects.toThrow();
    expect(await repository.brokerConnectionMetadata(userId)).toEqual(prepared);
  } finally {
    await pool.end();
  }
});
