import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { syncPauseReason } from '../src/brokers/sync-pause.js';
import { BrokerHttpError } from '../src/brokers/errors.js';
import { FlexHttpError } from '../src/ibkr/flex-client.js';
import { getBrokerAdapter } from '../src/brokers/adapter.js';

it('uses protocol-specific evidence even with ambiguous or misleading text', () => {
  expect(syncPauseReason('ibkr', new FlexHttpError('1012', ''))).toBe('expired');
  expect(syncPauseReason('ibkr', new FlexHttpError('1014', ''))).toBe('query');
  expect(syncPauseReason('webull', new BrokerHttpError('', 'ACCOUNT_ACCESS_DENIED'))).toBe('access');
  for (const error of [new Error('token expired'), new FlexHttpError('1018', 'rate limit'),
    new FlexHttpError('1019', 'pending'), new FlexHttpError('1003', 'unavailable'), new Error('timeout')]) {
    expect(syncPauseReason('ibkr', error)).toBeUndefined();
  }
  for (const code of ['401', '429', '503', '-12006', '-12011', '2400', 'INVALID_TOKEN']) {
    expect(syncPauseReason('moomoo', new BrokerHttpError('token expired', code))).toBeUndefined();
  }
});

it.each(['moomoo', 'futubull', 'tiger', 'webull'])('stops on an explicit %s token rejection at the first account request', async broker => {
  const credentials = broker === 'webull' ? { app_key: 'fake', app_secret: 'fixture', region: 'sg' }
    : broker === 'tiger' ? { account: '1234567', tiger_id: 'fixture', license: 'TBHK', token: 'test',
        private_key: readFileSync('tests/fixtures/tiger/test-private.pem', 'utf8') }
    : { app_key: 'fake', private_key: readFileSync('tests/fixtures/moomoo/ed25519-private.pem', 'utf8'), sign_alg: 'ED25519' };
  const accountRequest = vi.fn(() => broker === 'tiger' ? Response.json({ code: 2400, data: null })
    : Response.json(broker === 'webull' ? { error_code: 'INVALID_TOKEN' } : { errcode: -12102 }, { status: 401 }));
  const fetch: typeof globalThis.fetch = async url => new URL(String(url)).hostname === 'cg.play-analytics.com'
    ? Response.json([]) : accountRequest();
  const error = await getBrokerAdapter(broker).fetchRaw(credentials, { transport: { kind: 'http', fetch } }).catch(e => e);
  expect(syncPauseReason(broker, error)).toBe(['moomoo', 'futubull'].includes(broker) ? 'expired' : 'token');
  expect(accountRequest).toHaveBeenCalledOnce();
});
