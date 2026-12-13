import type { BrokerHistoryExecution } from '../brokers/history.js';
import { addDecimals, negateDecimal } from '../brokers/option-executions.js';
import type { Holding } from '../market/types.js';
import type { InvestorState } from '../state/portfolio-state.js';
import type { LivePosition } from './dashboard-model.js';

export type StockCostSources = Pick<InvestorState, 'broker_connections' | 'broker_history'>;

/** Replay share quantities exactly. A partial sale releases cost at the running
 * average. Fees and all option cash remain separate from stock purchase prices. */
function purchaseAverage(rows: BrokerHistoryExecution[], units: number, asOf: string) {
  let quantity = '0';
  let average: number | undefined;
  // Flex can post purchases and sales at the same second. Use the broker's
  // trade ID order for those fills, without converting large IDs to numbers.
  rows.sort((a, b) => a.executed_at.localeCompare(b.executed_at) || a.id.localeCompare(b.id, 'en', { numeric: true }));
  for (const row of rows) {
    if (row.executed_at.slice(0, 10) > asOf) break;
    const before = Number(quantity);
    const buy = row.side === 'buy';
    quantity = addDecimals(quantity, buy ? row.quantity : negateDecimal(row.quantity));
    const after = Number(quantity);
    if (after <= 0) {
      average = undefined;
    } else if (buy) {
      if (before <= 0) average = row.price === null ? undefined : Number(row.price);
      else if (average !== undefined && row.price !== null) {
        average = (before * average + Number(row.quantity) * Number(row.price)) / after;
      } else average = undefined;
    }
  }
  return Number(quantity) === units && Number.isFinite(average) ? average : undefined;
}

/** Apply the reporting basis to fresh native-currency rows before FX and
 * aggregation. Holdings, brokerValues and the execution journal stay original. */
export function applyStockCosts(positions: LivePosition[], portfolio: Record<string, Holding>, sources: StockCostSources) {
  const accounts = new Map(Object.values(sources.broker_connections ?? {}).flatMap(connection =>
    'broker_id' in connection ? [[connection.channel, connection] as const] : []));
  const stocks = new Map<string, Map<string, BrokerHistoryExecution[]>>();
  for (const [channel, account] of accounts) {
    const history = sources.broker_history?.[channel];
    if (account.broker_id !== 'ibkr' || !history || history.broker_id !== account.broker_id ||
        history.channel !== channel || history.account_id !== account.account_id) continue;
    const bySecurity = new Map<string, BrokerHistoryExecution[]>();
    for (const row of history.executions) {
      if (row.instrument !== 'security' || row.channel !== channel || row.account_id !== account.account_id ||
          row.broker_id !== account.broker_id) continue;
      const rows = bySecurity.get(row.native_symbol) ?? [];
      rows.push(row);
      bySecurity.set(row.native_symbol, rows);
    }
    stocks.set(channel, bySecurity);
  }
  for (const position of positions) {
    const { channel, brokerValues, units, currency } = position;
    if (position.instrument !== 'equity' || units <= 0 || !brokerValues || currency !== brokerValues.currency) continue;
    if (accounts.get(channel)?.broker_id === 'moomoo' && brokerValues.source === 'moomoo.positions') {
      // The Cloud cost_price may be diluted by realized cash. Use the exact
      // pair from this snapshot, never a fresh quote or the separate pl_val.
      const { market_value, unrealized_pl } = brokerValues;
      if (market_value === undefined || unrealized_pl === undefined) continue;
      position.stockCostSource = 'moomoo.unrealized';
      position.cost = market_value - unrealized_pl;
      position.avgCost = position.cost / units;
      position.value = market_value;
      position.pl = unrealized_pl;
    } else {
      const nativeId = portfolio[position.ticker].broker_ref?.native_id;
      const rows = nativeId && stocks.get(channel)?.get(nativeId);
      if (!rows || brokerValues.source !== 'ibkr.OpenPosition') continue;
      const average = purchaseAverage(rows.filter(row => row.currency === currency), units, brokerValues.as_of);
      if (average === undefined) continue;
      position.stockCostSource = 'ibkr.stockExecutions';
      position.avgCost = average;
      position.cost = average * units;
      if (position.pricingMode === 'cost') {
        position.price = average;
        position.value = position.cost;
      }
      position.pl = position.value - position.cost;
    }
    position.plPct = position.cost === 0 ? 0 : position.pl / Math.abs(position.cost) * 100;
  }
}
