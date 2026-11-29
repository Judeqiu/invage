import { readFileSync } from 'node:fs';
import { createContext, Script } from 'node:vm';
import type { PortfolioProjection } from './projection-store.js';
import type { DashboardPayload } from '../webapp/dashboard-data.js';
import type { LiveDashboardSlice } from '../report/dashboard-model.js';
import { dashboardHistoryStatus } from '../webapp/dashboard-trade-history.js';

const codec = createContext({});
for (const file of ['portfolio-wire.js', 'option-position.js', 'option-probability.js', 'dashboard/net-risk-capital.js']) {
  new Script(readFileSync(new URL('../../webui/' + file, import.meta.url), 'utf8'), { filename: file }).runInContext(codec);
}
export const encodePortfolio = (value: unknown): string => JSON.stringify(codec.PortfolioWire.encode(value));

export function materializeDashboardScope(value: unknown, valuationDate: string) {
  const scope = value as Record<string, unknown>;
  if (scope.optionValuations !== undefined) return scope;
  const view = scope.view as Partial<LiveDashboardSlice> & { isLive?: boolean };
  const optionValuations = Object.fromEntries((view.positions ?? []).flatMap(position => {
    const option = position.option;
    if (position.instrument !== 'option' || !option) return [];
    const units = Number(position.units);
    const short = option.side === 'short';
    const premium = Number(position.avgCost) * units;
    const saved = codec.OptionPosition.valuation(position, view.isLive);
    // The risk table historically uses the broker's per-contract economics.
    const broker = view.isLive ? saved : codec.OptionPosition.valuation(position);
    return [[position.ticker, {
      position: (short ? -1 : 1) * units,
      premium,
      mark: saved?.mark ?? null,
      marketValue: saved?.value ?? null,
      pl: saved?.pnl ?? null,
      exposure: short ? (option.right === 'put' ? 1 : -1) * option.strike * option.multiplier * units : 0,
      dte: codec.OptionProbability.daysToExpiry(option.expiry, valuationDate),
      broker,
    }]];
  }));
  return { ...scope, optionValuations, netRiskCapital: codec.NetRiskCapital.calculate(view) };
}

export function encodeWheelScope(value: unknown): string {
  const { view, premium, realized, stalePuts, assignmentObligation, risk, monthly, openBook, dailyChanges,
    workbookRiskCapital, netRiskCapital, optionValuations } = value as Record<string, unknown>;
  // The Wheel Desk consumes monthly premiums and wheel risk, while the classic
  // dashboard also renders contribution detail and its own risk calculation.
  return encodePortfolio({
    view, premium, realized, stalePuts, assignmentObligation, openBook, dailyChanges, workbookRiskCapital, netRiskCapital,
    optionValuations,
    risk: { wheel: (risk as { wheel?: unknown } | undefined)?.wheel },
    monthly: { byMonth: (monthly as { byMonth?: unknown } | undefined)?.byMonth },
  });
}

export function liveDashboard(dashboard: DashboardPayload) {
  const {
    aggregatedViews, model, optionAnalytics, premiumJournal, pageProjections,
    ...header
  } = dashboard;
  return {
    ...header,
    model: model && { ...model, history: model.history.map(({ date, brokerAsOf }) => ({ date, brokerAsOf })) },
    tradeRecordCount: optionAnalytics?.executions.length,
  };
}

export function currentPositions(dashboard: DashboardPayload) {
  const { productProfile, productName, slug, displayName, generatedAt, empty, message,
    demoCompletion, brokerChannels, brokerAsOf, equityPrices, optionTradeDetails,
    connectionMetrics, warnings, pageProjections } = dashboard;
  return {
    productProfile, productName, slug, displayName, generatedAt, empty, message, demoCompletion,
    brokerChannels, brokerAsOf, equityPrices, optionTradeDetails, connectionMetrics, warnings, pageProjections,
    model: dashboard.model && { live: dashboard.model.live },
  };
}

export function projectionScoping(projection: PortfolioProjection) {
  const brokerChannels: Record<string, string[]> = {};
  const lastObservations: Record<string, { observed_at: string; as_of: string }> = {};
  const observedChannels = new Set<string>();
  for (const [broker, scope] of Object.entries(projection.brokers)) brokerChannels[broker] = scope.channels;
  for (const observation of projection.optionHistory.observations) {
    observedChannels.add(observation.channel);
    if (observation.source !== 'broker') continue;
    const previous = lastObservations[observation.connection_id];
    if (!previous || observation.observed_at > previous.observed_at) {
      lastObservations[observation.connection_id] = { observed_at: observation.observed_at, as_of: observation.as_of };
    }
  }
  return { brokerChannels, lastObservations, observedChannels: [...observedChannels],
    historySummary: {
      optionGaps: projection.optionHistory.gaps, tradeGaps: projection.tradeHistory.gaps,
      tradeAvailable: projection.tradeHistory.available,
    },
  };
}

export function optionHistoryRows(projection: PortfolioProjection) {
  const rows: Array<{
    kind: 'episode' | 'trade'; ordinal: number; channel: string; account_id: string;
    underlying: string; option_right: string; side: string; expiry: string; strike: number | null;
    event_date: string; status: string; historical: boolean; search_label: string; value: unknown;
  }> = [];
  for (const [ordinal, value] of projection.optionHistory.episodes.entries()) {
    const { underlying, right, side, expiry, strike } = value.contract;
    rows.push({
      kind: 'episode', ordinal, channel: value.channel, account_id: value.account_id, underlying, option_right: right,
      side, expiry, strike, event_date: value.first_seen_absent ?? value.last_seen_open, status: value.status,
      historical: value.first_seen_absent != null, search_label: `${underlying} ${expiry} ${strike}`.toUpperCase(), value,
    });
  }
  for (const [ordinal, value] of projection.tradeHistory.rows.entries()) {
    const { channel, accountId, underlying, right, side, expiry, strike } = value;
    const status = dashboardHistoryStatus(value);
    rows.push({
      kind: 'trade', ordinal, channel, account_id: accountId, underlying, option_right: right, side, expiry,
      strike: Number.isFinite(Number(strike)) ? Number(strike) : null,
      event_date: value.lastTrade ?? value.brokerDate ?? value.observedSince ?? '', status,
      historical: status !== 'open', search_label: `${underlying} ${expiry} ${strike}`.toUpperCase(), value,
    });
  }
  return rows;
}
