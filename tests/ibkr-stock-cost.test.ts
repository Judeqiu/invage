import { expect, it } from 'vitest';
import { mapFlexHistory } from '../src/ibkr/flex-history.js';
import { mapFlexDocToStatement } from '../src/ibkr/flex-map.js';
import { parseFlexQueryXml } from '../src/ibkr/flex-parse.js';
import { buildDashboardModel, buildLivePositions } from '../src/report/dashboard-model.js';
import { buildPageProjections } from '../src/report/page-projections.js';
import type { StockCostSources } from '../src/report/stock-cost.js';
import type { DashboardPayload } from '../src/webapp/dashboard-data.js';

function fixture() {
  const channel = 'custody';
  const xml = `<FlexStatement accountId="sample" fromDate="20260101" toDate="20261208">
    <OpenPositions><OpenPosition accountId="sample" currency="USD" assetCategory="STK" symbol="MBLY" conid="stock"
      position="3000" multiplier="1" costBasisMoney="31153" markPrice="4.25" positionValue="12750" fifoPnlUnrealized="-18403"/></OpenPositions>
    <CashReport><CashReportCurrency currency="USD" endingCash="0"/></CashReport>
    <Trades>${['20260302','20260324','20260903'].map((day,i) => `<Trade accountId="sample" levelOfDetail="EXECUTION"
      assetCategory="STK" symbol="MBLY" conid="stock" tradeID="${i+1}" dateTime="${day};162000" currency="USD"
      buySell="BUY" quantity="1000" multiplier="1" tradePrice="15" proceeds="-15000" openCloseIndicator="O"
      ibCommissionCurrency="USD" ibCommission="0"/>`).join('')}
    <Trade levelOfDetail="EXECUTION" accountId="sample" assetCategory="OPT" underlyingSymbol="MBLY" putCall="P"
      conid="put" tradeID="4" dateTime="20260201;120000" currency="USD" quantity="-10" multiplier="100"
      expiry="20260515" strike="15" buySell="SELL" openCloseIndicator="O" proceeds="3000" tradePrice="3"
      ibCommissionCurrency="USD" ibCommission="-5"/></Trades></FlexStatement>`;
  const doc = parseFlexQueryXml(xml);
  const lot = mapFlexDocToStatement(doc, channel).lots[0];
  const portfolio = { 'MBLY@custody': { ...lot.holding, currency: lot.currency } };
  const history = mapFlexHistory([{ xml, from:doc.fromDate, through:doc.toDate }], 'sample', channel,
    { mode:'full', from:'2026-01-01T00:00:00Z', through:'2026-12-08T23:59:59Z' }, []);
  const sources: StockCostSources = {
    broker_connections: { account: { broker_id:'ibkr', channel, account_id:'sample', enabled:true,
      label:'Test', source_id:'access', config:{} } }, broker_history: { custody:history },
  };
  const live = (fx = 1) => buildLivePositions(portfolio, {}, undefined, null, null, undefined,
    { reportingCurrency:fx === 1 ? 'USD' : 'SGD', fxRates:{ USD:fx } }, { stockCostSources:sources });
  return { live, portfolio, history, holding:portfolio['MBLY@custody'] };
}

it('keeps the Flex snapshot and put journal intact while valuing assigned shares at their stock fills', () => {
  const { live, history, portfolio, holding } = fixture();
  const original = structuredClone({ history, portfolio });
  const view = live();
  expect(holding.avg_price).toBe(31153 / 3000);
  expect(view.positions[0]).toMatchObject({ avgCost:15, cost:45000, value:12750, pl:-32250,
    brokerValues:{ avg_price:holding.avg_price, unrealized_pl:-18403 }, stockCostSource:'ibkr.stockExecutions' });
  expect(view.byChannel[0]).toMatchObject({ equityCost:45000, totalPL:-32250 });
  const pages = buildPageProjections({ model:buildDashboardModel(view, []), generatedAt:'2026-12-08T00:00:00Z' } as DashboardPayload);
  for (const scope of ['all','custody']) expect(pages.positions[scope]).toMatchObject({
    stocks:[{ ticker:'MBLY', shares:3000, avgCost:15, cost:45000, pnl:-32250 }], totals:{ cost:45000, pnl:-32250 } });
  expect(live(1.25)).toMatchObject({ equityCost:56250, totalPL:-40312.5, positionsValue:15937.5 });
  expect({ history, portfolio }).toEqual(original);
});

it('resets at flat, orders simultaneous trades, ignores fees and later fills, and preserves average on sale', () => {
  const { history, live } = fixture();
  const base = history.executions.find(e => e.instrument === 'security')!;
  const fill = (id:string, quantity:string, price:string, side:'buy'|'sell'='buy') =>
    ({ ...base, id, quantity, price, side, effect:side === 'buy' ? 'open' as const : 'close' as const, fee_cash:'-1.25' });
  history.executions = [fill('12','2000','22'),fill('11','500','25','sell'),fill('10','500','10'),
    fill('9','1000','16'), fill('8','200','8','sell'),fill('7','200','9'),
    { ...fill('13','200','1'), executed_at:'2026-12-09T16:20:00' }];
  expect(live().positions[0]).toMatchObject({ avgCost:(14000 + 44000)/3000, cost:58000 });
});

it.each(['channel','account_id','native_symbol','currency','quantity','price'] as const)(
  'uses original Flex values when %s does not reconcile', field => {
    const { history, live } = fixture();
    const row = history.executions.find(e => e.instrument === 'security')!;
    if (field === 'price') row.price = null;
    else row[field] = field === 'quantity' ? '999' : 'different';
    expect(live().positions[0]).toMatchObject({ avgCost:31153/3000, cost:(31153/3000)*3000, pl:-18403 });
  });
