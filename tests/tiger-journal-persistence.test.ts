import { randomUUID } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import express from 'express';
import puppeteer from 'puppeteer-core';
import { expect, it, vi } from 'vitest';
import { createInvestorFixture, useTestDatabase } from './helpers/database.js';
import { tigerParentHistory } from './helpers/tiger-parent-history.js';
import { persistPortfolioFixture } from './helpers/portfolio-projection.js';
import { addBrokerSource, addBrokerAccount, syncBrokerAccount } from '../src/brokers/accounts.js';
import { brokerSyncBinding, brokerSyncRetry } from '../src/brokers/sync-retries.js';
import { HISTORY_PENDING_REASON } from '../src/brokers/statement.js';
import { migrateBooks } from '../src/books/index.js';
import { loadInvestor, saveInvestor } from '../src/state/investor-store.js';
import { createDashboardApiRouter } from '../src/webapp/dashboard-api.js';

vi.mock('../src/brokers/sync-notification.js', async original => ({
  ...await original<object>(), publishBrokerSyncSuccess: vi.fn(), publishBrokerSyncFailure: vi.fn(),
}));
await useTestDatabase({ books: true });

it('full sync clears the pending result and serves the saved option journal despite a missing stock order', async () => {
  await migrateBooks();
  const user = randomUUID();
  await createInvestorFixture({ user: { id: user, created_at: '2026-01-01', auth_token: randomUUID() },
    profile: { display_name: 'History test', contact_email: 'history@test.local' }, log: [] });
  const snapshot = await loadInvestor(user);
  const source = addBrokerSource(snapshot.state, 'tiger', { tiger_id: 'test', license: 'TBSG',
    private_key: readFileSync('tests/fixtures/tiger/test-private.pem', 'utf8') });
  const fixture = tigerParentHistory(() => Response.json({ code: 1200, data: null }));
  const id = addBrokerAccount(snapshot.state, { source_id: source, account_id: fixture.bundle.account, label: 'Test', config: {} });
  const conn = snapshot.state.broker_connections![id];
  conn.last_sync = { at: fixture.bundle.fetched_at, as_of: fixture.bundle.fetched_at.slice(0, 10), ok: true,
    account_id: fixture.bundle.account, not_imported: [HISTORY_PENDING_REASON] };
  await saveInvestor(snapshot);
  const { applied } = await syncBrokerAccount(await loadInvestor(user), id, { kind: 'http', fetch: fixture.fetch }, 'manual', true);
  expect(applied.skipped).toEqual([]);
  const { state } = await loadInvestor(user);
  expect(state.log.some(entry => entry.action === 'broker_history_deferred')).toBe(false);
  expect(state.broker_connections![id].last_sync?.not_imported).toBeUndefined();
  expect(brokerSyncRetry(user, id, brokerSyncBinding(conn))).toBeNull();
  const history = state.broker_history![conn.channel];
  expect(history.sync).toMatchObject({ mode: 'full', status: 'partial', historical_imported: true });
  expect(history.orders).toHaveLength(1);
  expect(history.executions).toHaveLength(3);
  expect(state.option_executions).toMatchObject([{ execution_id: 'sell', channel: conn.channel }]);
  expect(JSON.parse(readFileSync(applied.archivePath!, 'utf8')).history.transactions).toHaveLength(3);

  await persistPortfolioFixture(state);
  const app = express();
  app.use('/api/domain/invage', (req, _res, next) => { Object.assign(req, { user: { userId: user } }); next(); }, createDashboardApiRouter());
  app.use(express.static('webui'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No local test port');
    const origin = 'http://127.0.0.1:' + address.port;
    const response = await fetch(origin + '/api/domain/invage/trades');
    expect(response.status).toBe(200);
    expect((await response.json()).executions).toMatchObject([{ execution_id: 'sell' }]);
    const executablePath = process.env.CHROME_BINARY || '/usr/bin/chromium';
    if (existsSync(executablePath)) {
      const browser = await puppeteer.launch({ executablePath, headless: true, args: ['--no-sandbox'] });
      try {
        const page = await browser.newPage();
        await page.setRequestInterception(true);
        page.on('request', r => r.url().startsWith(origin + '/') ? r.continue() : r.abort());
        await page.goto(origin + '/trades/v2.html');
        await page.waitForSelector('#refresh:enabled');
        expect(await page.$$('[data-row]')).toHaveLength(1);
        expect(await page.$eval('#journalTable', node => node.textContent)).toContain('AAPL');
      } finally { await browser.close(); }
    }
  } finally { server.close(); }
}, 30000);
