import { Type } from 'typebox';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { relationships } from '../data-query/catalog.js';
import { queryDatasets, loadQueryCatalog } from '../data-query/sources.js';
import { financialRoots } from '../data-query/records.js';
import { limits, operators, runQuery } from '../data-query/engine.js';
import { channelIdParams, resolveInvestorFromChannel, type ChannelIds } from './channel.js';
import { portfolioRepository } from '../state/projection-db.js';
import { channelAssetDatasets } from '../data-query/channel-assets.js';

export const DATA_QUERY_GUIDE = '\nFor stored-data questions, use get_data_dictionary and query_data across ALL financial sources: positions (current stocks/funds/options), broker_executions (all retained stock/option activity, including closed and unpriced contracts), broker_orders, broker_order_legs, broker_cash_ledger, broker_cash_ledger_coverage and broker_cash_ledger_versions, broker_history_sync and broker_history_gaps, option_relationships plus option_relationship_fills/sources/coverage/gaps, financial_state (every nested financial field), books_* accounting tables, valuation_snapshots, broker_sync_runs, raw_files, and source_records (complete archived broker JSON/XML/CSV/YAML). For stock market value + cash + money-market fund value by custody channel, query channel_asset_values and channel_asset_components. These use the latest saved valuation/reporting currency and saved FX, not live quotes. Filter the exact channel from broker_accounts, inspect complete/issues, preserve unknowns, and do not substitute full broker NAV or count options/other funds. This asset_value is a separate formula from dashboard NAV; do not call dashboard NAV unavailable because this query is incomplete. For all funds and their known saved market values, query fund_valuations; a missing classification does not mean its price/value is missing. Review exact identities and classification sources before money-market inclusion. For cash ledger questions, filter broker_cash_ledger by channel/account, business_date, currency and exact reported_type. Check broker_cash_ledger_coverage for requested segments, dates and gaps first; complete is request coverage, not account-lifetime completeness. Use broker_cash_ledger_versions only for audit; never sum source versions or add ledger movements to current balances or execution cash. Broker labels are not inferred profit categories. Futu/MooMoo account-wide cash logs include native deposit and transfer labels; report them separately without treating Money Transfers as verified bank deposits. Inspect identity_basis, reported_time and reported_balance. Content-occurrence IDs are source fingerprints, not native transaction IDs; changed rows cannot establish correction links. Cloud display timestamps retain their original text without an inferred timezone/business_date. An empty execution-fee cash_logs section does not establish no deposits. For financial_state, scope large accounts with a root equality filter or source:{path:JSON_POINTER}, e.g. /portfolio, /option_observations/0. Scoping happens before expansion. For source_records provide source:{file_id,version} from raw_files. Use revision as expected_revision and source_version as expected_source_version for subsequent pages. A missing or partial history dataset does NOT establish absence of current holdings: query positions and broker_accounts independently. Sync latest does not backfill; use sync_broker with full_sync:true when a user requests historical import. Inspect broker_history_sync.historical_imported and broker_history_gaps before historical totals; null cash/multipliers/fees are unknown, never zero. An option-only dataset does NOT establish absence of stock data: inspect positions and relevant archives before claiming missing stock trades or profit. Held-stock appreciation can use recorded quantity/cost plus get_quote; sold-stock profit requires verified sales/cost evidence. Accounting reconciliations, option premium cash flows and realized P/L are different; do not call them interchangeable journals or profits. For MooMoo/Futu Cloud fund identity, units and reported values, inspect the selected raw_files archive with source_records under /fund_positions. Check status and failure independently of account funds_assets. Unsupported or missing evidence is not an empty list. Raw fund holdings have no inferred currency or classification and must not be added to NAV or labeled money-market funds without source-backed facts. For roll/linkage questions, query option_relationships first, inspect option_relationship_coverage and option_relationship_gaps, then follow relationship_id to option_relationship_fills and option_relationship_sources. Cite old/replacement terms, quantities, replacement_effect, evidence/reason and archive ID/version. order is reconciled parent-order linkage; execution is inferred; possible/review are not confirmed rolls. Shared orders alone can be spreads. Cash is a signed credit/debit with net/gross basis, never profit. group_id has unverified continuity and does not establish current holdings. For historical cutoffs filter through_date <= the requested date. Follow query pagination using both revision and source_version; no links means none found in retained records, not no rolls traded. These derived archive datasets are unavailable in incognito. Read availability, dates, units and caveats; no implicit FX. Produce available report sections and label remaining gaps. These read tools do not modify data, fetch live quotes, or expose credentials.';
function result<T>(details: T) { return { content: [{ type: 'text' as const, text: JSON.stringify(details) }], details }; }
function failure(error: unknown) { return { content: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }], details: null }; }

