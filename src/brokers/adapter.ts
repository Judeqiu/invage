import { deferredHistoryReason } from './history-fetch.js';
/**
 * Per-connector fetch/parse. Catalog id selects the adapter.
 * Apply stays in applyBrokerStatement; csv_tables stays in syncBrokerConnection.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveDataRoot } from 'utarus';
import { archiveXml } from '../ibkr/flex-apply.js';
import { ibkrFlexAdapter } from '../ibkr/flex-adapter.js';
import type { FlexTransport } from '../ibkr/flex-client.js';
import { moomooAdapter } from '../moomoo/moomoo-adapter.js';
import { futubullAdapter } from '../futubull/futubull-adapter.js';
import { tigerAdapter } from '../tiger/tiger-adapter.js';
import { webullAdapter } from '../webull/webull-adapter.js';
import { getBrokerConnector } from './catalog.js';
import { HISTORY_PENDING_REASON, type BrokerStatement } from './statement.js';
import { assertBrokerHistory, type BrokerHistory, type BrokerHistorySyncPlan } from './history.js';

export type BrokerRawKind = 'xml' | 'json' | 'text';

export interface BrokerRawPayload {
  historyDeferred?: { reason: string; pause?: import('./sync-pause.js').SyncPauseReason };
  history?: BrokerHistory;
  historyUnavailable?: {broker_id:string;channel:string;plan:BrokerHistorySyncPlan;reason:string};
  historyAttachments?: Array<{ body:Buffer; kind:'xml'|'json' }>;
  kind: BrokerRawKind;
  /** IBKR: Flex XML. Later vendors: versioned *RawBundle JSON. */
  body: Buffer;
  /** Method list, gateway host — never secrets. */
  meta?: Record<string, string>;
}

export type AdapterTransport =
  | { kind: 'ibkr'; flex: FlexTransport }
  | { kind: 'http'; fetch: typeof fetch };

export interface BrokerConnectorAdapter {
  readonly id: string;
  /** Only IBKR is true. Non-IBKR adapters must not call loadBrokerParserSpec. */
  readonly usesCsvTables: boolean;
  fetchRaw(
    credentials: Record<string, string>,
    opts?: { transport?: AdapterTransport; history?: BrokerHistorySyncPlan; accountId?:string; channel?:string; retainedHistory?:BrokerHistory; snapshotOnly?: boolean },
  ): Promise<BrokerRawPayload>;
  parseToStatement(raw: BrokerRawPayload, channel: string, includeHistory?: boolean): BrokerStatement;
}

export const adapters: Record<string, BrokerConnectorAdapter> = {
  ibkr: ibkrFlexAdapter,
  tiger: tigerAdapter,
  moomoo: moomooAdapter,
  futubull: futubullAdapter,
  webull: webullAdapter,
};

export function getBrokerAdapter(id: string): BrokerConnectorAdapter {
  getBrokerConnector(id);
  const ad = adapters[id];
  if (!ad) {
    throw new Error(`Broker connector "${id}" has no fetch adapter.`);
  }
  return ad;
}

export function archiveBrokerSuccess(
  slug: string,
  id: string,
  raw: BrokerRawPayload,
  asOf: string,
): string {
  if (id === 'ibkr') return archiveXml(slug, raw.body, asOf);
  if (id === 'tiger' || id === 'moomoo' || id === 'futubull' || id === 'webull') {
    const dir = join(resolveDataRoot(), 'drive', slug, `${id}-raw`);
    mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = join(dir, `snapshot-${asOf}-${stamp}.json`);
    writeFileSync(file, raw.body);
    return file;
  }
  throw new Error(`No success archive path for broker connector "${id}".`);
}

/** Historical reports are evidence only; their old snapshots never replace current holdings. */
export function attachFetchedHistory(raw:BrokerRawPayload,statement:BrokerStatement):BrokerStatement {
  if(raw.historyDeferred) return deferBrokerHistory(statement);
  if(raw.historyUnavailable){const issue=raw.historyUnavailable;return {...statement,history:assertBrokerHistory({broker_id:issue.broker_id,channel:issue.channel,account_id:statement.account_id,executions:[],orders:[],sync:{...issue.plan,version:1,historical_imported:false,status:'partial',full_history_synced:false,fees:'unavailable',gaps:[{kind:'coverage',reference:null,reason:issue.reason}]}})};}
  if(!raw.history||raw.history.account_id!==statement.account_id)return statement;
  return {...statement,history:raw.history,...(raw.history.broker_id==='ibkr'?{option_executions:[]}: {})};
}
export function archiveHistoryAttachments(slug:string,channel:string,raw:BrokerRawPayload):void {
  if(!raw.historyAttachments?.length)return;
  const dir=join(resolveDataRoot(),'drive',slug,'broker-sync',channel,'history');mkdirSync(dir,{recursive:true,mode:0o700});
  const stamp=new Date().toISOString().replace(/[:.]/g,'-');
  raw.historyAttachments.forEach((item,index)=>writeFileSync(join(dir,`${stamp}-${index}.${item.kind}`),item.body,{mode:0o600,flag:'wx'}));
}

/** A historical parser fault must not discard a separately valid account snapshot. */
export function parseBrokerSnapshot(adapter: BrokerConnectorAdapter, raw: BrokerRawPayload, channel: string): BrokerStatement {
  if (raw.historyDeferred) {
    const snapshot = adapter.parseToStatement(raw, channel, false);
    return deferBrokerHistory(snapshot);
  }
  try { return adapter.parseToStatement(raw, channel); }
  catch (original) {
    // Adapters that cannot independently validate current data will throw again.
    let snapshot: BrokerStatement;
    try { snapshot = adapter.parseToStatement(raw, channel, false); } catch { throw original; }
    raw.historyDeferred = {reason: deferredHistoryReason(adapter.id, original)};
    return deferBrokerHistory(snapshot);
  }
}

export function deferBrokerHistory(statement: BrokerStatement): BrokerStatement {
  return {...statement,history:undefined,option_executions:undefined,option_events:undefined,
    skipped:statement.skipped.some(s=>s.reason===HISTORY_PENDING_REASON) ? statement.skipped : [...statement.skipped,{kind:'event',reason:HISTORY_PENDING_REASON}]};
}
