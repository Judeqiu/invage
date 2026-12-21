import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { captureFetchedBrokerActivity } from './activity-store.js';
import { withBrokerSyncLease } from './sync-lease.js';
import { isInvestorRevisionConflict } from './state-conflicts.js';
import { pauseMessage, syncPauseReason } from './sync-pause.js';
import { beginBrokerSync, finishBrokerSync, isAccessRevision, brokerSyncPause, pauseBrokerSync, brokerSyncBinding, queueFullBrokerSync } from './sync-retries.js';
import { relative, join } from 'node:path';
import { resolveDataRoot } from 'utarus';
import { refreshPortfolioAfterSync } from '../state/projection-events.js';
import { loadInvestor, saveInvestor, type InvestorSnapshot } from '../state/investor-store.js';
/**
 * Per-user broker_connections YAML store + public DTO.
 * Lazy-migrates top-level ibkr_flex on write (including failed sync).
 */


import type { IbkrFlexConfig } from '../ibkr/flex-config.js';
import { normalizePem } from './pem.js';
import {
  archiveBrokerSuccess, attachFetchedHistory, archiveHistoryAttachments,
  getBrokerAdapter, parseBrokerSnapshot, deferBrokerHistory,
  type AdapterTransport,
  type BrokerRawPayload,
} from './adapter.js';
import { planBrokerHistorySync } from './history.js';
import { applyBrokerStatement } from './apply-statement.js';
import { runCsvTablesSpec } from './csv-tables.js';
import { loadBrokerParserSpec } from './parser-store.js';
import type { BrokerStatement } from './statement.js';
import { HISTORY_PENDING_REASON, formatBrokerSkip, type BrokerApplyResult } from './statement.js';
import { archiveBrokerTriage } from './triage.js';
import { brokerSyncFacts, captureBrokerSyncSnapshot, publishBrokerSyncFailure,
  publishBrokerSyncSuccess } from './sync-notification.js';
import {
  assertBrokerConnectionMetrics,
  type BrokerConnection,
  type BrokerConnectionLastSync,
  type InvestorState,
} from '../state/portfolio-state.js';
import {
  BROKER_CATALOG,
  getBrokerConnector,
  type BrokerConnectorDef,
  type CredentialFieldDef,
} from './catalog.js';

export type { BrokerConnection, BrokerConnectionLastSync };

export class ChannelOffError extends Error {
  readonly errorCode = 'channel_off' as const;
  constructor(displayName: string) {
    super(`${displayName} channel is off. Enable it in Settings before sync.`);
    this.name = 'ChannelOffError';
  }
}

export class BrokerNotConfiguredError extends Error {
  readonly errorCode = 'not_configured' as const;
  constructor(displayName = 'This broker') {
    super(`${displayName} is not configured. Finish Settings → Brokers.`);
    this.name = 'BrokerNotConfiguredError';
  }
}

export class SyncInProgressError extends Error {
  readonly errorCode = 'sync_in_progress' as const;
  constructor() {
    super('A sync is already running for this connector. Wait, then Refresh.');
    this.name = 'SyncInProgressError';
  }
}

export class UnknownConnectorError extends Error {
  readonly errorCode = 'unknown_connector' as const;
  constructor(id: string) {
    super(`Unknown broker connector "${id}".`);
    this.name = 'UnknownConnectorError';
  }
}

export type BrokerConnectionStatus = 'off' | 'needs_credentials' | 'connected' | 'error';

export interface PublicCredentialView {
  configured: boolean;
  last4?: string;
  value?: string;
}

export interface PublicConnectorView {
  id: string;
  display_name: string;
  channel: string;
  capability: string;
  enabled: boolean;
  status: BrokerConnectionStatus;
  credential_fields: Array<{
    id: string;
    label: string;
    type: CredentialFieldDef['type'];
    required: boolean;
    help?: string;
    widget?: CredentialFieldDef['widget'];
    format?: CredentialFieldDef['format'];
  }>;
  credentials: Record<string, PublicCredentialView>;
  last_sync: BrokerConnectionLastSync | null;
  sync_query_field_id?: string;
  help_notes?: string[];
  help_steps?: string[];
  help_href?: string;
  help_href_label?: string;
  ip_whitelist_help?: boolean;
}

