import { buildLivePositions } from '../src/report/dashboard-model.js';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { getBrokerAdapter } from '../src/brokers/adapter.js';
import { getBrokerConnector } from '../src/brokers/catalog.js';
import { BrokerParseError } from '../src/brokers/errors.js';
import { fetchMooMooAuthorizedAccounts, fetchMooMooRawBundle } from '../src/moomoo/moomoo-client.js';
import { looksLikeOptionCode, mapMooMooBundleToStatement, mapMooMooMarginMetrics } from '../src/moomoo/moomoo-map.js';
import { moomooSignContent, parseSignAlg, signMooMooRequest } from '../src/moomoo/moomoo-sign.js';
import type { MooMooEnvelope, MooMooRawBundle } from '../src/moomoo/moomoo-types.js';
import { sourceReconConnector } from '../src/recon/index.js';
import type { InvestorState } from '../src/state/portfolio-state.js';
import { assertBrokerStatement } from '../src/brokers/statement.js';

const FIX = join(process.cwd(), 'tests/fixtures/moomoo');
const ED = readFileSync(join(FIX, 'ed25519-private.pem'), 'utf8');
const AUTHORIZED = JSON.parse(readFileSync(join(FIX, 'authorized.json'), 'utf8')) as MooMooEnvelope;
const FUNDS = JSON.parse(readFileSync(join(FIX, 'funds.json'), 'utf8')) as MooMooEnvelope;
const POSITIONS = JSON.parse(readFileSync(join(FIX, 'positions.json'), 'utf8')) as MooMooEnvelope;

describe('MooMoo signing', () => {
  it('pins the official 5-field signing string (empty body_part + trailing newline)', () => {
    expect(
      moomooSignContent({
        timestampMs: '1782357937000',
        method: 'GET',
        path: '/api/v1.0/quote/trading-days',
        query: 'market=HK&start=2025-12-22&end=2025-12-26',
        body: undefined,
      }),
    ).toBe(
      '1782357937000\nGET\n/api/v1.0/quote/trading-days\nmarket=HK&start=2025-12-22&end=2025-12-26\n',
    );
  });

  it('Ed25519-signs the string and defaults sign_alg', () => {
    expect(parseSignAlg(undefined)).toBe('Ed25519');
    const content = moomooSignContent({
      timestampMs: '1782357937000',
      method: 'GET',
      path: '/api/v1.0/accounts/authorized_trd_accs',
      query: '',
      body: undefined,
    });
    const sig = signMooMooRequest(content, ED, 'Ed25519');
    expect(sig.length).toBeGreaterThan(40);
    expect(() => Buffer.from(sig, 'base64')).not.toThrow();
  });
});

function bundle(over: Partial<MooMooRawBundle> = {}): MooMooRawBundle {
  return {
    schema: 'invage.moomoo.raw.v1',
    fetched_at: '2026-09-17T02:15:00.000Z',
    acc_id: '281756420273981734',
    authorized: AUTHORIZED,
    funds: FUNDS,
    positions: POSITIONS,
    ...over,
  };
}

