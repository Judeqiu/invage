import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';
import cookieParser from 'cookie-parser';
import { requireAuth } from 'utarus';
import pg from 'pg';
import request from 'supertest';
import { expect, it, vi } from 'vitest';
import { useTestDatabase } from './helpers/database.js';
import { loadInvestor, saveInvestor } from '../src/state/investor-store.js';
import * as database from '../src/state/projection-db.js';
import type { InvestorState } from '../src/state/portfolio-state.js';
import { addBrokerSource, addBrokerAccount } from '../src/brokers/accounts.js';
import { adapters } from '../src/brokers/adapter.js';
import { FlexHttpError } from '../src/ibkr/flex-client.js';
import { retryBrokerSyncs } from '../src/brokers/scheduler.js';
import { dueBrokerSyncs, queueFullBrokerSync } from '../src/brokers/sync-retries.js';
import { createBrokerConnectionsRouter } from '../src/webapp/broker-api.js';
import { publishBrokerSyncFailure } from '../src/brokers/sync-notification.js';

vi.mock('../src/brokers/sync-notification.js', async original => ({
  ...await original<object>(), publishBrokerSyncFailure: vi.fn(), publishBrokerSyncSuccess: vi.fn(),
}));

it('pauses Full sync through Settings, survives scans, and retries with changed access only', async () => {
  const { databaseUrl, runtime } = await useTestDatabase();
  const pool = new pg.Pool({ connectionString: databaseUrl });
  try {
    await database.migratePortfolioRepository(pool);
    const repository = database.createPortfolioRepository(pool);
    vi.spyOn(database, 'portfolioRepository').mockReturnValue(repository);
    const userId = randomUUID();
    const state: InvestorState = {
      user: { id: userId, created_at: '2026-01-01' },
      profile: { display_name: 'Investor', contact_email: 'pause@example.invalid' }, log: [],
      cash: [{ currency: 'USD', amount: 12, channel: 'manual', updated_at: '2026-01-01' }],
    };
    await runtime.registration.createUser(state, '2026-01-01T00:00:00.000Z');
    const initial = await loadInvestor(userId);
    const access = addBrokerSource(initial.state, 'ibkr', { token: 'test-expired' });
    const other = addBrokerSource(initial.state, 'ibkr', { token: 'other-token' });
    const id = addBrokerAccount(initial.state, { source_id: access, account_id: 'A', label: 'Investments',
      config: { activity_query_id: '123' } });
    await saveInvestor(initial);
    const app = express();
    const token = randomUUID();
    await runtime.webAuth.issueSession({
      token, expiresAt: Date.now() + 60_000,
      identity: { user: { type: 'user', displayName: 'Investor', userId }, origin: { origin: 'registered-user', userId } },
    });
    app.use(express.json(), cookieParser(), requireAuth);
    app.use(createBrokerConnectionsRouter());
    const client = request.agent(app).set('Cookie', 'bindrive_session=' + token);
    const settings = async () => (await client.get('/broker-accounts').expect(200)).body.connections[0];
    const change = async (source: string, token: string) => {
      await client.patch('/broker-access/' + source).send({ credentials: { token } }).expect(200);
    };
    const fetch = vi.spyOn(adapters.ibkr, 'fetchRaw')
      .mockRejectedValueOnce(new FlexHttpError('1012', 'test-expired'))
      .mockRejectedValueOnce(new FlexHttpError('1015', 'test-invalid'))
      .mockResolvedValueOnce({ kind: 'xml', body: Buffer.from('<FlexQueryResponse><FlexStatement accountId="A" fromDate="20261001" toDate="20261023"><OpenPositions/><CashReport><CashReportCurrency accountId="A" currency="USD" endingCash="100"/></CashReport></FlexStatement></FlexQueryResponse>') });
    const failed = await client.post('/broker-accounts/' + id + '/sync').send({ full_sync: true }).expect(409);
    expect(failed.body).toMatchObject({ error: 'sync_paused', message: expect.stringContaining('token expired') });
    expect(failed.body.queued).toBeUndefined();
    expect(publishBrokerSyncFailure).toHaveBeenCalledWith(userId, 'Interactive Brokers', 'Investments',
      failed.body.message, { retryScheduled: false });
    expect(await settings()).toMatchObject({ status: 'paused', enabled: true, sync_pause: failed.body.message, sync_retry: null });
    const status = await client.get('/broker-sync/status').expect(200);
    expect(status.body.items[0].status).toContain('token expired');
    const history = await client.get('/broker-accounts/' + id + '/sync-history').expect(200);
    expect(history.body.runs[0]).toMatchObject({ ok: false, error: failed.body.message });
    const future = new Date('2099-01-01');
    expect(dueBrokerSyncs(future)).toEqual([]);
    const [paused] = dueBrokerSyncs(future, true);
    expect(paused).toMatchObject({ paused: 'expired', full: true });
    queueFullBrokerSync(userId, id, paused.binding);
    await change(other, 'changed-unrelated');
    await change(access, 'test-expired');
    await client.patch('/broker-accounts/' + id).send({ label: 'Renamed' }).expect(200);
    await retryBrokerSyncs(future);
    expect(fetch).toHaveBeenCalledOnce();
    expect((await loadInvestor(userId)).state.cash).toEqual(state.cash);
    expect(await settings()).toMatchObject({ status: 'paused', sync_retry: null });
    const beforeRotation = await repository.source(userId);
    await change(access, 'test-invalid');
    expect((await repository.source(userId)).fingerprint).toBe(beforeRotation.fingerprint);
    expect(await settings()).toMatchObject({ status: 'retrying' });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await retryBrokerSyncs(future);
    await retryBrokerSyncs(future);
    log.mockRestore();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1][0].token).toBe('test-invalid');
    expect(await settings()).toMatchObject({ status: 'paused', sync_pause: expect.stringContaining('rejected') });
    const dir = join(process.env.UTARUS_DATA_ROOT!, 'broker-sync-retries');
    const records = readdirSync(dir).map(name => readFileSync(join(dir, name), 'utf8'));
    expect(JSON.stringify([records, await settings(), failed.body, status.body, vi.mocked(publishBrokerSyncFailure).mock.calls]))
      .not.toMatch(/test-expired|test-invalid/);
    await change(access, 'test-replaced');
    await retryBrokerSyncs(future);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch.mock.calls[2][0].token).toBe('test-replaced');
    expect(fetch.mock.calls[2][1]?.history?.mode).toBe('full');
    expect(await settings()).toMatchObject({ status: 'verified', sync_retry: null });
    expect(dueBrokerSyncs(future, true)).toEqual([]);
    expect((await loadInvestor(userId)).state.cash).toEqual(expect.arrayContaining(state.cash!));
  } finally {
    vi.restoreAllMocks();
    await pool.end();
  }
});