type StateWithLegacy = InvestorState & {
  ibkr_flex?: unknown;
  broker_connections?: unknown;
};

const inflight = new Set<string>();

function inflightKey(slug: string, id: string): string {
  return `${slug}:${id}`;
}

export function redactSecrets(message: string, secrets: string[]): string {
  let s = message;
  for (const secret of secrets) {
    if (secret.length === 0) continue;
    s = s.split(secret).join('[redacted]');
  }
  return s.replace(/([?&]t=)[^&\s]+/gi, '$1[redacted]');
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be a mapping.`);
  }
  return value as Record<string, unknown>;
}

function parseLegacyIbkrFlex(raw: unknown): IbkrFlexConfig {
  const o = asRecord(raw, 'ibkr_flex');
  const token = typeof o.token === 'string' ? o.token.trim() : '';
  const activity_query_id =
    typeof o.activity_query_id === 'string'
      ? o.activity_query_id.trim()
      : typeof o.activity_query_id === 'number'
        ? String(o.activity_query_id)
        : '';
  if (!token) throw new Error('ibkr_flex.token is required.');
  if (!activity_query_id) throw new Error('ibkr_flex.activity_query_id is required.');
  const cfg: IbkrFlexConfig = { token, activity_query_id };
  const tc = o.tradeconf_query_id;
  if (tc != null) {
    const s = typeof tc === 'string' ? tc.trim() : typeof tc === 'number' ? String(tc) : '';
    if (!s) throw new Error('ibkr_flex.tradeconf_query_id must be non-empty when set.');
    cfg.tradeconf_query_id = s;
  }
  return cfg;
}

export function parseLastSync(raw: unknown, ctx: string): BrokerConnectionLastSync {
  const o = asRecord(raw, ctx);
  const at = typeof o.at === 'string' ? o.at.trim() : '';
  if (!at) throw new Error(`${ctx}.at is required.`);
  if (typeof o.ok !== 'boolean') throw new Error(`${ctx}.ok must be a boolean.`);
  const ls: BrokerConnectionLastSync = { at, ok: o.ok };
  if (o.positions_as_of !== undefined) {
    if (typeof o.positions_as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.positions_as_of)) throw new Error('Invalid retained position date.');
    ls.positions_as_of = o.positions_as_of;
  }
  if (o.snapshot_deferred !== undefined) {
    if (!Array.isArray(o.snapshot_deferred) || o.snapshot_deferred.some(s => s !== 'cash' && s !== 'positions')) throw new Error('Invalid deferred snapshot sections.');
    ls.snapshot_deferred = [...new Set(o.snapshot_deferred)] as Array<'cash'|'positions'>;
  }
  if (o.ok === false) {
    const error = typeof o.error === 'string' ? o.error.trim() : '';
    if (!error) {
      throw new Error(`${ctx}.error is required when last_sync.ok is false.`);
    }
    ls.error = error;
  } else if (o.error != null) {
    throw new Error(`${ctx}.error must be omitted when last_sync.ok is true.`);
  }
  if (o.as_of != null) {
    if (typeof o.as_of !== 'string' || !o.as_of.trim()) {
      throw new Error(`${ctx}.as_of must be a non-empty string when set.`);
    }
    ls.as_of = o.as_of.trim();
  }
  if (o.account_id != null) {
    if (typeof o.account_id !== 'string' || !o.account_id.trim()) {
      throw new Error(`${ctx}.account_id must be a non-empty string when set.`);
    }
    ls.account_id = o.account_id.trim();
  }
  if (o.lots_upserted != null) {
    if (typeof o.lots_upserted !== 'number' || !Number.isFinite(o.lots_upserted)) {
      throw new Error(`${ctx}.lots_upserted must be a finite number when set.`);
    }
    ls.lots_upserted = o.lots_upserted;
  }
  if (o.lots_removed != null) {
    if (typeof o.lots_removed !== 'number' || !Number.isFinite(o.lots_removed)) {
      throw new Error(`${ctx}.lots_removed must be a finite number when set.`);
    }
    ls.lots_removed = o.lots_removed;
  }
  if (o.not_imported != null) {
    if (
      !Array.isArray(o.not_imported) ||
      o.not_imported.some((x) => typeof x !== 'string' || !x.trim())
    ) {
      throw new Error(`${ctx}.not_imported must be an array of non-empty strings when set.`);
    }
    ls.not_imported = o.not_imported.map((s) => String(s).trim());
  }
  return ls;
}

function parseStoredConnection(id: string, raw: unknown): BrokerConnection {
  const def = getBrokerConnector(id);
  const o = asRecord(raw, `broker_connections.${id}`);
  const allowedKeys = new Set(['enabled', 'credentials', 'access_revision', 'last_sync', 'metrics']);
  for (const k of Object.keys(o)) {
    if (!allowedKeys.has(k)) {
      throw new Error(`broker_connections.${id}: unknown field "${k}".`);
    }
  }
  if (typeof o.enabled !== 'boolean') {
    throw new Error(`broker_connections.${id}.enabled must be a boolean.`);
  }
  const credRaw = asRecord(o.credentials, `broker_connections.${id}.credentials`);
  const allowed = new Set(def.credentialFields.map((f) => f.id));
  if (id === 'futubull') { allowed.add('opend_port'); allowed.add('security_firm'); }
  const credentials: Record<string, string> = {};
  for (const [key, val] of Object.entries(credRaw)) {
    if (!allowed.has(key)) {
      throw new Error(
        `Unknown credential key "${key}" for broker connector "${id}".`,
      );
    }
    if (typeof val !== 'string' || !val.trim()) {
      throw new Error(`broker_connections.${id}.credentials.${key} must be a non-empty string.`);
    }
    credentials[key] = val.trim();
  }
  const conn: BrokerConnection = { enabled: o.enabled, credentials };
  if (o.access_revision !== undefined) {
    if (!isAccessRevision(o.access_revision)) throw new Error('Invalid access revision.');
    conn.access_revision = o.access_revision;
  }
  if (o.last_sync != null) {
    conn.last_sync = parseLastSync(o.last_sync, `broker_connections.${id}.last_sync`);
  }
  if (o.metrics != null) {
    conn.metrics = assertBrokerConnectionMetrics(
      o.metrics,
      `broker_connections.${id}.metrics`,
    );
  }
  return conn;
}

export function readBrokerConnections(state: InvestorState): Record<string, BrokerConnection> {
  const s = state as StateWithLegacy;
  const hasMap = s.broker_connections != null;
  const hasLegacy = s.ibkr_flex != null;
  if (hasMap && hasLegacy) {
    throw new Error(
      'Conflicting IBKR config: both broker_connections and ibkr_flex are set.',
    );
  }
  if (hasMap) {
    const raw = asRecord(s.broker_connections, 'broker_connections');
    const out: Record<string, BrokerConnection> = {};
    for (const [id, value] of Object.entries(raw)) {
      if (!id.trim()) throw new Error('broker_connections has an empty connector id.');
      try {
        getBrokerConnector(id);
      } catch {
        throw new Error(`Unknown broker connector "${id}" in broker_connections.`);
      }
      out[id] = parseStoredConnection(id, value);
    }
    return out;
  }
  if (hasLegacy) {
    const cfg = parseLegacyIbkrFlex(s.ibkr_flex);
    const credentials: Record<string, string> = {
      token: cfg.token,
      activity_query_id: cfg.activity_query_id,
    };
    if (cfg.tradeconf_query_id) credentials.tradeconf_query_id = cfg.tradeconf_query_id;
    return {
      ibkr: { enabled: true, credentials },
    };
  }
  return {};
}

export function persistBrokerConnections(
  state: InvestorState,
  map: Record<string, BrokerConnection>,
): void {
  const s = state as StateWithLegacy;
  s.broker_connections = map;
  delete s.ibkr_flex;
}

export function requiredCredentialsComplete(
  def: BrokerConnectorDef,
  credentials: Record<string, string>,
): boolean {
  if (def.id === 'futubull' && !credentials.app_key && credentials.opend_port && credentials.security_firm) return true;
  return def.credentialFields.every((f) => !f.required || Boolean(credentials[f.id]?.trim()));
}

function deriveStatus(
  def: BrokerConnectorDef,
  conn: BrokerConnection | undefined,
): BrokerConnectionStatus {
  const enabled = conn?.enabled === true;
  if (!enabled) return 'off';
  if (!requiredCredentialsComplete(def, conn?.credentials ?? {})) return 'needs_credentials';
  if (conn?.last_sync?.ok === false) return 'error';
  return 'connected';
}

function publicCredential(
  field: CredentialFieldDef,
  stored: string | undefined,
): PublicCredentialView {
  if (!stored) return { configured: false };
  if (field.type === 'secret') {
    const view: PublicCredentialView = { configured: true };
    if (stored.length >= 4) view.last4 = stored.slice(-4);
    return view;
  }
  return { configured: true, value: stored };
}

export function publicConnectorView(
  def: BrokerConnectorDef,
  conn: BrokerConnection | undefined,
): PublicConnectorView {
  const credentials: Record<string, PublicCredentialView> = {};
  for (const field of def.credentialFields) {
    credentials[field.id] = publicCredential(field, conn?.credentials[field.id]);
  }
  const view: PublicConnectorView = {
    id: def.id,
    display_name: def.displayName,
    channel: def.channel,
    capability: def.capability,
    enabled: conn?.enabled === true,
    status: deriveStatus(def, conn),
    credential_fields: def.credentialFields.map((f) => {
      const field: PublicConnectorView['credential_fields'][number] = {
        id: f.id,
        label: f.label,
        type: f.type,
        required: f.required,
      };
      if (f.help) field.help = f.help;
      if (f.widget) field.widget = f.widget;
      if (f.format) field.format = f.format;
      return field;
    }),
    credentials,
    last_sync: conn?.last_sync ?? null,
  };
  if (def.syncQueryFieldId) view.sync_query_field_id = def.syncQueryFieldId;
  if (def.helpNotes) view.help_notes = [...def.helpNotes];
  if (def.helpSteps) view.help_steps = [...def.helpSteps];
  if (def.helpHref) view.help_href = def.helpHref;
  if (def.helpHrefLabel) view.help_href_label = def.helpHrefLabel;
  if (def.ipWhitelistHelp) view.ip_whitelist_help = true;
  return view;
}

export function publicCatalog(state: InvestorState): PublicConnectorView[] {
  const map = readBrokerConnections(state);
  return BROKER_CATALOG.map((def) => publicConnectorView(def, map[def.id]));
}

export interface PatchBrokerConnectionBody {
  enabled?: boolean;
  credentials?: Record<string, string | null>;
}

export function patchBrokerConnection(
  state: InvestorState,
  id: string,
  body: PatchBrokerConnectionBody,
): { view: PublicConnectorView; persisted: boolean; tokenSet: boolean } {
  let def: BrokerConnectorDef;
  try {
    def = getBrokerConnector(id);
  } catch {
    throw new UnknownConnectorError(id);
  }
  const map = { ...readBrokerConnections(state) };
  const existing = map[id];
  const hasEnabled = Object.prototype.hasOwnProperty.call(body, 'enabled');
  const credEntries = body.credentials ? Object.entries(body.credentials) : [];
  if (!hasEnabled && credEntries.length === 0) {
    return {
      view: publicConnectorView(def, existing),
      persisted: false,
      tokenSet: false,
    };
  }

  const nextCreds: Record<string, string> = { ...(existing?.credentials ?? {}) };
  let tokenSet = false;
  if (body.credentials) {
    const allowed = new Set(def.credentialFields.map((f) => f.id));
    for (const [key, val] of Object.entries(body.credentials)) {
      if (!allowed.has(key)) {
        throw new Error(`Unknown credential key "${key}" for broker connector "${id}".`);
      }
      const field = def.credentialFields.find((f) => f.id === key);
      if (!field) throw new Error(`Unknown credential key "${key}" for broker connector "${id}".`);
      if (val === null) {
        if (field.required) {
          throw new Error(`${field.label} is required.`);
        }
        delete nextCreds[key];
        continue;
      }
      if (typeof val !== 'string') {
        throw new Error(`${field.label} must be a string or null.`);
      }
      const trimmed = val.trim();
      if (!trimmed) {
        throw new Error(`${field.label} must be non-empty.`);
      }
      nextCreds[key] = field.format === 'pem' ? normalizePem(trimmed) : trimmed;
      if (field.type === 'secret') tokenSet = true;
    }
  }
  const enabled = body.enabled !== undefined ? body.enabled : existing?.enabled === true;
  if (enabled && !requiredCredentialsComplete(def, nextCreds)) {
    const missing = def.credentialFields.find(
      (f) => f.required && !nextCreds[f.id]?.trim(),
    );
    throw new Error(`${missing?.label ?? 'Required field'} is required.`);
  }
  const next: BrokerConnection = {
    enabled,
    credentials: nextCreds,
  };
  if (existing) next.access_revision = isDeepStrictEqual(existing.credentials, nextCreds) ? existing.access_revision : randomUUID();
  if (existing?.last_sync) next.last_sync = existing.last_sync;
  if (existing?.metrics) next.metrics = existing.metrics;
  map[id] = next;
  persistBrokerConnections(state, map);
  return { view: publicConnectorView(def, next), persisted: true, tokenSet };
}

function requireCompleteOrThrow(def: BrokerConnectorDef, conn: BrokerConnection | undefined): BrokerConnection {
  if (!conn || !requiredCredentialsComplete(def, conn.credentials)) {
    throw new BrokerNotConfiguredError(def.displayName);
  }
  return conn;
}

export function resolveConnectionForSync(
  state: InvestorState,
  id: string,
): { def: BrokerConnectorDef; conn: BrokerConnection } {
  let def: BrokerConnectorDef;
  try {
    def = getBrokerConnector(id);
  } catch {
    throw new UnknownConnectorError(id);
  }
  const map = readBrokerConnections(state);
  const conn = requireCompleteOrThrow(def, map[id]);
  if (conn.enabled !== true) {
    throw new ChannelOffError(def.displayName);
  }
  return { def, conn };
}

function writeLastSync(
  state: InvestorState,
  id: string,
  last_sync: BrokerConnectionLastSync,
  secrets: string[],
): void {
  if (last_sync.ok === false) {
    if (!last_sync.error?.trim()) {
      throw new Error('last_sync.error is required when last_sync.ok is false.');
    }
    last_sync = {
      ...last_sync,
      error: redactSecrets(last_sync.error, secrets),
    };
  } else {
    const { error: _drop, ...okSync } = last_sync;
    last_sync = okSync;
  }
  const map = { ...readBrokerConnections(state) };
  const prev = map[id];
  if (!prev) throw new Error('Broker connection disappeared before recording sync');
  map[id] = { ...prev, last_sync };
  persistBrokerConnections(state, map);
}

export async function syncBrokerConnection(
  snapshot: InvestorSnapshot,
  id: string,
  opts?: { transport?: AdapterTransport; full?:boolean; scheduled?: boolean },
): Promise<{ view: PublicConnectorView; applied: BrokerApplyResult; aggregation?: { status: 'ready' | 'pending' | 'failed' } }> {
  try { return await withBrokerSyncLease(snapshot.state.user.id,id,()=>syncBrokerConnectionUnlocked(snapshot,id,opts)); }
  catch(error) {
    if(opts?.full && error instanceof Error && error.message==='Sync already in progress.') {
      const {readBrokerAccountModel}=await import('./accounts.js');
      const conn=readBrokerAccountModel(snapshot.state).connections[id];
      if(conn)queueFullBrokerSync(snapshot.state.user.id,id,brokerSyncBinding(conn));
    }
    throw error;
  }
}

async function syncBrokerConnectionUnlocked(
  snapshot: InvestorSnapshot,
  id: string,
  opts?: { transport?: AdapterTransport; full?:boolean; scheduled?: boolean },
): Promise<{ view: PublicConnectorView; applied: BrokerApplyResult; aggregation?: { status: 'ready' | 'pending' | 'failed' } }> {
  let { state } = snapshot;
  let intent: ReturnType<typeof beginBrokerSync> | undefined;
  let complete = false;
  const slug = state.user.id;
  if (!slug) throw new Error('Investor state has no user.slug.');
  const broker = getBrokerConnector(id);
  const before = captureBrokerSyncSnapshot(state, broker.channel);
  const key = inflightKey(slug, id);
  if (inflight.has(key)) throw new SyncInProgressError();
  inflight.add(key);
  const at = new Date().toISOString();
  let secrets: string[] = [];
  try {
    const { def, conn } = resolveConnectionForSync(state, id);
    secrets = Object.entries(conn.credentials)
      .filter(([fid]) => def.credentialFields.find((f) => f.id === fid)?.type === 'secret')
      .map(([, v]) => v);
    const {readBrokerAccountModel} = await import('./accounts.js');
    const selected = readBrokerAccountModel(state).connections[id];
    if (opts?.scheduled) {
      const pause = brokerSyncPause(slug, id, selected);
      if (pause) throw new Error(pause);
    }
    intent = beginBrokerSync(slug, id, brokerSyncBinding(selected), opts?.full === true, new Date(), conn.access_revision);
    const adapter = getBrokerAdapter(id);
    let raw: BrokerRawPayload;
    let statement: BrokerStatement;
    let capturedAccountId: string | undefined;
    try {
      const previousHistory = state.broker_history?.[def.channel];
      const accountId = conn.last_sync?.account_id ?? conn.credentials.acc_id ?? conn.credentials.account ?? conn.credentials.account_id ?? previousHistory?.account_id ?? '';
      raw = await adapter.fetchRaw(conn.credentials, { ...opts, accountId:accountId||undefined,channel:def.channel, history: planBrokerHistorySync(previousHistory, accountId, new Date(), intent.full), retainedHistory:previousHistory });
      if (raw.historyDeferred?.pause) pauseBrokerSync(intent, raw.historyDeferred.pause);
      try {
        if (accountId) {
          await captureFetchedBrokerActivity(slug,{brokerId:id,channel:def.channel,accountId},raw,`sync:${randomUUID()}`);
          capturedAccountId = accountId;
        }
        const spec = adapter.usesCsvTables ? loadBrokerParserSpec(slug, id) : null;
        // A saved parser is an explicit user configuration, not a recovery path
        // for failed database writes. Recon never loads specs.
        statement = spec
          ? runCsvTablesSpec(raw.body.toString('utf8'), spec, def.channel)
          : parseBrokerSnapshot(adapter, raw, def.channel);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const triage = archiveBrokerTriage({ slug, connectorId: id, body: raw.body,
          asOf: new Date().toISOString().slice(0, 10), error: message });
        throw new Error(`${message}. Raw statement archived at ${triage.rawPath}.`);
      }
    } catch (error) {
      const reason = syncPauseReason(id, error);
      if (reason) pauseBrokerSync(intent, reason);
      const message = intent.paused ? pauseMessage(intent.paused) : error instanceof Error ? error.message : String(error);
      writeLastSync(state, id, { at, ok: false, error: message }, secrets);
      await saveInvestor(snapshot);
      if (intent.paused) throw new Error(message);
      throw error;
    }
    statement=attachFetchedHistory(raw,statement);
    // First-time legacy connections may only learn the account from the response.
    if (capturedAccountId && capturedAccountId !== statement.account_id) throw new Error('Broker statement account differs from the selected connection.');
    if (!capturedAccountId) await captureFetchedBrokerActivity(slug,{brokerId:id,channel:def.channel,accountId:statement.account_id},raw,`legacy-sync:${at}`);
    const archivePath = archiveBrokerSuccess(slug, id, raw, statement.as_of);
    try { archiveHistoryAttachments(slug,broker.channel,raw); } catch { raw.historyDeferred={reason:'Historical evidence archive unavailable; retry history before advancing its checkpoint.'};statement=deferBrokerHistory(statement); }
    // Portfolio, cash, metrics and success status use the same revision-checked
    // aggregate write. Only optimistic revision conflicts reapply retained evidence.
    let applied: BrokerApplyResult;
    for (let attempt=0;;attempt++) {
      const latest=await loadInvestor(slug);
      const current=resolveConnectionForSync(latest.state,id);
      if(!isDeepStrictEqual(current.conn.credentials,conn.credentials)) throw new Error('Broker connection changed during synchronization; retry.');
      snapshot.state=latest.state;snapshot.revision=latest.revision;state=snapshot.state;
      try {
    applied = await applyBrokerStatement(snapshot, id, statement, raw.body, result => {
      const last_sync: BrokerConnectionLastSync = { at, ok: true, as_of: result.asOf,
        ...(result.positionsAsOf ? {positions_as_of:result.positionsAsOf} : {}),
        ...(result.deferred ? {snapshot_deferred:result.deferred} : {}),
        account_id: result.accountId, lots_upserted: result.lotsUpserted, lots_removed: result.lotsRemoved };
      if (result.skipped.length) last_sync.not_imported = result.skipped.map(formatBrokerSkip);
      writeLastSync(state, id, last_sync, secrets);
    }, undefined, {observedAt:raw.meta?.snapshot_at ?? at,rawDataId:relative(join(resolveDataRoot(),'drive',slug),archivePath).replaceAll('\\','/'),deferHistoryConflicts:true,historyError:raw.historyDeferred?.reason,
      syncPause: intent.paused && pauseMessage(intent.paused), requireCompleteSnapshot:true});
      break;
      } catch(error) { if(!isInvestorRevisionConflict(error)||attempt>=2)throw error; }
    }
    applied.archivePath = archivePath;
    complete = !intent.paused && !applied.deferred?.length && (applied.historyReconciliationDeferred === true || !applied.skipped.some(s=>s.reason===HISTORY_PENDING_REASON));
    finishBrokerSync(intent,complete);
    try {
      await publishBrokerSyncSuccess(slug, state.user.admin === true,
        brokerSyncFacts(def.displayName, def.displayName, before, captureBrokerSyncSnapshot(state, def.channel), applied,
          conn.last_sync?.ok === true));
    } catch (error) {
      console.error('[broker/sync-notification] comparison failed:', error);
    }
    const aggregation = await refreshPortfolioAfterSync(slug);
    return { view: publicConnectorView(def, readBrokerConnections(state)[id]), applied, aggregation };

  } catch (error) {
    await publishBrokerSyncFailure(slug, broker.displayName, broker.displayName,
      redactSecrets(error instanceof Error ? error.message : String(error), secrets));
    throw error;
  } finally {
    inflight.delete(key);
    if (intent) {
      finishBrokerSync(intent, complete);
      const { publishBrokerRetryMetadata } = await import('./connection-metadata.js');
      await publishBrokerRetryMetadata(slug, id, intent.binding, intent.accessRevision);
    }
  }
}

export function writeIbkrConnectionFromTool(state: InvestorState, cfg: IbkrFlexConfig): void {
  const def = getBrokerConnector('ibkr');
  const map = { ...readBrokerConnections(state) };
  const prev = map.ibkr;
  const credentials: Record<string, string> = {
    token: cfg.token.trim(),
    activity_query_id: cfg.activity_query_id.trim(),
  };
  if (!credentials.token) throw new Error('ibkr_flex.token is required.');
  if (!credentials.activity_query_id) throw new Error('ibkr_flex.activity_query_id is required.');
  if (cfg.tradeconf_query_id?.trim()) {
    credentials.tradeconf_query_id = cfg.tradeconf_query_id.trim();
  }
  const next: BrokerConnection = {
    enabled: true,
    credentials,
  };
  if (prev) next.access_revision = isDeepStrictEqual(prev.credentials, credentials) ? prev.access_revision : randomUUID();
  if (prev?.last_sync) next.last_sync = prev.last_sync;
  if (prev?.metrics) next.metrics = prev.metrics;
  map.ibkr = next;
  persistBrokerConnections(state, map);
  void def;
}

export function readIbkrConnectionConfig(state: InvestorState): IbkrFlexConfig {
  const def = getBrokerConnector('ibkr');
  const map = readBrokerConnections(state);
  const conn = map.ibkr;
  if (!conn || !requiredCredentialsComplete(def, conn.credentials)) {
    throw new BrokerNotConfiguredError(def.displayName);
  }
  const cfg: IbkrFlexConfig = {
    token: conn.credentials.token,
    activity_query_id: conn.credentials.activity_query_id,
  };
  if (conn.credentials.tradeconf_query_id) {
    cfg.tradeconf_query_id = conn.credentials.tradeconf_query_id;
  }
  return cfg;
}
