import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { SaxesParser } from 'saxes';
import { assertUserId, resolveDataRoot } from 'utarus';
import { PEER_CATALOG } from '../agents/roster.js';
import { FlexHttpError } from '../ibkr/flex-client.js';
import { FlexProtocolError } from '../ibkr/flex-parse.js';
import { flexTradeIsOption } from '../ibkr/flex-trade-values.js';
import { brokerRawDataFile, fetchRawData } from '../raw-data/store.js';
import type { InvestorState } from '../state/portfolio-state.js';
import { publicBrokerAccounts, readBrokerAccountModel, sourceFields } from './accounts.js';
import { readBrokerHistoryReports } from './activity-store.js';
import { BROKER_CATALOG } from './catalog.js';
import { redactSecrets } from './connections.js';
import { BrokerHttpError } from './errors.js';
import { brokerSyncBinding } from './sync-retries.js';
import { getBrokerSyncRun, listBrokerSyncRuns } from './sync-history.js';

export type BrokerHelpScope = { connectionId: unknown; runId?: unknown; actionUnconfirmed?: boolean }
  | { sourceId: unknown } | { brokerId: unknown };
export type BrokerHelpOperation = 'setup' | 'save_access' | 'discover_accounts' | 'create_account' |
  'save_account' | 'check_token' | 'create_token' | 'preview' | 'sync' | 'full_sync';
type BrokerHelpAttempt = { error?: unknown; privateInput?: unknown; raw?: Buffer; runId?: string; discoveredAccounts?: number;
  previewPassed?: boolean; notices?: string[]; historyDeferred?: boolean };
type BrokerSetupStage = 'access' | 'account' | 'select_account' | 'preview' | 'import';

function bindingFingerprint(conn: Parameters<typeof brokerSyncBinding>[0]) {
  return createHash('sha256').update(brokerSyncBinding(conn)).digest('hex');
}

function receiptPath(userId: string, id: string) {
  assertUserId(userId);
  return join(resolveDataRoot(), 'broker-help', userId, id + '.json');
}

/** Summarize the broker's response structure. Values, identifiers and raw text stay in the source archive. */
function responseShape(brokerId: string, raw: Buffer, accountId?: string) {
  const text = raw.toString('utf8');
  if (brokerId === 'ibkr') {
    const sections = { OpenPositions: 0, CashReport: 0, EquitySummaryInBase: 0, Trades: 0 };
    const cash = { rows: 0, withCurrency: 0, withEndingCash: 0 };
    const positions = { rows: 0, withPosition: 0, withQuantity: 0, optionRows: 0, optionsWithMultiplier: 0 };
    const trades = { optionRows: 0, executionRows: 0, missingLevelOfDetail: 0, missingTradeId: 0, missingDateTime: 0 };
    try {
      const parser = new SaxesParser();
      parser.on('doctype', () => { throw new Error('Flex XML must not contain DOCTYPE'); });
      let statements = 0;
      let matchingStatements = 0;
      let include = !accountId;
      const path: string[] = [];
      parser.on('opentag', ({ name, attributes }) => {
        const parent = path.at(-1);
        path.push(name);
        if (name === 'FlexStatement') {
          statements++;
          include = !accountId || attributes.accountId === accountId;
          if (include) matchingStatements++;
        }
        if (!include) return;
        if (Object.hasOwn(sections, name)) sections[name as keyof typeof sections]++;
        if (name === 'CashReportCurrency') {
          cash.rows++;
          if (attributes.currency?.trim()) cash.withCurrency++;
          if (attributes.endingCash?.trim()) cash.withEndingCash++;
        } else if (name === 'OpenPosition') {
          positions.rows++;
          if (attributes.position?.trim()) positions.withPosition++;
          if (attributes.quantity?.trim()) positions.withQuantity++;
          if (attributes.assetCategory === 'OPT' || attributes.assetCategory === 'FOP') {
            positions.optionRows++;
            if (attributes.multiplier?.trim()) positions.optionsWithMultiplier++;
          }
        } else if (name === 'Trade' && parent === 'Trades' &&
            (!attributes.accountId || !accountId || attributes.accountId === accountId) && flexTradeIsOption(attributes)) {
          trades.optionRows++;
          const level = attributes.levelOfDetail;
          if (level === 'EXECUTION') trades.executionRows++;
          if (!level?.trim()) trades.missingLevelOfDetail++;
          if (level === 'EXECUTION' || !level?.trim()) {
            if (!attributes.tradeID?.trim()) trades.missingTradeId++;
            if (!attributes.dateTime?.trim()) trades.missingDateTime++;
          }
        }
      });
      parser.on('closetag', ({ name }) => {
        path.pop();
        if (name === 'FlexStatement') include = !accountId;
      });
      parser.write(text).close();
      return { format: 'XML', statements, matchingStatements, sections, cash, positions, trades };
    } catch {
      return { format: 'unreadable XML' };
    }
  }
  try {
    const body: unknown = JSON.parse(text);
    if (body === null || typeof body !== 'object' || Array.isArray(body)) return { format: 'JSON' };
    // These are endpoint keys in the adapters' archived envelopes, never broker data fields.
    const sectionNames = ['accounts', 'authorized', 'managed_accounts', 'positions', 'funds', 'assets',
      'balances', 'fund_positions', 'history', 'option_history', 'fills_history', 'orders_history'];
    return { format: 'JSON', sections: sectionNames.filter(name => Object.hasOwn(body, name)) };
  } catch {
    return { format: 'unreadable JSON' };
  }
}

