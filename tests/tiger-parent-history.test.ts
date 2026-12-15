import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { optionExecutionsFromHistory, planBrokerHistorySync } from '../src/brokers/history.js';
import { fetchTigerRawBundle } from '../src/tiger/tiger-client.js';
import { mapTigerBundleToStatement } from '../src/tiger/tiger-map.js';
import { tigerParentHistory } from './helpers/tiger-parent-history.js';

async function sync(fixture: ReturnType<typeof tigerParentHistory>) {
  const { bundle, fetch } = fixture;
  const raw = await fetchTigerRawBundle({ tiger_id: 'test', license: bundle.license, account: bundle.account,
    private_key: readFileSync('tests/fixtures/tiger/test-private.pem', 'utf8') }, {
    fetchImpl: fetch, gateway: bundle.gateway, history: planBrokerHistorySync(undefined, bundle.account, new Date(), true),
  });
  expect(raw.history_error).toBeUndefined();
  expect(raw.history?.fund_details?.complete).toBe(true);
  expect(fixture.lookups).toEqual([fixture.parentId]);
  return mapTigerBundleToStatement(raw, 'tiger').history!;
}

it.each([
  ['broker rejection', () => Response.json({ code: 1200, data: null })],
  ['network failure', () => { throw new Error('transport failed'); }],
  ['wrong account', (id: string) => Response.json({ code: 0, data: { id, account: 'other' } })],
  ['wrong order', () => Response.json({ code: 0, data: { items: [{ id: 'other', account: 'A' }] } })],
] as const)('keeps fills and marks missing parent metadata on %s', async (_, reply) => {
  const fixture = tigerParentHistory(reply);
  const history = await sync(fixture);
  expect(history.sync).toMatchObject({ status: 'partial', full_history_synced: false, historical_imported: true,
    gaps: [{ kind: 'orders', reference: fixture.parentId }] });
  expect(history.orders.map(row => row.id)).toEqual(['opt']);
  expect(history.executions).toHaveLength(3);
  expect(history.executions.filter(row => row.order_id === fixture.parentId)).toMatchObject([
    { id: 'buy-a', gross_cash: '-200', fee_cash: null }, { id: 'buy-b', gross_cash: '-200', fee_cash: null },
  ]);
  expect(optionExecutionsFromHistory(history)).toMatchObject([{ execution_id: 'sell', gross_premium: '300' }]);
});

it('honors the matching parent and its reported fees when Tiger supplies it', async () => {
  const fixture = tigerParentHistory(id => Response.json({ code: 0, data: { items: [{
    ...fixture.stock, id, account: fixture.bundle.account, status: 'Filled', orderType: 'LMT',
    openTime: fixture.time, filledQuantity: '2', commission: '1', gst: '0',
  }] } }));
  const history = await sync(fixture);
  expect(history.sync.gaps).toEqual([]);
  expect(history.orders).toHaveLength(2);
  expect(history.executions.filter(r => r.instrument === 'security').map(r => r.fee_cash))
    .toEqual(['-0.500000000000', '-0.500000000000']);
});
