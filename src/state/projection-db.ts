import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { createDatabasePool, readDatabaseConfig, withTransaction } from 'utarus/database';
import type { Pool, PoolClient } from 'pg';
import type { InvestorSnapshot } from './investor-store.js';
import type { InvestorState } from './portfolio-state.js';
import { portfolioSnapshotsKey, PRIOR_EVIDENCE_VERSIONS, PROJECTION_VERSION, type PortfolioProjection } from './projection-store.js';
import { currentPositions, materializeDashboardScope, encodePortfolio, encodeWheelScope, liveDashboard, optionHistoryRows, projectionScoping } from './projection-read-model.js';
import type { OptionEpisode } from '../brokers/option-history.js';
import type { OptionExecution } from '../brokers/option-executions.js';
import type { TradeJournalRow } from '../webapp/trades-v2-data.js';
import { executionJournalWithRealizations } from '../webapp/execution-realizations.js';
import type { BrokerConnectionMetadata } from '../brokers/connection-metadata.js';

type Header = Pick<PortfolioProjection, 'userId' | 'version' | 'calculatedAt' | 'fingerprint'>;
type DashboardDocument = ReturnType<typeof liveDashboard>;
export type SavedParts = Omit<PortfolioProjection, keyof Header | 'dashboard' | 'brokers' | 'optionHistory'> & {
  dashboard: DashboardDocument;
  brokers: Record<string, { brokerId: string; channels: string[]; dashboard: DashboardDocument }>;
  positions: ReturnType<typeof currentPositions>;
  brokerChannels: Record<string, string[]>;
  lastObservations: Record<string, { observed_at: string; as_of: string }>;
  observedChannels: string[];
  historySummary: ReturnType<typeof projectionScoping>['historySummary'];
  transactions: ReturnType<typeof executionJournalWithRealizations>;
  brokerDetails: PortfolioProjection['brokers'];
};
type SourceRow = {
  user_id: string; revision: string; source_fingerprint: string;
  created_at: string; display_name: string; contact_email: string;
  settings: Partial<InvestorState>;
};
type GenerationRow = SourceRow & {
  generation_id: string | null;
  fingerprint: string | null; version: typeof PROJECTION_VERSION | null;
  snapshots_key: string | null; calculated_at: string | null; parts: Partial<SavedParts>;
  scope_wire: string | null;
};
type Scope = { broker: string; date: string; channel: string; layout?: 'classic' | 'wheel' };
type ReadOptions = { scope?: Scope; withCustodians?: boolean; retained?: boolean; connection?: PoolClient };
type HistoryRows = {
  episode: OptionEpisode;
  trade: TradeJournalRow & { positionEvidence: OptionEpisode[] };
  execution: OptionExecution;
};
type HistoryFilter = {
  channels: string[] | null; right: string; status: string; from: string; to: string; q: string; asOf: string;
  limit: number; offset: number;
};
const sourceColumns = `
  u.id AS user_id, s.revision, s.fingerprint AS source_fingerprint, u.created_at::text,
  p.display_name, p.contact_email`;
const custodians = `
  SELECT jsonb_object_agg(key, value)
  FROM utarus.user_extension_state member
  CROSS JOIN LATERAL jsonb_each(member.data) AS fields(key, value)
  WHERE member.user_id=u.id AND key IN ('broker_connections','broker_sources')`;
const sourceFrom = `
  FROM invage_portfolio.sources s
  JOIN utarus.users u ON u.id = s.user_id AND u.revision = s.revision
  JOIN utarus.user_profiles p ON p.user_id = s.user_id AND p.revision = s.revision`;

function snapshot(row: SourceRow): InvestorSnapshot {
  return {
    revision: Number(row.revision),
    state: {
      ...row.settings,
      user: { id: row.user_id, created_at: row.created_at },
      profile: { display_name: row.display_name, contact_email: row.contact_email },
      log: [],
    },
  };
}