describe('MooMoo mapping', () => {
  it.each([
    ['2200','140.18','937882','625997.05',141.766],
    ['22300','13.33','216756','-79344',13.278],
    ['10','-3','100','0',10],
    ['10','-3','0','20',-2],
    ['10','-3',undefined,'20',-3],
    ['10','0','50',undefined,0],
  ] as const)('derives long stock cost from matching market value %s shares at %s, value %s, unrealized %s',
    (qty, cost_price, market_val, unrealized_pl, expected) => {
      const channel = 'custody';
      const row = { code:'US.TEST', position_side:'LONG', currency:'USD', nominal_price:'50',
        qty, cost_price, market_val, unrealized_pl, pl_val:'17' };
      const snapshot = bundle({ positions:{ s:'ok', d:[row] } });
      const lot = mapMooMooBundleToStatement(snapshot, channel, false).lots[0];
      const portfolio = { 'TEST@custody': { ...lot.holding, currency:lot.currency } };
      const account = { broker_id:'moomoo', account_id:snapshot.acc_id, channel, enabled:true,
        label:'Local', source_id:'source', config:{} };
      const live = (broker_id:string) => buildLivePositions(portfolio, {}, undefined, null, null, undefined,
        { reportingCurrency:'SGD', fxRates:{ USD:1.25 } },
        { stockCostSources:{ broker_connections:{ test:{ ...account, broker_id } } } });
      const view = live('moomoo');
      const stock = view.positions[0];
      expect(stock.avgCost).toBeCloseTo(expected, 3);
      expect(stock.brokerValues?.avg_price).toBe(Number(cost_price));
      expect(lot.holding.avg_price).toBe(Number(cost_price));
      expect(live('futubull').positions[0].avgCost).toBe(Number(cost_price));
      if (market_val !== undefined && unrealized_pl !== undefined) {
        expect(stock.stockCostSource).toBe('moomoo.unrealized');
        expect(view.equityCost).toBe((Number(market_val) - Number(unrealized_pl)) * 1.25);
        expect(view.totalPL).toBe(Number(unrealized_pl) * 1.25);
      } else expect(stock.stockCostSource).toBeUndefined();
    });

  it.each([['44305.2827','49580.2164',-5274.9337],['60000','49580.2164',10419.7836],['100','100',0],['-100','100',-200]])(
    'calculates a signed cushion from the same broker funds response: %s - %s', (total_assets,maintenance_margin,expected) => {
      const metrics=mapMooMooMarginMetrics({currency:'USD',total_assets,maintenance_margin},'2026-10-26')!;
      expect(metrics.excess_liquidity).toBeCloseTo(expected,8);
      expect(metrics.excess_liquidity_basis).toBe('broker_net_assets_minus_maintenance');
      const statement=mapMooMooBundleToStatement(bundle({funds:{s:'ok',d:{currency:'USD',total_assets,maintenance_margin,us_cash:'1'}}}),'moomoo');
      expect(assertBrokerStatement(statement).metrics).toEqual({...metrics,as_of:'2026-09-17',source_as_of:bundle().fetched_at});
    });
  it.each([
    {total_assets:'100',maintenance_margin:'10'},
    {currency:'$',total_assets:'100',maintenance_margin:'10'},
    {currency:'USD',total_assets:'',maintenance_margin:'10'},
    {currency:'USD',total_assets:'Infinity',maintenance_margin:'10'},
    {currency:'USD',total_assets:'100',maintenance_margin:'NaN'},
    {currency:'USD',cash:'100',market_val:'100',securities_assets:'100',power:'100',available_funds:'100',maintenance_margin:'10'},
  ])('does not invent margin capacity from missing or different inputs: %j', fields => {
    expect(mapMooMooMarginMetrics(fields,'2026-10-26')?.excess_liquidity).toBeUndefined();
  });

  it('retains account fund assets without inventing lots, cash or a cost basis', () => {
    const original = mapMooMooBundleToStatement(bundle(), 'moomoo');
    const stmt = assertBrokerStatement(mapMooMooBundleToStatement(bundle({
      funds: { s: 'ok', d: { ...(FUNDS.d as object), funds_assets: '1198.1600', currency: 'USD' } },
    }), 'moomoo'));
    expect(stmt.metrics?.fund_assets).toBe(1198.16);
    expect(stmt.cash).toEqual(original.cash);
    expect(stmt.lots).toEqual(original.lots);
    expect(stmt.skipped.some(row => row.reason.includes('fund lot count, units and cost basis are unavailable'))).toBe(true);
  });

  it('supports a fund-only account total in the reported display currency', () => {
    const stmt = assertBrokerStatement(mapMooMooBundleToStatement(bundle({
      funds: { s: 'ok', d: { funds_assets: '1600', currency: 'SGD', sg_cash: '0' } },
      positions: { s: 'ok', d: [] },
    }), 'moomoo'));
    expect(stmt.metrics).toEqual({ as_of: '2026-09-17', source_as_of: bundle().fetched_at, currency: 'SGD', fund_assets: 1600 });
    expect(stmt.lots).toEqual([]);
    expect(stmt.cash).toEqual([{ currency: 'SGD', amount: 0 }]);
  });

  it('distinguishes unreported fund assets from an explicit zero', () => {
    const stmt = mapMooMooBundleToStatement(bundle({
      funds: { s: 'ok', d: { us_cash: '0', funds_assets: '0.00', currency: 'USD' } },
    }), 'moomoo');
    expect(assertBrokerStatement(stmt).metrics?.fund_assets).toBe(0);
    expect(stmt.skipped.some(row => row.reason.includes('Fund assets'))).toBe(false);
    expect(mapMooMooBundleToStatement(bundle({ funds: { s: 'ok', d: { us_cash: '0' } } }), 'moomoo').metrics).toBeUndefined();
  });

  it.each([
    { funds_assets: 'NaN', currency: 'USD' },
    { funds_assets: '1198.16' },
    { funds_assets: '1198.16', currency: '$' },
  ])('reports invalid fund totals without corrupting other imports: %j', fields => {
    const stmt = mapMooMooBundleToStatement(bundle({ funds: { s: 'ok', d: { us_cash: '1', ...fields } } }), 'moomoo');
    expect(stmt.metrics?.fund_assets).toBeUndefined();
    expect(stmt.skipped.some(row => row.reason.includes('invalid amount or missing display currency'))).toBe(true);
    expect(stmt.cash).toEqual([{ currency: 'USD', amount: 1 }]);
    expect(stmt.lots.length).toBeGreaterThan(0);
  });

  it('books per-ISO cash (preserve debit balances and zeros) and long equities', () => {
    const stmt = mapMooMooBundleToStatement(bundle(), 'moomoo');
    expect(stmt.account_id).toBe('281756420273981734');
    expect(stmt.as_of).toBe('2026-09-17');
    expect(stmt.cash).toEqual([
      { currency: 'USD', amount: 7000 },
      { currency: 'HKD', amount: 0 },
      { currency: 'CNH', amount: -1 },
      { currency: 'JPY', amount: 0 },
      { currency: 'SGD', amount: 0 },
      { currency: 'KRW', amount: 0 },
    ]);
    expect(stmt.skipped.some((s) => s.currency === 'CNH')).toBe(false);
    expect(stmt.lots.map((l) => l.ticker)).toEqual(['AAPL', '0700.HK', 'TSLA', '0700.HK-C-390-20260629-L']);
    const opt = stmt.lots[3]?.holding;
    expect(opt?.instrument).toBe('option');
    expect(opt?.option).toMatchObject({
      right: 'call',
      side: 'long',
      strike: 390,
      expiry: '2026-06-29',
      multiplier: 100,
      underlying: '0700.HK',
      settlement: 'physical',
      mark: 250,
    });
    expect(opt?.avg_price).toBe(200);
    expect(stmt.skipped.some((s) => s.symbol === 'US.TSLA')).toBe(false);
    expect(stmt.lots.find(l=>l.ticker==='TSLA')?.holding.units).toBe(-10);
    expect(stmt.skipped.some((s) => s.reason === 'option code not mapped')).toBe(false);
    expect(stmt.metrics?.buying_power).toBe(12500);
    expect(stmt.metrics?.currency).toBe('USD');
  });

  it('detects option codes without treating HK.00700 as an option', () => {
    expect(looksLikeOptionCode('TCH260629C390000')).toBe(true);
    expect(looksLikeOptionCode('00700')).toBe(false);
    expect(looksLikeOptionCode('AAPL')).toBe(false);
  });

  it('rejects current option rows without verified size so existing holdings cannot be removed', () => {
    expect(() => mapMooMooBundleToStatement(bundle({ positions:{s:'ok',d:[{
      position_side:'LONG',code:'HK.TCH260629C390000',qty:'1',currency:'HKD',cost_price:'2',cost_price_valid:true,
    }] } }), 'moomoo')).toThrow(/current option contract metadata unavailable/);
  });

  it('maps real Cloud option rows using exact-code metadata and scaled strikes', () => {
    const stmt = mapMooMooBundleToStatement(bundle({
      positions: { s: 'ok', d: [{ code: 'US.PATH270319P15000', position_side: 'SHORT',
        qty: '-2', currency: 'USD', nominal_price: '0.1442', cost_price: '4.410',
        cost_price_valid: true, market_val: '-28.84' }] },
      option_basicinfo: [{ code: 'US.PATH270319P15000', stock_type: 'DRVT',
        contract_size: 100, lot_size: 100, stock_owner: 'US.PATH' }],
    }), 'moomoo');
    expect(stmt.skipped.filter(s => s.kind === 'position')).toEqual([]);
    expect(stmt.lots[0]?.ticker).toBe('PATH-P-15-20270319-S');
    expect(stmt.lots[0]?.holding).toMatchObject({ units: 2, avg_price: 441,
      option: { strike: 15, multiplier: 100, mark: 14.42, underlying: 'PATH', side: 'short' } });
  });

  it.each([
    [{ code: 'US.OTHER270319P15000', stock_type: 'DRVT', contract_size: 100 }],
    [{ code: 'US.PATH270319P15000', stock_type: 'STOCK', contract_size: 100 }],
    [{ code: 'US.PATH270319P15000', stock_type: 'DRVT', contract_size: 100 },
      { code: 'US.PATH270319P15000', stock_type: 'DRVT', contract_size: 10 }],
  ])('never guesses a multiplier from missing, wrong, or ambiguous metadata (%j)', (...profiles) => {
    expect(() => mapMooMooBundleToStatement(bundle({
      positions: { s: 'ok', d: [{ code: 'US.PATH270319P15000', qty: '1', currency: 'USD',
        nominal_price: '1', cost_price: '2', cost_price_valid: true }] },
      option_basicinfo: profiles,
    }), 'moomoo')).toThrow();
  });

  it('rejects contradictory current and static contract sizes before applying a snapshot', () => {
    expect(() => mapMooMooBundleToStatement(bundle({
      positions: { s: 'ok', d: [{ code: 'US.PATH1270319P15000', qty: '1', currency: 'USD',
        nominal_price: '1', cost_price: '2', cost_price_valid: true,
        contract_size: 10, lot_size: 100, stock_owner: 'US.PATH' }] },
      option_basicinfo: [{ code: 'US.PATH1270319P15000', stock_type: 'DRVT', contract_size: 100 }],
    }), 'moomoo')).toThrow(/Conflicting exact-contract metadata/);
  });

  it('imports short option lots', () => {
    const stmt = mapMooMooBundleToStatement(
      bundle({
        positions: {
          s: 'ok',
          d: [
            {
              position_side: 'SHORT',
              code: 'US.AAPL250117P00150000',
              qty: '-2',
              currency: 'USD',
              cost_price: '3.10',
              cost_price_valid: true,
              nominal_price: '2.50',
              stock_type: 'DRVT',
              stock_owner: 'US.AAPL',
              option_type: 'PUT',
              strike_time: '2025-01-17',
              strike_price: '150',
              lot_size: 100,
            },
          ],
        },
      }),
      'moomoo',
    );
    expect(stmt.lots.map((l) => l.ticker)).toEqual(['AAPL-P-150-20250117-S']);
    expect(stmt.lots[0]?.holding.option?.side).toBe('short');
    expect(stmt.lots[0]?.holding.units).toBe(2);
    expect(stmt.lots[0]?.holding.avg_price).toBe(310);
    expect(stmt.lots[0]?.holding.option?.mark).toBe(250);
  });
});

