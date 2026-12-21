import {tigerHistoryTime,tigerMarketClock} from './tiger-markets.js';
import { MissingBrokerCredentials, syncPauseReason } from '../brokers/sync-pause.js';
import { historyFailure } from '../brokers/history-fetch.js';
import { brokerRequestSignal } from '../brokers/network.js';
import type { BrokerHistory, BrokerHistorySyncPlan } from '../brokers/history.js';
import { BrokerHttpError, BrokerParseError } from '../brokers/errors.js';
import { shanghaiTimestamp, signTigerRequest, verifyTigerResponse } from './tiger-sign.js';
import {
  envelopeOk,
  type TigerGatewayEnvelope,
  type TigerHttpMethod,
  type TigerRawBundle,
} from './tiger-types.js';

export const TIGER_ALLOW_HOSTS = new Set([
  'cg.play-analytics.com',
  'openapi.tigerfintech.com',
  'openapi-sandbox.tigerfintech.com',
  'openapi.tradeup.com',
]);

const GARDEN_URL = 'https://cg.play-analytics.com';

const FALLBACK = {
  liveCommon: 'https://openapi.tigerfintech.com/gateway',
  liveHkg: 'https://openapi.tigerfintech.com/hkg/gateway',
  paperCommon: 'https://openapi-sandbox.tigerfintech.com/gateway',
  paperHkg: 'https://openapi-sandbox.tigerfintech.com/hkg/gateway',
} as const;

const HKG_LICENSES = new Set(['TBSG', 'TBNZ', 'TBHK']);

export interface TigerCredentials {
  tiger_id: string;
  account: string;
  license: string;
  private_key: string;
  token?: string;
  secret_key?: string;
}

export function isPaperAccountId(account: string): boolean {
  return /^\d{17}$/.test(account.trim());
}

function hostnameOf(url: string): string {
  return new URL(url).hostname;
}

function allowlistedGateway(url: string): string | null {
  try {
    const u = new URL(url);
    if (!TIGER_ALLOW_HOSTS.has(u.hostname)) return null;
    if (u.protocol !== 'https:') return null;
    if (!u.pathname || u.pathname === '/') u.pathname = '/gateway';
    return u.toString().replace(/\/$/, '');
  } catch {
    return null;
  }
}

function fallbackGateway(license: string, paper: boolean): string {
  const hkg = HKG_LICENSES.has(license.toUpperCase());
  if (paper) return hkg ? FALLBACK.paperHkg : FALLBACK.paperCommon;
  return hkg ? FALLBACK.liveHkg : FALLBACK.liveCommon;
}

export function parseGardenGateways(body: unknown, paper: boolean, license: string): string | null {
  const items = Array.isArray(body)
    ? body
    : body && typeof body === 'object' && Array.isArray((body as { items?: unknown }).items)
      ? (body as { items: unknown[] }).items
      : null;
  if (!items) return null;
  const licenseKey = license.toUpperCase();
  const want = paper
    ? [`${licenseKey}-PAPER`, 'COMMON']
    : [licenseKey, 'COMMON'];
  const field = paper ? 'openapi-sandbox' : 'openapi';
  for (const key of want) {
    for (const item of items) {
      if (item == null || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      if (String(rec.license ?? rec.name ?? rec.key ?? '') !== key && rec[key] == null) {
        const nested = rec[key];
        if (typeof nested === 'string') {
          const ok = allowlistedGateway(nested);
          if (ok) return ok;
        }
        continue;
      }
      const url = rec[field] ?? rec.openapi ?? rec.url;
      if (typeof url === 'string') {
        const ok = allowlistedGateway(url);
        if (ok) return ok;
      }
    }
  }
  return null;
}

export async function resolveTigerGateway(args: {
  license: string;
  paper: boolean;
  fetchImpl: typeof fetch;
}): Promise<string> {
  const fallback = fallbackGateway(args.license, args.paper);
  const garden =
    args.license.toUpperCase() === 'TBUS'
      ? `${GARDEN_URL}?appName=tradeup`
      : GARDEN_URL;
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 1000);
    const res = await args.fetchImpl(garden, { signal: ac.signal });
    clearTimeout(timer);
    if (!res.ok) return fallback;
    const json: unknown = await res.json();
    return parseGardenGateways(json, args.paper, args.license) ?? fallback;
  } catch {
    return fallback;
  }
}