function storedResponse(userId: string, channel: string, brokerId: string, rawId: string, accountId?: string) {
  try {
    const file = brokerRawDataFile(userId, channel, rawId);
    if (!file) return { archived: false };
    const chunks: Buffer[] = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const page = fetchRawData(userId, file.id, file.version, offset, 65536, 'base64');
      chunks.push(Buffer.from(page.content, 'base64'));
      offset = page.next_offset;
    }
    return { archived: true, ...responseShape(brokerId, Buffer.concat(chunks), accountId) };
  } catch {
    return { archived: false };
  }
}

function providerFailure(error: unknown) {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if (cause instanceof FlexHttpError || cause instanceof FlexProtocolError) return { providerCode: cause.code };
    if (cause instanceof BrokerHttpError) return { providerCode: cause.vendorCode };
  }
  return {};
}

function stringValues(value: unknown): string[] {
  return typeof value === 'string' ? [value, value.trim()] : value && typeof value === 'object'
    ? Object.values(value).flatMap(stringValues) : [];
}

function brokerHelpEvidence(owner: string, state: InvestorState | undefined, scope: BrokerHelpScope, operation: BrokerHelpOperation,
  attempt?: BrokerHelpAttempt) {
  const model = state && readBrokerAccountModel(state);
  const connectionId = 'connectionId' in scope && typeof scope.connectionId === 'string' ? scope.connectionId : undefined;
  const conn = connectionId && model && Object.hasOwn(model.connections, connectionId) ? model.connections[connectionId] : undefined;
  if ('connectionId' in scope && !conn) return null;
  const sourceId = conn?.source_id ?? ('sourceId' in scope && typeof scope.sourceId === 'string' ? scope.sourceId : undefined);
  const source = sourceId && model && Object.hasOwn(model.sources, sourceId) ? model.sources[sourceId] : undefined;
  if ('sourceId' in scope && !source) return null;
  const brokerId = conn?.broker_id ?? source?.broker_id ?? ('brokerId' in scope ? scope.brokerId : undefined);
  const broker = BROKER_CATALOG.find(def => def.id === brokerId);
  if (!broker) return null;

  const view = state && conn && publicBrokerAccounts(state).connections.find(account => account.id === connectionId);
  const explicitRun = 'runId' in scope ? scope.runId : undefined;
  const requestedRun = explicitRun === undefined ? attempt?.runId : explicitRun;
  if (requestedRun !== undefined && (!conn || typeof requestedRun !== 'string')) return null;
  const currentAccount = !!view && !attempt && requestedRun === undefined;
  const lastSync = view?.last_sync;
  const latestRun = conn && currentAccount ? listBrokerSyncRuns(owner, conn.channel, 0, 1).runs[0] : undefined;
  const run = conn && (typeof requestedRun === 'string' ? getBrokerSyncRun(owner, conn.channel, requestedRun)
    : latestRun && (!lastSync || Date.parse(latestRun.at) >= Date.parse(lastSync.at)) ? latestRun : undefined);
  if (requestedRun !== undefined && !run) return null;
  const currentSync = lastSync && (run ? lastSync.at === run.at : currentAccount) ? lastSync : undefined;
  const sync = run ? { at: run.at, trigger: run.trigger, ok: run.ok, statementDate: run.as_of }
    : currentSync && { at: currentSync.at, trigger: undefined, ok: currentSync.ok, statementDate: currentSync.as_of };
  const actionUnconfirmed = currentAccount && 'actionUnconfirmed' in scope && scope.actionUnconfirmed === true;
  const needsSetup = view?.status === 'needs_setup';
  let setupStage: BrokerSetupStage | undefined;
  if (operation === 'setup') setupStage = source ? 'account' : 'access';
  if (currentAccount && !actionUnconfirmed && needsSetup) {
    const accessFields = sourceFields(broker);
    setupStage = broker.credentialFields.some(field =>
      field.required && accessFields.has(field.id) && !source?.credentials[field.id]) ? 'access' : 'account';
  }
  if (currentAccount && !actionUnconfirmed && view?.status === 'ready' && !sync) setupStage = 'preview';
  if (operation === 'discover_accounts' && (attempt?.discoveredAccounts ?? 0) > 0) setupStage = 'select_account';
  if (operation === 'preview' && attempt?.previewPassed) setupStage = 'import';
  const mode = currentAccount && !actionUnconfirmed && !setupStage && !view?.sync_retry
    && sync?.ok !== false && !currentSync?.snapshot_deferred?.length && !currentSync?.not_imported?.length
    ? 'health_check' : 'troubleshooting';

  const privateValues = [...new Set([
    ...stringValues(source?.credentials), ...stringValues(conn?.config), ...stringValues(attempt?.privateInput),
    conn?.account_id, conn?.label, run?.account_id, owner,
  ].filter((value): value is string => !!value))].sort((a, b) => b.length - a.length);
  const redactions = [...new Set(privateValues.flatMap(value => [
    value, JSON.stringify(value).slice(1, -1), new URLSearchParams({ value }).toString().slice('value='.length),
  ]))].sort((a, b) => b.length - a.length);
  const clean = (value: string) => redactSecrets(value, redactions);
  const error = attempt?.error;
  const providerCode = providerFailure(error).providerCode;
  const errorMessage = error instanceof Error ? error.message : run?.error ?? currentSync?.error;
  const remoteResponse = attempt?.raw ? { archived: false, ...responseShape(broker.id, attempt.raw, conn?.account_id) }
    : mode === 'troubleshooting' && conn && run?.raw_data_id
      ? storedResponse(owner, conn.channel, broker.id, run.raw_data_id, conn.account_id) : undefined;
  const usesOpenD = broker.id === 'futubull' && !!source?.credentials.opend_port && !source.credentials.app_key;
  const isFlexStatement = !!remoteResponse && 'matchingStatements' in remoteResponse && !!remoteResponse.matchingStatements;
  const documentation = usesOpenD ? 'https://openapi.futunn.com/futu-api-doc/en/opend/opend-intro.html'
    : isFlexStatement ? 'https://www.ibkrguides.com/clientportal/performanceandstatements/activityflex.htm'
    : setupStage === 'account' && broker.helpPrompt ? broker.helpPrompt.documentation : broker.helpHref;
  const facts = {
    broker: broker.displayName,
    brokerId: broker.id,
    mode,
    transport: broker.id === 'futubull' ? usesOpenD ? 'OpenD' : 'Cloud OpenAPI' : undefined,
    documentation,
    step: operation === 'sync' && currentAccount && (needsSetup || (!sync && !actionUnconfirmed)) ? 'setup' : operation,
    setup: setupStage ? {
      stage: setupStage,
      ...(usesOpenD ? {} : { steps: broker.helpSteps, notes: broker.helpNotes }),
      prompt: broker.helpPrompt,
    } : undefined,
    capturedAt: new Date().toISOString(),
    actionUnconfirmed: actionUnconfirmed || undefined,
    failure: errorMessage ? { message: clean(errorMessage), providerCode: providerCode && !privateValues.includes(providerCode) ? providerCode : undefined } : undefined,
    discovery: attempt?.discoveredAccounts === undefined ? undefined : { authorizedAccounts: attempt.discoveredAccounts },
    account: view && { bound: !!conn?.account_id, enabled: view.enabled, retryAt: view.sync_retry?.retry_at },
    fields: broker.credentialFields.map(field => ({
      label: field.label, required: field.required, saved: !!(source?.credentials[field.id] ?? conn?.config[field.id]),
    })),
    sync,
    historyCoverage: currentAccount && view?.history_sync ? {
      status: view.history_sync.status, from: view.history_sync.from, through: view.history_sync.through,
      mode: view.history_sync.mode, fees: view.history_sync.fees,
    } : undefined,
    snapshotDeferred: currentSync?.snapshot_deferred,
    historyDeferred: attempt?.historyDeferred,
    importNotices: (attempt?.notices ?? currentSync?.not_imported)?.map(clean),
    remoteResponse,
  };
  return { facts, ...(conn && { connectionId, binding: bindingFingerprint(conn) }), currentAccount,
    ...(typeof requestedRun === 'string' && { runId: requestedRun }) };
}