export function createDataQueryTools(options: { allowDrive?: boolean } = {}): AgentTool[] {
  const datasets = options.allowDrive === false ? Object.fromEntries(Object.entries(queryDatasets)
    .filter(([name]) => !['raw_files', 'source_records', 'valuation_snapshots', 'channel_asset_values', 'channel_asset_components', 'fund_valuations'].includes(name) && !name.startsWith('option_relationship'))) : queryDatasets;
  const filter = Type.Object({
    all: Type.Optional(Type.Array(Type.Unknown(), { minItems: 1, maxItems: 80, description: 'Nested filters, all must match.' })),
    any: Type.Optional(Type.Array(Type.Unknown(), { minItems: 1, maxItems: 80, description: 'Nested filters, at least one must match.' })),
    not: Type.Optional(Type.Unknown({ description: 'One nested filter to negate. Unknown values stay unknown.' })),
    field: Type.Optional(Type.String()), op: Type.Optional(Type.Union(operators.map(op => Type.Literal(op)))),
    value: Type.Optional(Type.Union([Type.String(), Type.Number(), Type.Boolean(), Type.Array(Type.Union([Type.String(), Type.Number(), Type.Boolean()]), { maxItems: 100 })])),
  }, { additionalProperties: false, description: 'Exactly one of {all:[filters]}, {any:[filters]}, {not:filter}, or {field,op,value?}. Nest the same structure; null operators omit value.' });
  return [{
    name: 'get_data_dictionary', label: 'Get Data Dictionary',
    description: 'Discover queryable stored datasets, field types, native units, date meanings, null semantics, safe aggregate partitions and relationship keys. No credentials, no sync. Call before constructing query_data; optional dataset narrows the dictionary.',
    parameters: Type.Object({ ...channelIdParams, dataset: Type.Optional(Type.String()) }),
    async execute(_id, raw) {
      try {
        const p = raw as ChannelIds & { dataset?: string };
        if (p.dataset !== undefined && (typeof p.dataset !== 'string' || !Object.hasOwn(datasets, p.dataset))) throw new Error('Unknown dataset. Omit dataset to list all.');
        const snapshot = await resolveInvestorFromChannel(p);
        const names = p.dataset === undefined ? Object.keys(datasets) : [p.dataset];
        const repository = portfolioRepository();
        const saved = repository && names.some(name => Object.hasOwn(channelAssetDatasets, name))
          ? await repository.read(snapshot.state.user.id, []) : undefined;
        return result({ schema_version: 1, revision: snapshot.revision,
          datasets: Object.fromEntries(names.map(name => { const d = datasets[name]; return [name, {
            description: d.description, source: d.source ?? 'investor_state',
            available: saved && Object.hasOwn(channelAssetDatasets, name) ? Boolean(saved.projection) : d.available(snapshot.state),
            fields: d.fields, caveats: d.caveats,
          }]; })), relationships, limits,
          financial_state_roots: financialRoots.filter(root => (snapshot.state as unknown as Record<string, unknown>)[root] !== undefined),
          language: { from: 'One dataset name. Queries are declarative JSON, not SQL or executable code.',
            select: 'Optional field array; defaults to every documented field. No arbitrary nested paths.',
            where: 'Nested all/any/not, or {field,op,value}; operators: ' + operators.join(', ') + '. Text is case-sensitive; use exact decimal strings for decimal predicates. Null predicates omit value.',
            group_by: 'Field array used with aggregates. sum requires every field listed in sum_group_by.',
            aggregates: 'Array of {op: count|sum|min|max, field?, as}. min/max require comparison_group_by when documented. count without field counts rows; other operations require field. Sum outputs exact decimal strings; missing members produce null, not partial totals.',
            order_by: 'Array of {field,direction: asc|desc}. May use fields omitted from select, or aggregate aliases. Nulls sort last.',
            pagination: 'limit 1–200, offset >= 0. Subsequent pages require expected_revision plus expected_source_version for external stores. Aggregation uses the full filtered dataset before pagination.',
            source: 'source_records: {file_id,version} from raw_files. financial_state: {path:JSON_POINTER} scopes expansion to a financial subtree, e.g. /portfolio or /portfolio/AMD@ibkr. A root equality filter is also scoped before expansion. Unsupported/binary or oversized file sources remain accessible through fetch_raw_data.',
            joins: 'No implicit or arbitrary joins in v1. Query related datasets at the same revision using dictionary relationship keys; positions include reconciled opening evidence.',
          }, examples: [
            { from: 'positions', where: { field: 'instrument', op: 'eq', value: 'equity' }, select: ['key', 'channel', 'currency', 'units', 'avg_price'] },
            { from: 'financial_state', where: { field: 'root', op: 'eq', value: 'portfolio' } },
            { from: 'raw_files', where: { field: 'channel', op: 'eq', value: 'ibkr' } },
            { from: 'option_executions', select: ['channel', 'account_id', 'execution_id', 'trade_date', 'expiry', 'strike', 'contracts', 'gross_premium'],
              where: { all: [{ field: 'underlying', op: 'eq', value: 'TSLA' }, { field: 'effect', op: 'eq', value: 'open' }, { field: 'trade_date', op: 'gte', value: '2026-09-10' }] },
              order_by: [{ field: 'executed_at', direction: 'desc' }], limit: 50 },
            { from: 'option_executions', group_by: ['channel', 'currency'], aggregates: [{ op: 'count', as: 'records' }, { op: 'sum', field: 'net_premium', as: 'net_cash' }] },
          ], caveats: ['Example dates are illustrative; calculate actual requested windows from current date.',
            'available=false means storage is unrecorded. available=true with no rows means the stored collection is empty, not proof that no real-world activity occurred.',
            'Accounting tables are exposed through books_*; their entries are not necessarily executions or profit. Missing history in one dataset does not establish absence in other stores.',
            'Scope is the authenticated user’s financial data and Drive. Auth secrets and framework administration are excluded. Live quotes remain available through market tools, not stored-data queries.'] });
      } catch (error) { return failure(error); }
    },
  }, {
    name: 'query_data', label: 'Query Stored Data',
    description: 'Query every authenticated financial source: stocks/options/funds, nested financial state, books_* accounting tables, valuation_snapshots, broker_sync_runs, raw_files and complete source_records from archived broker JSON/XML/CSV/YAML. Supports predicates, projection, sorting, aggregates and version-pinned pagination. No live sync, arbitrary SQL, code execution, implicit FX or writes.',
    parameters: Type.Object({ ...channelIdParams,
      query: Type.Object({ from: Type.String(), select: Type.Optional(Type.Array(Type.String(), { maxItems: 50 })), where: Type.Optional(filter),
        group_by: Type.Optional(Type.Array(Type.String(), { maxItems: 50 })),
        aggregates: Type.Optional(Type.Array(Type.Object({ op: Type.Union(['count', 'sum', 'min', 'max'].map(op => Type.Literal(op))), field: Type.Optional(Type.String()), as: Type.String() }, { additionalProperties: false }), { maxItems: 20 })),
        order_by: Type.Optional(Type.Array(Type.Object({ field: Type.String(), direction: Type.Optional(Type.Union([Type.Literal('asc'), Type.Literal('desc')])) }, { additionalProperties: false }), { maxItems: 10 })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })), offset: Type.Optional(Type.Integer({ minimum: 0 })),
        expected_revision: Type.Optional(Type.Integer({ minimum: 0 })),
        expected_source_version: Type.Optional(Type.String()),
        source: Type.Optional(Type.Union([
          Type.Object({ file_id: Type.String(), version: Type.String() }, { additionalProperties: false }),
          Type.Object({ path: Type.String({ description: 'financial_state only: JSON Pointer to a financial subtree, e.g. /portfolio.' }) }, { additionalProperties: false }),
        ])),
      }, { additionalProperties: false }),
    }),
    async execute(_id, raw) {
      try {
        const p = raw as ChannelIds & { query: unknown }; const snapshot = await resolveInvestorFromChannel(p);
        const from = (p.query as { from?: unknown } | null)?.from;
        if (typeof from !== 'string' || !Object.hasOwn(datasets, from)) throw new Error('Unknown or unavailable dataset. Read get_data_dictionary.');
        return result(runQuery(snapshot, p.query, await loadQueryCatalog(snapshot, p.query)));
      }
      catch (error) { return failure(error); }
    },
  }];
}
