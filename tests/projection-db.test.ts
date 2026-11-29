import { readFileSync } from 'node:fs';
import { createContext, Script } from 'node:vm';
import pg from 'pg';
import { expect, it } from 'vitest';
import { createPortfolioRepository, migratePortfolioRepository } from '../src/state/projection-db.js';
import { portfolioSnapshotsKey, PROJECTION_VERSION, type PortfolioProjection } from '../src/state/projection-store.js';
import type { InvestorState } from '../src/state/portfolio-state.js';
import { useTestDatabase } from './helpers/database.js';
import { prepareBrokerConnectionMetadata } from '../src/brokers/connection-metadata.js';

const codec = createContext({});
new Script(readFileSync(new URL('../webui/portfolio-wire.js', import.meta.url), 'utf8')).runInContext(codec);

it('reads one authorized generation, preserves saved values and filters history before returning rows', async () => {
  const { runtime, databaseUrl } = await useTestDatabase();
  const pool = new pg.Pool({ connectionString: databaseUrl });
  try {
    const owner = '00000000-0000-4000-8000-000000000065';
    const other = '00000000-0000-4000-8000-000000000066';
    const state: InvestorState = {
      user: { id: owner, created_at: '2026-01-01' },
      profile: { display_name: 'Investor', contact_email: 'investor@example.invalid' },
      portfolio: { AAPL: { units: 10, avg_price: 100, currency: 'USD' } }, log: [],
    };
    await runtime.registration.createUser(state, '2026-01-01T00:00:00.000Z');
    await runtime.registration.createUser({ ...state, user: { ...state.user, id: other },
      profile: { ...state.profile, contact_email: 'other@example.invalid' } }, '2026-01-01T00:00:00.000Z');
    await migratePortfolioRepository(pool);
    const repository = createPortfolioRepository(pool);
    const current = await repository.source(owner);
    const input = { fingerprint: current.fingerprint, displayName: current.state.profile.display_name,
      snapshotsKey: portfolioSnapshotsKey(owner) };
    const savedView = { view: { totalValue: -100, currency: 'USD', cashAmount: 0 }, history: [] };
    const projection = {
      version: PROJECTION_VERSION, userId: owner, fingerprint: 'fixture', calculatedAt: '2026-01-02T00:00:00Z',
      dashboard: { slug: owner, displayName: 'Investor', generatedAt: '2026-01-02T00:00:00Z', model: null,
        aggregatedViews: { live: { merged: savedView }, '2026-01-01': { merged: { view: { totalValue: 500 } } } } },
      brokers: {}, tradeHistory: { rows: [], gaps: [], available: true },
      optionHistory: { events: [], gaps: [], observations: [], episodes: [
        { id: 'a', channel: 'custody-a', account_id: 'account-a', first_seen_absent: null, last_seen_open: '2026-01-02',
          status: 'open', contract: { underlying: 'AAPL', expiry: '2027-01-20', side: 'short', right: 'put', strike: 93.5 } },
        { id: 'b', channel: 'custody-b', account_id: 'account-b', first_seen_absent: '2026-01-02', last_seen_open: '2026-01-01',
          status: 'closed_by_fills', contract: { underlying: 'AAPL', expiry: '2027-01-20', side: 'long', right: 'call', strike: 98.5 } },
      ] },
    } as unknown as PortfolioProjection;
    await expect(repository.publish(projection, input)).resolves.toBe(true);
    const scope = { broker: '', date: 'live', channel: 'merged' };
    const read = await repository.read(owner, [], { scope });
    expect(codec.PortfolioWire.decode(JSON.parse(read.scopeWire!))).toMatchObject({
      ...savedView, netRiskCapital: { value: 0 },
    });
    expect(read.projection?.calculatedAt).toBe(projection.calculatedAt);
    const scopes = await repository.consistentRead(async connection => {
      let json = '';
      for await (const part of repository.indexScopes(read.generationId!, connection)) json += part;
      return JSON.parse(json);
    });
    expect(scopes.live.merged).toEqual(savedView);
    expect(scopes['2026-01-01'].merged.view.totalValue).toBe(500);
    expect(read.snapshot.state.portfolio).toBeUndefined();
    expect((await repository.read(other, [], { scope })).projection).toBeNull();
    const filters = { channels: ['custody-b'], right: 'call', status: 'historical', from: '', to: '',
      asOf: '', q: 'AAPL', offset: 0, limit: 1 };
    expect(await repository.history(read.generationId!, 'episode', filters)).toEqual({
      total: 1, rows: [projection.optionHistory.episodes[1]],
    });
    await expect(repository.publish({ ...projection, calculatedAt: '2026-01-01T00:00:00Z' }, input)).resolves.toBe(true);
    expect((await repository.read(owner, [])).generationId).toBe(read.generationId);
    await runtime.users.update({ ...state, experience_settings: { show_daily_changes: true } }, current.revision);
    const preference = await repository.read(owner, []);
    expect(preference.projection?.fingerprint).toBe(projection.fingerprint);
    expect(preference.snapshot.state.experience_settings?.show_daily_changes).toBe(true);
    await runtime.users.update({ ...state, portfolio: {} }, preference.snapshot.revision);
    expect((await repository.read(owner, [])).projection).toBeNull();
    expect(await repository.publish(projection, input)).toBe(false);
  } finally {
    await pool.end();
  }
});

it('publishes connection metadata with the account write and keeps it independent of financial reads', async () => {
  const { runtime, databaseUrl } = await useTestDatabase();
  const pool = new pg.Pool({ connectionString: databaseUrl });
  try {
    const userId = '00000000-0000-4000-8000-000000000075';
    const state: InvestorState = {
      user: { id: userId, created_at: '2026-01-01' },
      profile: { display_name: 'Investor', contact_email: 'broker-settings@example.invalid' }, log: [],
    };
    await runtime.registration.createUser(state, '2026-01-01T00:00:00Z');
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