export function recordBrokerHelp(state: InvestorState, scope: BrokerHelpScope, operation: BrokerHelpOperation, attempt?: BrokerHelpAttempt) {
  return saveBrokerHelp(state.user.id, brokerHelpEvidence(state.user.id, state, scope, operation, attempt));
}

export function recordNewBrokerSetupHelp(owner: string, brokerId: unknown) {
  return saveBrokerHelp(owner, brokerHelpEvidence(owner, undefined, { brokerId }, 'setup'));
}

function saveBrokerHelp(owner: string, evidence: ReturnType<typeof brokerHelpEvidence>) {
  if (!evidence) return null;
  const id = randomUUID();
  const path = receiptPath(owner, id);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const receipt = { id, broker: evidence.facts.broker, ...evidence };
  writeFileSync(path, JSON.stringify(receipt), { flag: 'wx', mode: 0o600 });
  return receipt;
}

type BrokerHelpReceipt = NonNullable<ReturnType<typeof recordBrokerHelp>>;
type BrokerHelpReview = BrokerHelpReceipt['facts'] & {
  savedOptionJournal?: { fills: number };
  flexHistory?: { at: string; optionRows: number; executionRows: number; missingFields: string[]; missingExecutionDetail: boolean };
};

export async function reviewBrokerHelp(state: InvestorState, receipt: BrokerHelpReceipt, followUp: boolean): Promise<BrokerHelpReview> {
  const currentAccount = receipt.currentAccount ?? receipt.facts.mode === 'health_check';
  const { connectionId } = receipt;
  const evidence = currentAccount && connectionId
    ? brokerHelpEvidence(state.user.id, state, { connectionId, actionUnconfirmed: !followUp && receipt.facts.actionUnconfirmed }, 'sync') ?? receipt
    : receipt;
  const conn = connectionId && readBrokerAccountModel(state).connections[connectionId];
  const account = conn && conn.account_id;
  if (!conn || !account || (!currentAccount && !receipt.runId)) return { ...evidence.facts };
  const optionFills = state.option_executions?.filter(row => row.channel === conn.channel && row.account_id === account).length ?? 0;
  const facts = { ...evidence.facts, savedOptionJournal: { fills: optionFills } };
  if (conn.broker_id !== 'ibkr') return facts;
  try {
    const reports = await readBrokerHistoryReports(state.user.id, {
      brokerId: conn.broker_id, channel: conn.channel, accountId: account,
    }, receipt.runId);
    if (!reports.length) return facts;
    const run = getBrokerSyncRun(state.user.id, conn.channel, reports[0].run_id);
    if (!run?.ok || run.account_id !== account) return facts;
    const views = reports.map(report => responseShape(conn.broker_id, report.body, account))
      .flatMap(report => report.trades && report.matchingStatements ? [report.trades] : []);
    if (!views.length) return facts;
    const missingFields = [
      ...(views.some(report => report.missingLevelOfDetail) ? ['Level of Detail'] : []),
      ...(views.some(report => report.missingTradeId) ? ['Trade ID'] : []),
      ...(views.some(report => report.missingDateTime) ? ['Date/Time'] : []),
    ];
    const optionRows = views.reduce((total, report) => total + report.optionRows, 0);
    const executionRows = views.reduce((total, report) => total + report.executionRows, 0);
    const missingExecutionDetail = optionRows > 0 && executionRows === 0;
    return { ...facts, flexHistory: { at: run.at, optionRows, executionRows, missingFields, missingExecutionDetail } };
  } catch {
    return facts;
  }
}