function compactJson(value: unknown): string {
  return JSON.stringify(value);
}

export async function tigerExecute(args: {
  gateway: string;
  credentials: TigerCredentials;
  method: TigerHttpMethod;
  version?: string;
  signal?: AbortSignal;
  biz: Record<string, unknown>;
  fetchImpl: typeof fetch;
  timestamp?: string;
}): Promise<TigerGatewayEnvelope> {
  const host = hostnameOf(args.gateway);
  if (!TIGER_ALLOW_HOSTS.has(host)) {
    throw new BrokerHttpError(`Tiger gateway host ${host} is not allow-listed.`);
  }
  const params: Record<string, string> = {
    tiger_id: args.credentials.tiger_id,
    method: args.method,
    charset: 'UTF-8',
    sign_type: 'RSA',
    timestamp: args.timestamp ?? shanghaiTimestamp(),
    version: args.version ?? '1.0',
    biz_content: compactJson(args.biz),
  };
  if (args.credentials.token) params.access_token = args.credentials.token;
  if (args.credentials.secret_key) params.secret_key = args.credentials.secret_key;
  params.sign = signTigerRequest(params, args.credentials.private_key);
  const res = await args.fetchImpl(args.gateway, {
    method: 'POST',
    signal: brokerRequestSignal(args.signal),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  if (!res.ok) {
    throw new BrokerHttpError(`Tiger ${args.method} HTTP ${res.status}`, String(res.status));
  }
  const history = args.method === 'orders' || args.method === 'order_transactions' || args.method === 'fund_details';
  const exactFields = new Set(['id', 'orderId', 'accountId', 'filledQuantity', 'filledPrice',
    'amount', 'filledAmount', 'commission', 'gst', 'avgFillPrice', 'avgFilledPrice', 'limitPrice', 'totalQuantity', 'ratio', 'strike', 'multiplier', 'total', 'originalAmount', 'afterDiscountAmount']);
  const parse = (text: string) => JSON.parse(text, (key, value, context?: { source?: string }) => {
    const positionIdentity=args.method==='positions'&&key==='contractId';
    if ((!history || !exactFields.has(key))&&!positionIdentity || typeof value !== 'number') return value;
    if (context?.source && /^-?\d+(?:\.\d+)?$/.test(context.source)) return context.source;
    if ((positionIdentity||['id', 'orderId', 'accountId'].includes(key)) && !Number.isSafeInteger(value)) {
      throw new BrokerParseError('Tiger history ID cannot be read without precision loss.');
    }
    return String(value);
  });
  const json = parse(await res.text()) as TigerGatewayEnvelope;
  if (typeof json.sign === 'string' && json.sign) {
    const sign = json.sign;
    // Tiger signs the original request timestamp, not the response JSON.
    // Match TigerOpenClient.__parse_response in the official Python SDK.
    const content = params.timestamp;
    if (!verifyTigerResponse({ hostname: host, content, sign })) {
      throw new BrokerHttpError(`Tiger ${args.method} response signature is invalid.`);
    }
  }
  if (String(json.code) === '2400') throw new BrokerHttpError('Tiger rejected the access token.', '2400');
  // Tiger may encode data as a JSON string (as handled by TigerResponse in its SDK).
  if (typeof json.data === 'string') {
    try {
      json.data = parse(json.data);
    } catch {
      throw new BrokerHttpError(`Tiger ${args.method} response data is not valid JSON.`);
    }
  }
  return json;
}

/** Complete, exact account cash evidence. Optional failure never erases primary history. */
export async function fetchTigerFundDetails(args: {
  gateway:string; credentials:TigerCredentials; fetchImpl:typeof fetch; timestamp?:string;
}, from:string, through:string, segments:string[] = ['SEC']) {
  const evidence={from,through,segments:[...segments],complete:false,gaps:[] as string[],rows:[] as Record<string,unknown>[]};
  const ids=new Set<string>();
  try {
    let start=0, expectedPage=1;
    let pageCount:number|undefined;
    let itemCount:number|undefined;
    for (;;) {
      if(start) await new Promise(resolve=>setTimeout(resolve,6100)); // Broker quota: ten calls/minute.
      const env=await tigerExecute({...args,method:'fund_details',biz:{account:args.credentials.account,
        seg_types:segments,fund_type:'ALL',lang:'en_US',start_date:from.slice(0,10),end_date:through.slice(0,10),start,limit:100}});
      if(!envelopeOk(env))throw new Error('Fund detail query failed');
      const data=env.data as {items?:Record<string,unknown>[];page?:number;pageCount?:number;itemCount?:number};
      if(data?.page===1&&data.pageCount===0&&data.itemCount===0&&Array.isArray(data.items)&&!data.items.length){evidence.complete=true;break;}
      if(!Array.isArray(data?.items)||!Number.isSafeInteger(data.page)||!Number.isSafeInteger(data.pageCount)||
        data.page!==expectedPage||data.pageCount!<data.page!||pageCount!==undefined&&data.pageCount!==pageCount)throw new Error('Incomplete fund detail pagination');
      pageCount=data.pageCount;
      if(data.itemCount!==undefined){
        if(!Number.isSafeInteger(data.itemCount)||data.itemCount<0||itemCount!==undefined&&data.itemCount!==itemCount)throw new Error('Fund detail total changed during pagination');
        itemCount=data.itemCount;
      }
      for(const row of data.items){
        if(!row||typeof row!=='object'||Array.isArray(row)||typeof row.id!=='string'||!row.id||ids.has(row.id))throw new Error('Repeated or invalid fund detail record');
        ids.add(row.id);evidence.rows.push(row);
      }
      if(data.page===data.pageCount){
        if(itemCount!==undefined&&evidence.rows.length!==itemCount)throw new Error('Fund detail returned count differs from reported total');
        evidence.complete=true;break;
      }
      if(!data.items.length)throw new Error('Fund detail pagination did not advance');
      start+=data.items.length;expectedPage++;
    }
  } catch (error) {
    if (syncPauseReason('tiger', error)) throw error;
    evidence.gaps.push(error instanceof Error ? error.message : 'Fund detail retrieval failed');
  }
  return evidence;
}

async function fetchOptionHistory(args: {
  gateway: string; credentials: TigerCredentials; fetchImpl: typeof fetch; timestamp?: string;
}, plan?: BrokerHistorySyncPlan, ordersOnly=false): Promise<NonNullable<TigerRawBundle['option_history']>> {
  const start = plan ? Date.parse(plan.from) : 946684800000;
  const end = plan ? Date.parse(plan.through) : Date.now();
  async function pages(method: 'orders' | 'order_transactions', limit: number, secType = 'OPT') {
    const rows: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    let token = '';
    for (let page = 0; ; page++) {
      // order_transactions is limited to 60 requests/minute. Orders allow 120.
      if (page) await new Promise(resolve => setTimeout(resolve, method === 'orders' ? 500 : 1000));
      const env = await tigerExecute({ ...args, method, biz: {
        account: args.credentials.account, sec_type: method === 'orders' ? 'ALL' : secType,
        start_date: start, end_date: end, limit, page_token: token,
      } });
      if (!envelopeOk(env)) throw new BrokerHttpError(`Tiger ${method} history failed: ${env.message ?? env.code}`, String(env.code));
      const data = env.data as { items?: unknown; nextPageToken?: unknown } | undefined;
      if (!Array.isArray(data?.items) || data.items.some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
        throw new BrokerParseError(`Tiger ${method} history response is incomplete.`);
      }
      rows.push(...data.items as Record<string, unknown>[]);
      if (data.nextPageToken == null || data.nextPageToken === '') break;
      if (typeof data.nextPageToken !== 'string' || seen.has(data.nextPageToken)) {
        throw new BrokerParseError(`Tiger ${method} history pagination did not advance.`);
      }
      seen.add(data.nextPageToken);
      token = data.nextPageToken;
    }
    return rows;
  }
  const orders = await pages('orders', 300);
  const transactions = ordersOnly ? [] : plan ? [...await pages('order_transactions',100,'STK'), ...await pages('order_transactions',100,'OPT')] : await pages('order_transactions', 100);
  return { start, end, orders, transactions };
}

function skippedSleeve(env: TigerGatewayEnvelope): TigerGatewayEnvelope {
  return {
    code: env.code,
    message: env.message,
    data: { items: [] },
  };
}

function accountKindFromManaged(
  env: TigerGatewayEnvelope | null,
  account: string,
): TigerRawBundle['account_kind'] {
  const data = env?.data;
  const items = Array.isArray(data)
    ? data
    : data && typeof data === 'object' && Array.isArray((data as { items?: unknown }).items)
      ? (data as { items: unknown[] }).items
      : [];
  for (const item of items) {
    if (item == null || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (String(rec.account ?? '') !== account) continue;
    const t = String(rec.account_type ?? rec.accountType ?? '').toUpperCase();
    if (t === 'PAPER') return 'paper';
    if (t === 'GLOBAL') return 'global';
    if (t === 'STANDARD' || t === 'PRIME') return 'prime';
  }
  if (isPaperAccountId(account)) return 'paper';
  if (account.toUpperCase().startsWith('U')) return 'global';
  return 'prime';
}

export async function fetchTigerRawBundle(
  credentials: TigerCredentials,
  opts?: { fetchImpl?: typeof fetch; timestamp?: string; gateway?: string; history?: BrokerHistorySyncPlan; retainedHistory?:BrokerHistory; snapshotOnly?: boolean },
): Promise<TigerRawBundle> {
  if (credentials.license.toUpperCase() === 'TBHK' && !credentials.token?.trim()) {
    throw new MissingBrokerCredentials(
      'TBHK license requires a token. Generate it on the developer portal and paste it (expires ~30 days).',
    );
  }
  const fetchImpl = opts?.fetchImpl ?? fetch;
  const paperGuess = isPaperAccountId(credentials.account);
  const gateway =
    opts?.gateway ??
    (await resolveTigerGateway({
      license: credentials.license,
      paper: paperGuess,
      fetchImpl,
    }));
  const account = credentials.account;
  let managed: TigerGatewayEnvelope | null = null;
  try {
    managed = await tigerExecute({
      gateway,
      credentials,
      method: 'accounts',
      biz: { account },
      fetchImpl,
      timestamp: opts?.timestamp,
    });
    if (!envelopeOk(managed)) managed = null;
  } catch (error) {
    if (syncPauseReason('tiger', error)) throw error;
    managed = null;
  }
  const account_kind = accountKindFromManaged(managed, account);
  const assetMethod: 'assets' | 'prime_assets' =
    account_kind === 'global' ? 'assets' : 'prime_assets';
  const assetsEnv = await tigerExecute({
    gateway,
    credentials,
    method: assetMethod,
    biz:
      assetMethod === 'prime_assets'
        ? { account, base_currency: 'USD', consolidated: true }
        : { account, segment: true, market_value: true },
    fetchImpl,
    timestamp: opts?.timestamp,
  });
  if (!envelopeOk(assetsEnv)) {
    throw new BrokerHttpError(
      `Tiger ${assetMethod} failed: ${assetsEnv.message ?? assetsEnv.code}`,
      String(assetsEnv.code),
    );
  }
  async function positions(secType: 'STK' | 'OPT' | 'FUND'): Promise<TigerGatewayEnvelope> {
    const env = await tigerExecute({
      gateway,
      credentials,
      method: 'positions',
      biz: { account, sec_type: secType, currency: 'ALL', market: 'ALL' },
      fetchImpl,
      timestamp: opts?.timestamp,
    });
    if (secType === 'STK' && !envelopeOk(env)) {
      throw new BrokerHttpError(
        `Tiger positions STK failed: ${env.message ?? env.code}`,
        String(env.code),
      );
    }
    if (!envelopeOk(env)) return skippedSleeve(env);
    return env;
  }
  const STK = await positions('STK');
  const OPT = await positions('OPT');
  const FUND = await positions('FUND');
  const optionRows = Array.isArray(OPT.data) ? OPT.data :
    OPT.data && typeof OPT.data === 'object' ? (OPT.data as { items?: unknown }).items : undefined;
  const hasOptions = envelopeOk(OPT) && Array.isArray(optionRows) && optionRows.length > 0;
  const snapshot: TigerRawBundle = {
    schema: 'invage.tiger.raw.v1', fetched_at: new Date().toISOString(), gateway, account,
    license: credentials.license, account_kind, managed_accounts: managed,
    assets: { method: assetMethod, envelope: assetsEnv }, positions: { STK, OPT, FUND },
  };
  if (opts?.snapshotOnly) return snapshot;
  try {
  const retained=opts?.retainedHistory;
  if(retained&&(retained.account_id!==account||retained.broker_id!=='tiger'))throw new BrokerParseError('Tiger retained fee history scope mismatch');
  const pending=retained?.executions.some(e=>e.fee_cash===null||e.instrument==='option'&&e.multiplier===null)??false;
  const plan=opts?.history&&retained&&pending&&retained.sync.from<opts.history.from?{...opts.history,from:retained.sync.from}:opts?.history;
  const history:TigerRawBundle['history'] = plan ? account_kind === 'global'
    ? { ...await fetchOptionHistory({gateway,credentials,fetchImpl,timestamp:opts?.timestamp},plan,true),mode:plan.mode,gaps:[{kind:'coverage' as const,reference:null,reason:'Tiger Global execution history is not supported by order_transactions.'}] }
    : { ...await fetchOptionHistory({gateway,credentials,fetchImpl,timestamp:opts?.timestamp},plan),mode:plan.mode,gaps:[] } : undefined;
  snapshot.history = history;
  // An execution can outlive its parent in Tiger's order archive. Detail
  // requests enrich the already fetched pages and must not invalidate them.
  async function orderDetail(id: string): Promise<Record<string, unknown> | undefined> {
    await new Promise(resolve => setTimeout(resolve, 550));
    const response = await tigerExecute({ gateway, credentials, fetchImpl, method: 'orders',
      biz: { account, id, show_charges: true }, timestamp: opts?.timestamp,
    }).catch(error => {
      if (syncPauseReason('tiger', error)) throw error;
      return undefined;
    });
    if (!response || !envelopeOk(response)) return;
    const data = response.data as Record<string, unknown> | null;
    const rows = Array.isArray(data?.items) ? data.items : [data];
    return rows.find(row => row?.id != null && String(row.id) === id &&
      String(row.accountId ?? row.account) === account);
  }
  if(history && account_kind !== 'global'){
    const existing=new Set(history.orders.map(row=>String(row.id)));
    for(const id of new Set(history.transactions.map(row=>String(row.orderId))))if(!existing.has(id)){
      const parent = await orderDetail(id);
      if (parent) history.orders.push(parent);
      else history.gaps.push({kind:'orders',reference:id,reason:'Execution parent order unavailable.'});
    }
  }
  const option_history = !opts?.history && hasOptions && account_kind !== 'global'
    ? await fetchOptionHistory({ gateway, credentials, fetchImpl, timestamp: opts?.timestamp }) : undefined;
  snapshot.option_history = option_history;
  // The list already reports commission and GST. Query individual orders only
  // to recover missing totals; avoid an extra request per historical fill.
  for (const h of [history, option_history]) if (h) {
    for (const order of h.orders) {
      if (!(Number(order.filledQuantity) > 0) || order.commission != null && order.gst != null) continue;
      const detail = await orderDetail(String(order.id));
      if (detail) {
        for (const field of ['commission','gst','commissionCurrency','charges']) if (detail[field] != null) order[field] = detail[field];
      } else {
        if (history && h === history) history.gaps.push({kind:'coverage',reference:String(order.id),reason:'Tiger order fee itemization unavailable; reported order totals retained when present.'});
      }
    }
  }
  if(history&&account_kind!=='global'){
    history.fund_details=await fetchTigerFundDetails({gateway,credentials,fetchImpl,timestamp:opts?.timestamp},
      new Date(history.start).toISOString(),new Date(history.end).toISOString(),['SEC','FUT','FUND']);
  }
    return { ...snapshot, ...(history ? { history } : {}), ...(option_history ? { option_history } : {}) };
  } catch (error) {
    return { ...snapshot, ...historyFailure('tiger', 'Tiger', error) };
  }
}