describe('MooMoo fetchRaw', () => {
  function mockFetch(envelopes: Record<string, unknown>, opts?: { skewOnce?: boolean }): typeof fetch {
    let skewed = false;
    return async (url) => {
      const href = String(url);
      expect(href).toMatch(/^https:\/\/webapi\.moomoo\.com\//);
      if (href.endsWith('/api/v1.0/server-time')) {
        return Response.json({ server_time_ms: '1782971427455' });
      }
      if (opts?.skewOnce && !skewed && href.includes('authorized_trd_accs')) {
        skewed = true;
        return Response.json({ s: 'error', errcode: -12006, errmsg: 'clock skew' });
      }
      if (href.includes('authorized_trd_accs')) return Response.json(envelopes.authorized);
      if (href.includes('/funds')) {
        expect(href).toContain('currency=USD');
        return Response.json(envelopes.funds);
      }
      if (href.includes('/positions')) return Response.json(envelopes.positions);
      if (href.includes('/fills_history')) return Response.json(envelopes.history ?? { s: 'ok', d: { order_fills: [], completed: true, page_flag: '' } });
      if (href.includes('/orders_history')) return Response.json({ s:'ok', d:{ orders:[],completed:true,page_flag:'' } });
      throw new Error(`unexpected ${href}`);
    };
  }

  it('uses the unique authorized acc_id and requires funds?currency=USD', async () => {
    const raw = await fetchMooMooRawBundle(
      { app_key: 'ak', private_key: ED, sign_alg: 'Ed25519' },
      { fetchImpl: mockFetch({ authorized: AUTHORIZED, funds: FUNDS, positions: POSITIONS }) },
    );
    expect(raw.acc_id).toBe('281756420273981734');
    expect(raw.schema).toBe('invage.moomoo.raw.v1');
  });

  it('fetches and signs read-only metadata for options missing size, preserving raw positions', async () => {
    const positions = { s: 'ok', d: [
      { code: 'US.PATH270319P15000', qty: '-1', currency: 'USD', cost_price: '2',
        cost_price_valid: true, nominal_price: '1' },
      { code: 'US.PATH270319P15000', qty: '-2' },
      { code: 'US.AAPL', qty: '1' },
    ] };
    const metadata = [{ code: 'US.PATH270319P15000', stock_type: 'DRVT',
      contract_size: 100, stock_owner: 'US.PATH' }];
    let requests = 0;
    const raw = await fetchMooMooRawBundle({ app_key: 'ak', private_key: ED, sign_alg: 'Ed25519' },
      { fetchImpl: async (url, init) => {
        if (String(url).endsWith('/quote/stock-basicinfo')) {
          requests++;
          expect(init?.method).toBe('POST');
          expect(init?.body).toBe(JSON.stringify({ code_list: ['US.PATH270319P15000'] }));
          const headers = new Headers(init?.headers);
          expect(headers.get('Content-Type')).toBe('application/json');
          expect(headers.get('Authorization')).toBe(signMooMooRequest(moomooSignContent({
            timestampMs: headers.get('X-Timestamp')!, method: 'POST',
            path: '/api/v1.0/quote/stock-basicinfo', query: '', body: String(init?.body),
          }), ED, 'Ed25519'));
          return Response.json({ ret_code: 0, data: { basic_list: metadata } });
        }
        return mockFetch({ authorized: AUTHORIZED, funds: FUNDS, positions })(url, init);
      } });
    expect(requests).toBe(1);
    expect(raw.positions).toEqual(positions);
    expect(raw.option_basicinfo).toEqual(metadata);
  });

  it('splits metadata requests at the documented 400-code limit', async () => {
    const positions = { s: 'ok', d: Array.from({ length: 401 }, (_, i) =>
      ({ code: `US.TEST${i}270319P15000` })) };
    const sizes: number[] = [];
    await fetchMooMooRawBundle({ app_key: 'ak', private_key: ED, sign_alg: 'Ed25519' },
      { fetchImpl: async (url, init) => {
        if (String(url).endsWith('/quote/stock-basicinfo')) {
          const codes = JSON.parse(String(init?.body)).code_list as string[];
          sizes.push(codes.length);
          return Response.json({ ret_code: 0, data: { basic_list: codes.map(code =>
            ({ code, stock_type: 'DRVT', contract_size: 100 })) } });
        }
        return mockFetch({ authorized: AUTHORIZED, funds: FUNDS, positions })(url, init);
      } });
    expect(sizes).toEqual([400, 1]);
  });

  it('re-signs the metadata POST body once on clock skew', async () => {
    let attempts = 0;
    const raw = await fetchMooMooRawBundle({ app_key: 'ak', private_key: ED, sign_alg: 'Ed25519' },
      { fetchImpl: async (url, init) => {
        if (String(url).endsWith('/quote/stock-basicinfo')) {
          if (++attempts === 1) return Response.json({ s: 'error', errcode: -12006 });
          expect(new Headers(init?.headers).get('X-Timestamp')).toBe('1782971427455');
          expect(JSON.parse(String(init?.body))).toEqual({ code_list: ['US.PATH270319P15000'] });
          return Response.json({ ret_code: 0, data: { basic_list: [
            { code: 'US.PATH270319P15000', stock_type: 'DRVT', contract_size: 100 },
          ] } });
        }
        return mockFetch({ authorized: AUTHORIZED, funds: FUNDS,
          positions: { s: 'ok', d: [{ code: 'US.PATH270319P15000' }] } })(url, init);
      } });
    expect(attempts).toBe(2);
    expect(raw.option_basicinfo).toHaveLength(1);
  });

  it.each([
    { ret_code: -7, ret_msg: 'invalid_symbol' },
    { s: 'error', errcode: -1200 },
    { ret_code: 0, data: {} },
    new Response('',{status:403}),
  ])('fails before applying a snapshot when metadata cannot be fetched (%j)', async response => {
    await expect((async () => {
      const raw = await fetchMooMooRawBundle({ app_key: 'ak', private_key: ED, sign_alg: 'Ed25519' },
      { fetchImpl: async (url, init) => String(url).endsWith('/quote/stock-basicinfo')
        ? response instanceof Response ? response.clone() : Response.json(response)
        : mockFetch({ authorized: AUTHORIZED, funds: FUNDS,
          positions: { s: 'ok', d: [{ code: 'US.PATH270319P15000',qty:'1',currency:'USD',nominal_price:'1',cost_price:'2',cost_price_valid:true }] } })(url, init) },
    );
      mapMooMooBundleToStatement(raw,'moomoo');
    })()).rejects.toThrow(/contract metadata unavailable/);
  });

  it('preserves numeric uint64 account IDs from the wire through account selection and request URLs', async () => {
    const id = '283726802396297711';
    const urls: string[] = [];
    const raw = await fetchMooMooRawBundle(
      { app_key: 'ak', private_key: ED, sign_alg: 'Ed25519', acc_id: id },
      { fetchImpl: async (url) => {
        const href = String(url);
        urls.push(href);
        if (href.includes('authorized_trd_accs')) {
          return new Response('{"s":"ok","d":{"accounts":[{"account_id":283726802396297711},{"account_id":283726798101330415}]}}');
        }
        if (href.includes('/funds')) return Response.json(FUNDS);
        if (href.includes('/fills_history')) return Response.json({ s: 'ok', d: { order_fills: [], completed: true } });
        if (href.includes('/orders_history')) return Response.json({ s:'ok',d:{orders:[],completed:true} });
        return Response.json(POSITIONS);
      } },
    );
    expect(raw.acc_id).toBe(id);
    expect(raw.authorized.d).toEqual({ accounts: [{ account_id: id }, { account_id: '283726798101330415' }] });
    expect(urls.slice(1).filter(url => !url.includes('/fills_history') && !url.includes('/orders_history'))).toEqual([
      `https://webapi.moomoo.com/api/v1.0/accounts/${id}/funds?currency=USD`,
      `https://webapi.moomoo.com/api/v1.0/accounts/${id}/positions`,
      `https://webapi.moomoo.com/api/v1.0/accounts/${id}/fund_positions`,
      expect.stringMatching(new RegExp(`^https://webapi[.]moomoo[.]com/api/v1[.]0/accounts/${id}/cash_logs[?]begin_time=1&end_time=[0-9]+&page_size=20$`)),
      `https://webapi.moomoo.com/api/v1.0/accounts/${id}/funds?currency=USD`,
    ]);
    expect(raw.funds).toEqual(FUNDS);
  });

  it('discovers account choices with exact IDs and only masked card endings', async () => {
    const accounts = await fetchMooMooAuthorizedAccounts(
      { app_key: 'ak', private_key: ED, sign_alg: 'Ed25519' },
      { fetchImpl: async () => new Response('{"s":"ok","d":{"accounts":[{"account_id":283726802396297711,"security_firm":"FUTUSG","univs_account_card_number":"1008200166158766","account_card_number":"1001100321501181"},{"account_id":283726798101330415,"security_firm":"FUTUSG","univs_account_card_number":"1008200166158766","account_card_number":"1001100521937583"}]}}') },
    );
    expect(accounts).toEqual([
      { account_id: '283726802396297711', security_firm: 'FUTUSG', card_last4: '8766', trading_card_last4: '1181' },
      { account_id: '283726798101330415', security_firm: 'FUTUSG', card_last4: '8766', trading_card_last4: '7583' },
    ]);
    expect(JSON.stringify(accounts)).not.toContain('1008200166158766');
  });

  it('fails when multiple accounts and acc_id is omitted', async () => {
    const two = {
      s: 'ok',
      d: {
        accounts: [
          { account_id: '1', security_firm: 'FUTUSG' },
          { account_id: '2', security_firm: 'FUTUSG' },
        ],
      },
    };
    await expect(
      fetchMooMooRawBundle(
        { app_key: 'ak', private_key: ED, sign_alg: 'Ed25519' },
        { fetchImpl: mockFetch({ authorized: two, funds: FUNDS, positions: POSITIONS }) },
      ),
    ).rejects.toThrow(/select one of the discovered accounts/);
    await expect(
      fetchMooMooRawBundle(
        { app_key: 'ak', private_key: ED, sign_alg: 'Ed25519' },
        { fetchImpl: mockFetch({ authorized: two, funds: FUNDS, positions: POSITIONS }) },
      ),
    ).rejects.toThrow(/Authorized account_id values: 1 \(FUTUSG\); 2 \(FUTUSG\)/);
  });

  it('names the real account_id when the pasted id is not authorized', async () => {
    await expect(
      fetchMooMooRawBundle(
        { app_key: 'ak', private_key: ED, sign_alg: 'Ed25519', acc_id: '102152687' },
        { fetchImpl: mockFetch({ authorized: AUTHORIZED, funds: FUNDS, positions: POSITIONS }) },
      ),
    ).rejects.toThrow(
      /102152687 is not in the authorized trading accounts list\. Authorized account_id values: 281756420273981734 \(FUTUSG, card ••3256\)/,
    );
  });

  it('retries once on clock skew -12006', async () => {
    const raw = await fetchMooMooRawBundle(
      { app_key: 'ak', private_key: ED, sign_alg: 'Ed25519' },
      {
        fetchImpl: mockFetch(
          { authorized: AUTHORIZED, funds: FUNDS, positions: POSITIONS },
          { skewOnce: true },
        ),
      },
    );
    expect(raw.acc_id).toBe('281756420273981734');
  });

  it('throws BrokerParseError on bad schema', () => {
    expect(() =>
      mapMooMooBundleToStatement({ ...bundle(), schema: 'nope' } as MooMooRawBundle, 'moomoo'),
    ).toThrow(BrokerParseError);
  });
});

describe('adapter + catalog', () => {
  it('registers moomoo without csv_tables', () => {
    const moomoo = getBrokerConnector('moomoo');
    expect(moomoo.displayName).toBe('MooMoo');
    const steps = (moomoo.helpSteps ?? []).join('\n');
    expect(steps).toMatch(/Find accounts, select the intended account/);
    expect(steps).toMatch(/click Add account/);
    expect(moomoo.credentialFields.find((f) => f.id === 'acc_id')?.help).toContain('Find accounts');
    expect(readFileSync(join(process.cwd(), 'webui/brokers/guide/index.html'), 'utf8')).toMatch(
      /discovers authorized accounts automatically/,
    );
    expect(getBrokerAdapter('moomoo').usesCsvTables).toBe(false);
    expect(getBrokerAdapter('tiger').usesCsvTables).toBe(false);
    expect(getBrokerAdapter('ibkr').usesCsvTables).toBe(true);
  });

  it('src/moomoo has no trade method names', () => {
    const dir = join(process.cwd(), 'src/moomoo');
    const blob = readdirSync(dir)
      .map((f) => readFileSync(join(dir, f), 'utf8'))
      .join('\n');
    expect(blob).not.toMatch(/place_order|unlock_trade|trade:write/);
  });
});

describe('jude_futu recon copy', () => {
  it('does not treat jude_futu as the moomoo connector', async () => {
    const state: InvestorState = {
      user: { id: 'u1', slug: 'alice', created_at: '2026-01-01' },
      profile: { display_name: 'Alice', contact_email: 'a@example.com' },
      log: [],
      recon: {
        as_of: '2026-09-17',
        status: 'in_progress',
        current_channel: 'jude_futu',
        sleeves: [{ channel: 'jude_futu', status: 'pending' }],
      },
    };
    await expect(sourceReconConnector(state, 'jude_futu')).rejects.toThrow(/never reads jude_futu/);
  });
});