export function readBrokerHelp(state: InvestorState, id: unknown): ReturnType<typeof recordBrokerHelp> {
  const receipt = findBrokerHelp(state.user.id, id);
  return receipt && brokerHelpBindingMatches(state, receipt) ? receipt : null;
}

export function brokerHelpBindingMatches(state: InvestorState, receipt: BrokerHelpReceipt) {
  if (!receipt.connectionId) return true;
  const current = readBrokerAccountModel(state).connections[receipt.connectionId];
  return !!current && bindingFingerprint(current) === receipt.binding;
}

export function findBrokerHelp(owner: string, id: unknown): BrokerHelpReceipt | null {
  if (typeof id !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)) return null;
  try {
    return JSON.parse(readFileSync(receiptPath(owner, id), 'utf8')) as BrokerHelpReceipt;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export function brokerHelpChat(receipt: NonNullable<ReturnType<typeof recordBrokerHelp>>) {
  const request = receipt.facts.mode === 'health_check'
    ? `Run a health check for my ${receipt.broker} connection in Brokers. Review its saved sync and import status and tell me if anything needs attention.`
    : (receipt.facts.setup || receipt.facts.step === 'setup') && !receipt.facts.failure
      ? `Help me set up ${receipt.broker} in Brokers. Walk me through the next step using the broker's official instructions.`
      : `Help me troubleshoot ${receipt.broker} in Brokers and walk me through the next step.`;
  return {
    text: `@${PEER_CATALOG.bookkeeper.label} ${request}`,
    pageContext: { broker_help_id: receipt.id },
  };
}