export function createPortfolioRepository(pool: Pool) {
  async function source(userId: string, withCustodians = false) {
    const result = await pool.query<SourceRow>(`
      SELECT ${sourceColumns}, s.settings || CASE WHEN $2 THEN COALESCE((${custodians}), '{}'::jsonb)
        ELSE '{}'::jsonb END AS settings ${sourceFrom}
      WHERE u.id = $1 AND u.deleted_at IS NULL`, [userId, withCustodians]);
    const row = result.rows[0];
    if (!row) throw new Error('Investor account unavailable');
    return { ...snapshot(row), fingerprint: row.source_fingerprint };
  }

  return {
    source,
    async brokerConnectionMetadata(userId: string) {
      const { rows } = await pool.query<BrokerConnectionMetadata>(`
        SELECT
          COALESCE((SELECT jsonb_agg(metadata ORDER BY display_order)
            FROM invage_portfolio.broker_access_metadata WHERE user_id=$1), '[]'::jsonb) AS sources,
          COALESCE((SELECT jsonb_agg(metadata ORDER BY display_order)
            FROM invage_portfolio.broker_connection_metadata WHERE user_id=$1), '[]'::jsonb) AS connections`, [userId]);
      return rows[0];
    },
    writeBrokerConnectionMetadata(userId: string, prepare: (client: PoolClient) => Promise<BrokerConnectionMetadata>) {
      return withTransaction(pool, async client => {
        const owner = await client.query('SELECT id FROM utarus.users WHERE id=$1 FOR UPDATE', [userId]);
        if (!owner.rowCount) throw new Error('Investor account unavailable');
        const { sources, connections } = await prepare(client);
        await client.query('DELETE FROM invage_portfolio.broker_connection_metadata WHERE user_id=$1', [userId]);
        await client.query('DELETE FROM invage_portfolio.broker_access_metadata WHERE user_id=$1', [userId]);
        await client.query(`INSERT INTO invage_portfolio.broker_access_metadata
          SELECT $1, row->>'id', position, row
          FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS input(row, position)`, [userId, JSON.stringify(sources)]);
        await client.query(`INSERT INTO invage_portfolio.broker_connection_metadata
          SELECT $1, row->>'id', row->>'source_id', row->>'channel', position, row
          FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS input(row, position)`, [userId, JSON.stringify(connections)]);
      });
    },
    async updateBrokerRetryMetadata(userId: string, connectionId: string, binding: string,
      retry: BrokerConnectionMetadata['connections'][number]['sync_retry']) {
      await pool.query(`UPDATE invage_portfolio.broker_connection_metadata
        SET metadata = jsonb_set(jsonb_set(metadata, '{sync_retry}', $4::jsonb), '{status}',
          CASE WHEN metadata->>'status' IN ('error','retrying')
            THEN to_jsonb(CASE WHEN $4::jsonb = 'null'::jsonb THEN 'error'::text ELSE 'retrying'::text END)
            ELSE metadata->'status' END)
        WHERE user_id=$1 AND connection_id=$2 AND metadata->>'enabled'='true'
          AND jsonb_build_array(metadata->'broker_id', metadata->'account_id', channel, access_id)=$3::jsonb`,
      [userId, connectionId, binding, JSON.stringify(retry)]);
    },
    consistentRead<T>(operation: (client: PoolClient) => Promise<T>) {
      return withTransaction(pool, async client => {
        await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
        return operation(client);
      });
    },
    async read<K extends keyof SavedParts>(userId: string, kinds: readonly K[], options: ReadOptions = {}) {
      const { scope, withCustodians = false, retained = false, connection = pool } = options;
      const result = await connection.query<GenerationRow>(`
        SELECT ${sourceColumns}, s.settings || CASE WHEN $8 THEN COALESCE((${custodians}), '{}'::jsonb)
          ELSE '{}'::jsonb END AS settings,
          g.id AS generation_id, g.fingerprint, g.version, g.calculated_at, g.snapshots_key,
          (SELECT CASE WHEN $10 = 'wheel' THEN wheel_wire ELSE wire END FROM invage_portfolio.dashboard_scopes
            WHERE generation_id = g.id AND broker_group = $5 AND valuation_key = $6 AND account_channel = $7) AS scope_wire,
          COALESCE((SELECT json_object_agg(kind, value) FROM invage_portfolio.parts
                    WHERE generation_id = g.id AND kind = ANY($2::text[])), '{}'::json) AS parts
        ${sourceFrom}
        LEFT JOIN invage_portfolio.active_generations a ON a.user_id = u.id
        LEFT JOIN invage_portfolio.generations g ON g.id = a.generation_id AND g.version = $3
          AND ($9 OR (g.source_fingerprint = s.fingerprint AND g.display_name = p.display_name AND g.snapshots_key = $4))
        WHERE u.id = $1 AND u.deleted_at IS NULL`,
      [userId, kinds, PROJECTION_VERSION, portfolioSnapshotsKey(userId), scope?.broker, scope?.date, scope?.channel, withCustodians, retained, scope?.layout]);
      const row = result.rows[0];
      if (!row) throw new Error('Investor account unavailable');
      const projection = row.version !== null && row.fingerprint && row.calculated_at
        ? { ...row.parts as Pick<SavedParts, K>, userId, version: row.version, fingerprint: row.fingerprint, calculatedAt: row.calculated_at }
        : null;
      return { snapshot: snapshot(row), projection, generationId: row.generation_id, scopeWire: row.scope_wire };
    },
    async prior<K extends 'dashboard' | 'dailyAggregateHistory'>(userId: string, kind: K): Promise<SavedParts[K] | null> {
      const result = await pool.query<{ value: SavedParts[K] }>(`
        SELECT p.value FROM invage_portfolio.parts p
        JOIN invage_portfolio.active_generations a USING (generation_id)
        JOIN invage_portfolio.generations g ON g.id = a.generation_id
        WHERE a.user_id = $1 AND p.kind = $2 AND g.version = ANY($3::integer[])`, [userId, kind, PRIOR_EVIDENCE_VERSIONS]);
      return result.rows[0]?.value ?? null;
    },
    async transactionJournalJson(userId: string) {
      const result = await pool.query<{ value: string }>(`
        SELECT part.value::text AS value ${sourceFrom}
        JOIN invage_portfolio.active_generations a ON a.user_id=u.id
        JOIN invage_portfolio.generations g ON g.id=a.generation_id
        JOIN invage_portfolio.parts part ON part.generation_id=g.id AND part.kind='transactions'
        WHERE u.id=$1 AND u.deleted_at IS NULL AND g.version=$2 AND g.snapshots_key=$3
          AND g.source_fingerprint=s.fingerprint AND g.display_name=p.display_name`,
      [userId, PROJECTION_VERSION, portfolioSnapshotsKey(userId)]);
      return result.rows[0]?.value ?? null;
    },
    async holding(userId: string, key: string) {
      const result = await pool.query<{ value: NonNullable<InvestorState['portfolio']>[string] }>(`
        SELECT data -> 'portfolio' -> $2::text AS value FROM utarus.user_extension_state WHERE user_id = $1`, [userId, key]);
      return result.rows[0]?.value;
    },
    async history<K extends keyof HistoryRows>(generation: string, kind: K, filters: HistoryFilter, connection: PoolClient | Pool = pool) {
      const result = await connection.query<{ total: string; rows: HistoryRows[K][] }>(`
        WITH matches AS MATERIALIZED (
          SELECT ordinal FROM invage_portfolio.option_history_rows
          WHERE generation_id=$1 AND kind=$2 AND ($3::text[] IS NULL OR channel=ANY($3))
            AND ($4='' OR option_right=$4)
            AND ($5='' OR status=$5 OR ($5='historical' AND historical))
            AND ($6='' OR event_date >= $6 COLLATE "C")
            AND ($7='' OR event_date <= $7 COLLATE "C")
            AND ($8='' OR event_date <= $8 COLLATE "C")
            AND ($9='' OR strpos(search_label,$9)>0)
        ), page AS (
          SELECT history.* FROM (
            SELECT ordinal FROM matches ORDER BY ordinal OFFSET $10 LIMIT $11
          ) selected JOIN invage_portfolio.option_history_rows history USING (ordinal)
          WHERE generation_id=$1 AND kind=$2
        )
        SELECT (SELECT count(*) FROM matches) AS total, COALESCE(json_agg(
          CASE WHEN $2='trade' THEN jsonb_set(page.value::jsonb, '{positionEvidence}',
            COALESCE((SELECT jsonb_agg(episode.value ORDER BY episode.ordinal)
              FROM invage_portfolio.option_history_rows episode
              WHERE episode.generation_id=$1 AND episode.kind='episode' AND episode.channel=page.channel
                AND episode.account_id=page.account_id AND episode.underlying=page.underlying
                AND episode.option_right=page.option_right AND episode.expiry=page.expiry AND episode.strike=page.strike
                AND (page.side='unknown' OR episode.side=page.side)), '[]'::jsonb))::json
          ELSE page.value END ORDER BY ordinal), '[]'::json) AS rows FROM page`,
      [generation, kind, filters.channels, filters.right, filters.status, filters.from, filters.to, filters.asOf,
        filters.q, filters.offset, filters.limit]);
      return { total: Number(result.rows[0].total), rows: result.rows[0].rows };
    },
    async checkpoints(generation: string, contract: { channel: string; underlying: string; right: string; side: string; strike: number; expiry: string }, connection: PoolClient) {
      const result = await connection.query<{ date: string }>(`
        SELECT valuation_date::text AS date FROM invage_portfolio.valuation_snapshots
        WHERE generation_id = $1 AND value -> 'positions' @> $2::jsonb ORDER BY valuation_date`,
      [generation, JSON.stringify([{ instrument: 'option', channel: contract.channel, option: {
        underlying: contract.underlying, right: contract.right, side: contract.side, strike: contract.strike, expiry: contract.expiry,
      } }])]);
      return result.rows.map(row => row.date);
    },
    async historicalView(generation: string, date: string, channel: string) {
      const result = await pool.query<{ view: unknown; broker_as_of: unknown; nav_sources: unknown }>(`
        SELECT scope.value -> 'view' AS view, snapshot.value -> 'brokerAsOf' AS broker_as_of,
          snapshot.value -> 'navSources' AS nav_sources
        FROM invage_portfolio.valuation_snapshots snapshot
        JOIN invage_portfolio.dashboard_scopes scope ON scope.generation_id = snapshot.generation_id
          AND scope.valuation_key = snapshot.valuation_date::text
        WHERE snapshot.generation_id = $1 AND scope.valuation_key = $2 AND scope.account_channel = $3
          AND scope.broker_group = ''`, [generation,date,channel]);
      return result.rows[0];
    },
    async *indexScopes(generation: string, connection: PoolClient) {
      await connection.query(`
        DECLARE portfolio_index CURSOR FOR
        SELECT valuation_key, account_channel, value::text
        FROM invage_portfolio.dashboard_scopes
        WHERE generation_id=$1 AND broker_group=''
        ORDER BY valuation_key, account_channel`, [generation]);
      let current: string | undefined;
      yield '{';
      for (;;) {
        const result = await connection.query<{ valuation_key: string; account_channel: string; value: string }>('FETCH FROM portfolio_index');
        const row = result.rows[0];
        if (!row) break;
        if (current === row.valuation_key) yield ',';
        else {
          if (current !== undefined) yield '},';
          yield `${JSON.stringify(row.valuation_key)}:{`;
          current = row.valuation_key;
        }
        yield `${JSON.stringify(row.account_channel)}:${row.value}`;
      }
      if (current !== undefined) yield '}';
      yield '}';
      await connection.query('CLOSE portfolio_index');
    },
    async publish(projection: PortfolioProjection, input: { fingerprint: string; displayName: string; snapshotsKey: string }) {
      const { userId, version, fingerprint, calculatedAt, dashboard, brokers, ...parts } = projection;
      return withTransaction(pool, async client => {
        const generation = randomUUID();
        await client.query(`
          INSERT INTO invage_portfolio.generations
            (id, user_id, version, fingerprint, source_fingerprint, display_name, snapshots_key, calculated_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [generation, userId, version, fingerprint, input.fingerprint, input.displayName, input.snapshotsKey, calculatedAt]);
        const brokerViews = Object.fromEntries(Object.entries(brokers).map(([key, broker]) => [key, {
          brokerId: broker.brokerId, channels: broker.channels, dashboard: liveDashboard(broker.dashboard),
        }]));
        const { optionHistory, ...documents } = parts;
        for (const [kind, value] of Object.entries({
          ...documents, ...projectionScoping(projection), dashboard: liveDashboard(dashboard),
          positions: currentPositions(dashboard), brokers: brokerViews, brokerDetails: brokers,
          transactions: projection.journal && executionJournalWithRealizations(projection.journal, projection.tradeHistory),
        })) {
          if (value !== undefined) {
            await client.query('INSERT INTO invage_portfolio.parts (generation_id, kind, value) VALUES ($1,$2,$3)',
              [generation, kind, JSON.stringify(value)]);
          }
        }
        await client.query(`
          INSERT INTO invage_portfolio.option_history_rows
          SELECT $1, input.* FROM json_to_recordset($2::json) AS input(
            kind text, ordinal bigint, channel text, account_id text, underlying text, option_right text,
            side text, expiry text, strike double precision, event_date text, status text, historical boolean,
            search_label text, value json)`, [generation, JSON.stringify(optionHistoryRows(projection))]);
        await client.query(`
          INSERT INTO invage_portfolio.option_history_rows
          SELECT $1, 'execution',
            row_number() OVER (ORDER BY value->>'executed_at' DESC, value->>'execution_id' COLLATE "C"),
            value->>'channel', value->>'account_id', value->>'underlying', value->>'right', value->>'side',
            value->>'expiry', (value->>'strike')::double precision, left(value->>'executed_at', 10),
            '', false, upper(concat_ws(' ', value->>'underlying', value->>'expiry', value->>'strike')), value::json
          FROM utarus.user_extension_state source
          CROSS JOIN LATERAL jsonb_array_elements(COALESCE(source.data->'option_executions','[]'::jsonb))
          WHERE source.user_id=$2`, [generation,userId]);
        for (const [broker, valuations] of [
          ['', dashboard.aggregatedViews] as const,
          ...Object.entries(brokers).map(([broker, value]) => [broker, value.scopes] as const),
        ]) {
          for (const [date, channels] of Object.entries(valuations ?? {})) {
            for (const [channel, value] of Object.entries(channels)) {
              const page = materializeDashboardScope(value, date === 'live' ? calculatedAt.slice(0, 10) : date);
              await client.query(`
                INSERT INTO invage_portfolio.dashboard_scopes
                  (generation_id, broker_group, valuation_key, account_channel, value, wire, wheel_wire) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
              [generation, broker, date, channel, JSON.stringify(value), encodePortfolio(page), encodeWheelScope(page)]);
            }
          }
        }
        for (const item of dashboard.model?.history ?? []) {
          await client.query('INSERT INTO invage_portfolio.valuation_snapshots VALUES ($1,$2,$3)',
            [generation, item.date, JSON.stringify(item)]);
        }
        // Lock only the publication step. Readers see one complete generation
        // while staging, including readers already using the previous one.
        await client.query('SELECT id FROM utarus.users WHERE id = $1 FOR UPDATE', [userId]);
        const result = await client.query<{ fingerprint: string; display_name: string }>(`
          SELECT s.fingerprint, p.display_name ${sourceFrom}
          WHERE u.id = $1 AND u.deleted_at IS NULL`, [userId]);
        const current = result.rows[0];
        if (!current || current.fingerprint !== input.fingerprint || current.display_name !== input.displayName ||
          input.snapshotsKey !== portfolioSnapshotsKey(userId)) {
          await client.query('DELETE FROM invage_portfolio.generations WHERE id = $1', [generation]);
          return false;
        }
        const previous = (await client.query<{ id: string; calculated_at: string; still_current: boolean }>(`
          SELECT g.id, g.calculated_at, g.source_fingerprint = $2 AND g.display_name = $3
            AND g.snapshots_key = $4 AND g.version = $5 AS still_current
          FROM invage_portfolio.active_generations a JOIN invage_portfolio.generations g ON g.id = a.generation_id
          WHERE a.user_id = $1`, [userId, input.fingerprint, input.displayName, input.snapshotsKey, version])).rows[0];
        if (previous?.still_current && Date.parse(previous.calculated_at) > Date.parse(calculatedAt)) {
          await client.query('DELETE FROM invage_portfolio.generations WHERE id = $1', [generation]);
          return true;
        }
        await client.query(`
          INSERT INTO invage_portfolio.active_generations (user_id, generation_id) VALUES ($1,$2)
          ON CONFLICT (user_id) DO UPDATE SET generation_id = excluded.generation_id`, [userId, generation]);
        if (previous) {
          await client.query('DELETE FROM invage_portfolio.generations WHERE id = $1', [previous.id]);
        }
        return true;
      });
    },
  };
}

export type PortfolioRepository = ReturnType<typeof createPortfolioRepository>;
let repository: PortfolioRepository | undefined;
export const portfolioRepository = () => repository;

export async function migratePortfolioRepository(pool: Pool) {
  await pool.query(await readFile(new URL('./projection-schema.sql', import.meta.url), 'utf8'));
}

export function openPortfolioRepository(env: NodeJS.ProcessEnv) {
  const pool = createDatabasePool({ ...readDatabaseConfig(env), application_name: 'invage-portfolio' },
    error => console.error('[portfolio/database]', error));
  repository = createPortfolioRepository(pool);
  return { pool, repository, close: () => pool.end() };
}
