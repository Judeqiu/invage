import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import puppeteer from 'puppeteer-core';
import { createFramework, createSession, createState, getConversation, loadSkill, type LoadedSkill } from 'utarus';
import { expect, it, vi } from 'vitest';
import { buildFrameworkAgentList } from '../src/agents/framework-agents.js';
import { HOST_AGENT_ID } from '../src/agents/roster.js';
import { getBrokerConnector } from '../src/brokers/catalog.js';
import { captureFetchedBrokerActivity } from '../src/brokers/activity-store.js';
import { readBrokerHelp } from '../src/brokers/support.js';
import { listBrokerSyncRuns, recordBrokerSyncRun } from '../src/brokers/sync-history.js';
import { loadInvestor, saveInvestor } from '../src/state/investor-store.js';
import { migrateBooks } from '../src/books/index.js';
import type { InvestorState } from '../src/state/portfolio-state.js';
import { managementRepository } from '../src/management/repository.js';
import { buildInvageApp } from '../src/webapp/server.js';
import { useTestDatabase } from './helpers/database.js';

const { modelServer, modelReady } = vi.hoisted(() => {
  // Keep the production roster and profiles. The regression uses isolated provider transports.
  process.env.INVAGE_PRODUCT_PROFILE = 'consultant';
  process.env.UTARUS_AGENT_NAME = 'Victor Consultant';
  const modelServer = import('node:http').then(({ createServer }) => createServer());
  const modelReady = modelServer.then(server => new Promise<void>(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
      process.env.DEEPSEEK_API_KEY = 'fixture';
      process.env.KIMI_API_KEY = 'fixture';
      process.env.FIRECRAWL_API_KEY = 'fixture';
      process.env.UTARUS_LLM_PROFILES = JSON.stringify({
        daily: { provider: 'deepseek', baseUrl }, vision: { provider: 'kimi', model: 'k3', baseUrl },
        heavy: { provider: 'kimi', model: 'k3', baseUrl },
      });
      process.env.UTARUS_LLM_ROUTING = JSON.stringify({ default: 'daily', utility: 'daily', has_images: 'vision', heavy: 'heavy' });
      server.unref();
      resolve();
    });
  }));
  return { modelServer, modelReady };
});

const account = 'US-FIXTURE-ACCOUNT';
const token = 'fixture-secret-not-for-chat';
const statementDate = '20261127';
const guidance = 'In Client Portal, edit the Activity Flex Query and include Currency and Ending Cash in Cash Report. Then run Preview in Brokers.';
const documentation = 'https://www.ibkrguides.com/clientportal/performanceandstatements/activityflex.htm';
const healthReply = 'Velovest last updated your Interactive Brokers account successfully.';
const warningReply = 'MooMoo shared the total value of your funds. Velovest couldn’t show each fund separately.';
const importWarning = 'The broker returned a fund total without individual holdings.';
const moomooDocumentation = getBrokerConnector('moomoo').helpHref!;
const webullDocumentation = getBrokerConnector('webull').helpHref!;
const setupReply = 'Apply for Webull OpenAPI access, create an app key, then save access and your matching region in Brokers.';
const historyReply = 'Interactive Brokers left out details Velovest needs to show older options trades.';
const flexTradesGuide = 'https://www.ibkrguides.com/reportingreference/reportguide/tradesfq.htm';
const ibkr = getBrokerConnector('ibkr');
const flexPrompt = ibkr.helpPrompt!;
const setupQueryId = '417692';
const ibkrSetupReplies = {
  access: 'Open Flex Web Service Configuration in IBKR and enable it. Copy the Current Token into Velovest and click Save access.',
  account: 'In IBKR, click Configure with AI. Paste the text below and click Generate Flex Query. You should see a preview.',
  select_account: 'Choose the account that matches the one you want to connect, give it a name, and click Add account.',
  preview: 'Click Preview. Check the cash currencies and look for anything Velovest says it cannot import.',
  import: 'Your Preview came back without warnings. Click Sync latest to save recent data, or Full sync if you want available trades from earlier dates.',
};

async function archiveFullSync(owner: string, at: string) {
  const scope = { brokerId: 'ibkr', channel: 'ibkr', accountId: account };
  const report = (from: string, to: string, trades: string) => Buffer.from(`<FlexQueryResponse><FlexStatement accountId="${account}" fromDate="${from}" toDate="${to}">
    <Trades>${trades}</Trades></FlexStatement></FlexQueryResponse>`);
  const trade = '<Trade assetCategory="OPT" currency="USD" tradeDate="20261126" proceeds="1234.56"/>';
  const run = recordBrokerSyncRun(owner, scope.channel, { at, ok: true, trigger: 'manual', as_of: '2026-11-27', account_id: account });
  await captureFetchedBrokerActivity(owner, scope, { kind: 'xml', body: report('20261127', '20261127', ''), historyAttachments: [
    { kind: 'xml', body: report('20260101', '20261127', trade) },
    { kind: 'xml', body: report('20250101', '20251231', trade.replace('20261126', '20251126')) },
  ] }, `sync:${run.id}`);
}

function fixture(userId: string, previousSync = false): InvestorState {
  return {
    user: { id: userId, created_at: '2026-11-27', auth_token: randomUUID() },
    profile: { display_name: 'Test investor', contact_email: `${userId}@test.invalid`, language: 'en' },
    log: [],
    broker_sources: { access: { broker_id: 'ibkr', credentials: { token } } },
    broker_connections: { primary: { broker_id: 'ibkr', source_id: 'access', channel: 'ibkr', label: 'Test Interactive Brokers',
      enabled: true, account_id: account, config: { activity_query_id: '421236' },
      ...(previousSync ? { last_sync: { ok: true, at: '2026-11-27T09:00:00Z', as_of: '2026-11-27', account_id: account } } : {}) },
    },
  };
}

it('opens broker triage for setup, snapshot failures and retained history, and rechecks the selected account on follow-up', async () => {
  await modelReady;
  const model = await modelServer;
  const { runtime, databaseUrl } = await useTestDatabase({ books: true });
  await migrateBooks();
  vi.stubEnv('UTARUS_DATABASE_URL', databaseUrl);
  vi.stubEnv('UTARUS_DATABASE_SSL_MODE', 'disable');
  vi.stubEnv('UTARUS_DATABASE_POOL_MAX', '2');
  const management = managementRepository();
  await management.pool.query(await readFile(new URL('../src/management/schema.sql', import.meta.url), 'utf8'));
  const fresh = randomUUID();
  const returning = randomUUID();
  const reviewing = randomUUID();
  const missingHistory = randomUUID();
  const newSetup = randomUUID();
  await createState(fixture(fresh));
  await createState({ ...fixture(newSetup), broker_sources: {}, broker_connections: {} });
  await createState(fixture(returning, true));
  const reviewState = fixture(reviewing, true);
  reviewState.broker_sources!.cloud = {
    broker_id: 'moomoo',
    credentials: { app_key: 'test-app', private_key: await readFile(new URL('fixtures/moomoo/ed25519-private.pem', import.meta.url), 'utf8') },
  };
  reviewState.broker_connections!.cloud = {
    broker_id: 'moomoo', source_id: 'cloud', channel: 'moomoo', label: 'Test MooMoo', enabled: true,
    account_id: '12345', config: { acc_id: '12345' },
    last_sync: { ok: true, at: '2026-11-27T09:00:00Z', as_of: '2026-11-27', account_id: '12345', not_imported: [importWarning] },
  };
  await createState(reviewState);
  const missingState = fixture(missingHistory, true);
  missingState.broker_history = { ibkr: { broker_id: 'ibkr', account_id: account, channel: 'ibkr', executions: [], orders: [],
    sync: { version: 1, mode: 'full', from: '2025-01-01T00:00:00Z', through: '2026-11-27T23:59:59Z',
      status: 'partial', historical_imported: true, full_history_synced: false, fees: 'unavailable', gaps: [] } } };
  await createState(missingState);
  await archiveFullSync(missingHistory, '2026-11-27T09:00:00Z');
  recordBrokerSyncRun(reviewing, 'ibkr', { at: '2026-11-26T09:00:00Z', trigger: 'manual', ok: false, error: 'Old, resolved failure' });
  const owners = [fresh, returning, reviewing, reviewing, fresh, missingHistory, newSetup];
  const sessions = await Promise.all(owners.map(userId => createSession({ type: 'user', userId, displayName: 'Test investor' })));
  const nativeFetch = globalThis.fetch;
  const requests: Array<{ model: string; stream: boolean }> = [];
  const documentationSearches: string[] = [];
  const documentationReads: string[] = [];
  const screenshotPath = `/setup-preview-${randomUUID()}.png`;
  let screenshotUrl: string;
  let brokerRequests = 0;
  vi.stubGlobal('fetch', (async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === 'ndcdyn.interactivebrokers.com') {
      brokerRequests++;
      expect(url.searchParams.get('t')).toBe(token);
      if (url.pathname.endsWith('/SendRequest')) {
        const reference = url.searchParams.get('q') === setupQueryId ? 'setup-ref' : 'ref';
        return new Response(`<FlexStatementResponse><Status>Success</Status><ReferenceCode>${reference}</ReferenceCode></FlexStatementResponse>`);
      }
      const cashCurrency = url.searchParams.get('q') === 'setup-ref' ? 'currency="USD"' : '';
      return new Response(`<FlexQueryResponse><FlexStatements><FlexStatement accountId="${account}" fromDate="${statementDate}" toDate="${statementDate}">
        <OpenPositions></OpenPositions><CashReport><CashReportCurrency accountId="${account}" ${cashCurrency} endingCash="1234.56" /></CashReport><Trades/></FlexStatement></FlexStatements></FlexQueryResponse>`);
    }
    if (url.origin === 'https://api.deepseek.com' && url.pathname === '/v1/tools/search') {
      const { query, need_content } = JSON.parse(String(init?.body));
      expect(need_content).toBe(true);
      documentationSearches.push(query);
      expect(query).not.toContain(token);
      expect(query).not.toContain(account);
      return Response.json({ results: [{ title: 'Official broker setup guide', url: searchSource }] });
    }
    if (url.hostname === 'api.firecrawl.dev') {
      const body = JSON.parse(String(init?.body));
      documentationReads.push(body.url);
      expect([documentation, moomooDocumentation, webullDocumentation, ibkr.helpHref, flexPrompt.documentation]).toContain(body.url);
      const markdown = body.url === flexPrompt.documentation
        ? `![Where to click in Interactive Brokers](${screenshotUrl})`
        : 'Broker setup and source data documentation.';
      return Response.json({ success: true, data: { markdown,
        metadata: { sourceURL: body.url } } });
    }
    if (url.hostname !== '127.0.0.1') throw new Error(`Unexpected fixture request to ${url.hostname}`);
    return nativeFetch(input, init);
  }) satisfies typeof fetch);

  const sent: Array<{ text: string; pageContext?: { broker_help_id: string } }> = [];
  let evidence: { brokerId?: string; triageSkill?: LoadedSkill; savedReview?: string; flexHistory?: { at: string };
    documentation?: string; setup?: { stage: keyof typeof ibkrSetupReplies; prompt?: typeof flexPrompt; notes?: string[] } } | undefined;
  let searchSource: string;
  const fixtureFailures: unknown[] = [];
  model.on('request', async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const payload = JSON.parse(Buffer.concat(chunks).toString());
      requests.push({ model: payload.model, stream: !!payload.stream });
      const event = (delta: object, reason: string | null = null) => `data: ${JSON.stringify({
        id: 'chatcmpl-isolated', object: 'chat.completion.chunk', model: payload.model,
        choices: [{ index: 0, delta, finish_reason: reason }],
      })}\n\n`;
      const completion = JSON.stringify({ claims: [] });
      if (!payload.stream) {
        response.end(JSON.stringify({ id: 'chatcmpl-isolated', model: payload.model,
          choices: [{ index: 0, message: { role: 'assistant', content: completion }, finish_reason: 'stop' }] }));
        return;
      }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const tools = new Set(payload.tools?.map((tool: { function: { name: string } }) => tool.function.name) ?? []);
      if (!tools.has('inspect_broker_help')) {
        response.end(event({ role: 'assistant', content: completion }) + event({}, 'stop') + 'data: [DONE]\n\n');
        return;
      }
      const lastUser = payload.messages.findLastIndex((message: { role: string }) => message.role === 'user');
      const results = payload.messages.slice(lastUser + 1).filter((message: { role: string }) => message.role === 'tool');
      const last = results.at(-1);
      const phase = results.length;
      const followUp = sent.length > 0 && !sent.at(-1)!.pageContext;
      if (phase === 0) {
        const instructions = payload.messages.find((message: { role: string }) =>
          message.role === 'system' || message.role === 'developer')?.content;
        expect(instructions).toContain('friendly teacher guiding a beginner');
        expect(instructions).toContain('End the reply at that checkpoint.');
        expect(instructions).toContain("inspect the official page's images and captions");
      }
      if (phase === 1) {
        evidence = JSON.parse(last.content);
        if (followUp) {
          expect(evidence?.flexHistory?.at).toBe('2026-11-27T09:30:00Z');
          expect(evidence?.savedReview).toContain('**Level of Detail**, **Trade ID**, and **Date/Time**');
        } else expect(evidence?.triageSkill).toEqual(loadSkill('broker-integration'));
      }
      const moomoo = evidence?.brokerId === 'moomoo';
      const webull = evidence?.brokerId === 'webull';
      const ibkrSetup = evidence?.brokerId === 'ibkr' ? evidence.setup?.stage : undefined;
      if (ibkrSetup === 'account') expect(evidence?.setup?.notes).toEqual(ibkr.helpNotes);
      const source = ibkrSetup ? evidence!.documentation! : webull ? webullDocumentation : moomoo ? moomooDocumentation : documentation;
      const setupPrompt = ibkrSetup === 'account' ? `\n\n\`\`\`\n${evidence?.setup?.prompt?.text}\n\`\`\`` : '';
      const reply = ibkrSetup ? ibkrSetupReplies[ibkrSetup] + setupPrompt : webull ? setupReply : moomoo ? warningReply : guidance;
      const screenshot = ibkrSetup === 'account' && phase === 3 ? `\n\n${JSON.parse(last.content).data.markdown}` : '';
      searchSource = source;
      const steps = followUp ? [
        ['inspect_broker_help', {}],
        ['commit_reply', { markdown: evidence?.savedReview }],
      ] : [
        ['inspect_broker_help', sent.at(-1)!.pageContext],
        ['web_search', { need_content: true, query: ibkrSetup ? `IBKR Flex setup ${ibkrSetup}` : webull ? 'Webull OpenAPI setup' : moomoo ? 'MooMoo Cloud OpenAPI accounts' : 'IBKR Activity Flex Query Cash Report Currency' }],
        ['firecrawl', { action: 'scrape', url: source }],
        ['commit_reply', { markdown: `${reply}${screenshot}\n\n[Broker documentation](${source})` }],
      ];
      const next = steps[phase];
      if (next) {
        response.write(event({ role: 'assistant', tool_calls: [{ index: 0, id: randomUUID(), type: 'function',
          function: { name: next[0], arguments: JSON.stringify(next[1]) } }] }));
        response.end(event({}, 'tool_calls') + 'data: [DONE]\n\n');
      } else {
        response.end(event({ role: 'assistant', content: '' }) + event({}, 'stop') + 'data: [DONE]\n\n');
      }
    } catch (error) {
      fixtureFailures.push(error);
      response.end();
    }
  });

  const framework = await createFramework({
    database: runtime, startTaskScheduler: false, startLifecycleMailScheduler: false, startWorkflowRuntime: false,
    defaultAgentId: HOST_AGENT_ID, agents: buildFrameworkAgentList(),
  });
  const app = express();
  app.use('/api/chat/messages', express.json(), (req, _res, next) => { sent.push(req.body); next(); });
  app.get(screenshotPath, (_req, res) => res.sendFile(new URL('../webui/favicon-48.png', import.meta.url).pathname));
  app.use(buildInvageApp(framework));
  const server = createServer(app).listen(0, '127.0.0.1');
  let browser: Awaited<ReturnType<typeof puppeteer.launch>> | undefined;
  try {
    await once(server, 'listening');
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    screenshotUrl = url + screenshotPath;
    const readFullState = vi.spyOn(runtime.users, 'readById');
    try {
      const response = await nativeFetch(url + '/api/domain/invage/broker-help', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: `bindrive_session=${sessions.at(-1)}` },
        body: JSON.stringify({ broker_id: 'ibkr' }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ pageContext: { broker_help_id: expect.any(String) } });
      expect(readFullState).not.toHaveBeenCalled();
    } finally {
      readFullState.mockRestore();
    }
    browser = await puppeteer.launch({ executablePath: process.env.TEST_CHROMIUM_PATH ?? '/usr/bin/chromium',
      headless: true, args: ['--no-sandbox', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
    for (const [i, action] of ['preview', 'sync', 'health', 'warning', 'setup', 'history'].entries()) {
      const owner = owners[i];
      const failedAction = action === 'preview' || action === 'sync';
      const history = action === 'history';
      const health = action === 'health' || history;
      const brokerRequestsBefore = brokerRequests;
      const context = await browser.createBrowserContext();
      try {
        await context.setCookie({ name: 'bindrive_session', value: sessions[i], url });
        const page = await context.newPage();
        if (action === 'sync') await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
        page.setDefaultTimeout(12000);
        await page.goto(url + '/settings/brokers', { waitUntil: 'domcontentloaded' });
        const frame = await (await page.waitForSelector('iframe[src*="/settings/brokers/"]'))!.contentFrame();
        let scope: { attempt_id: string } | { connection_id: string } | { broker_id: string };
        if (failedAction) {
          const control = await frame!.waitForSelector(`[data-action="${action}"]:not([disabled])`);
          const failed = page.waitForResponse(response => response.url().endsWith('/primary/' + action));
          await control!.click();
          const result = await (await failed).json();
          expect(result.help_id).toBeTruthy();
          expect(listBrokerSyncRuns(owner, 'ibkr').total).toBe(action === 'sync' ? 1 : 0);
          scope = { attempt_id: result.help_id };
        } else if (action === 'setup') {
          await frame!.locator('[data-action="start"]').click();
          await frame!.locator('[data-action="choose-broker"][data-id="webull"]').click();
          scope = { broker_id: 'webull' };
        } else {
          scope = { connection_id: health ? 'primary' : 'cloud' };
        }
        const helpArea = action === 'sync' ? '#sync-feedback' : '.connector';
        const help = await frame!.waitForSelector(`${helpArea} button[data-help='${JSON.stringify(scope)}']`, { visible: true });
        const prepared = page.waitForResponse(response => response.url().endsWith('/broker-help'));
        const newTab = browser.waitForTarget(target => target.browserContext() === context && target.url().startsWith(url + '/?c='));
        await help!.click();
        const prompt = await (await prepared).json();
        const chat = (await (await newTab).page())!;
        const expectedReply = { health: healthReply, history: historyReply, warning: warningReply, setup: setupReply }[action] ?? guidance;
        await chat.waitForFunction(text => document.querySelector('main')?.textContent?.includes(text), { timeout: 18000 }, expectedReply);
        if (!health) {
          const source = action === 'setup' ? webullDocumentation : action === 'warning' ? moomooDocumentation : documentation;
          expect(await chat.$eval(`main a[href="${source}"]`, link => link.textContent)).toBe('Broker documentation');
        }
        if (history) {
          expect(await chat.$eval(`main a[href="${flexTradesGuide}"]`, link => link.textContent)).toBe('Interactive Brokers guide');
          const text = await chat.$eval('main', node => node.textContent);
          expect(text).toContain('Level of Detail, Trade ID, and Date/Time');
          expect(text).toContain('Full sync');
        }
        expect(new URL(page.url()).pathname).toBe('/settings/brokers');
        const conversationId = new URL(chat.url()).searchParams.get('c')!;
        const saved = await getConversation(owner, conversationId);
        const reply = saved.messages.find(message => message.speaker === 'Bookkeeper');
        expect(reply?.tools).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'inspect_broker_help', ok: true })]));
        if (!health) expect(reply?.tools).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'web_search', ok: true })]));
        const facts = readBrokerHelp((await loadInvestor(owner)).state, prompt.pageContext.broker_help_id)?.facts;
        expect(sent[i].pageContext).toEqual(prompt.pageContext);
        expect(JSON.stringify(sent[i])).not.toContain(token);
        if (failedAction) {
          expect(facts).toMatchObject({ mode: 'troubleshooting', step: action,
            failure: { message: expect.stringContaining('CashReport has no currency rows') },
            remoteResponse: { archived: action === 'sync', cash: { rows: 1, withCurrency: 0, withEndingCash: 1 } } });
        } else if (action === 'setup') {
          expect(prompt.text).toContain('Help me set up Webull');
          expect(facts).toMatchObject({ brokerId: 'webull', mode: 'troubleshooting', step: 'setup' });
          expect(facts).not.toHaveProperty('failure');
          expect(brokerRequests).toBe(brokerRequestsBefore);
        } else {
          expect(brokerRequests).toBe(brokerRequestsBefore);
          expect(facts).toMatchObject({ mode: health ? 'health_check' : 'troubleshooting', step: 'sync',
            sync: { ok: true, at: '2026-11-27T09:00:00Z', statementDate: '2026-11-27' },
            account: { enabled: true, bound: true },
          });
          expect(prompt.text).toContain(health ? 'Run a health check for my Interactive Brokers' : 'Help me troubleshoot MooMoo');
          if (health) {
            expect(reply?.tools?.map(tool => tool.name)).toEqual(['inspect_broker_help', 'commit_reply']);
            expect(facts).not.toHaveProperty('failure');
            expect(facts).not.toHaveProperty('remoteResponse');
          } else expect(facts?.importNotices).toEqual([importWarning]);
        }
        expect(JSON.stringify(facts)).not.toContain(account);
        expect(JSON.stringify(facts)).not.toContain('1234.56');
        const otherOwner = owner === fresh ? 1 : 0;
        const reused = await nativeFetch(url + '/api/domain/invage/broker-help', {
          method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: `bindrive_session=${sessions[otherOwner]}` },
          body: JSON.stringify({ attempt_id: prompt.pageContext.broker_help_id }),
        });
        expect(reused.status).toBe(404);
        if (history) {
          const snapshot = await loadInvestor(owner);
          const connection = snapshot.state.broker_connections!.primary;
          connection.last_sync = { ...connection.last_sync!, at: '2026-11-27T09:30:00Z' };
          await saveInvestor(snapshot);
          await archiveFullSync(owner, '2026-11-27T09:30:00Z');
          const composer = '[data-tour="chat-composer"] textarea';
          await chat.locator(composer).fill('I ran Full sync again. Why are the premium cards blank?');
          await (await chat.waitForSelector(composer))!.press('Enter');
          await chat.waitForFunction(reply => document.querySelector('main')?.textContent?.split(reply).length === 3,
            { timeout: 18000 }, historyReply);
          const updated = await getConversation(owner, conversationId);
          const followUp = updated.messages.filter(message => message.role === 'assistant').at(-1);
          expect(followUp?.tools?.map(tool => tool.name)).toEqual(['inspect_broker_help', 'commit_reply']);
          expect(sent.at(-1)?.pageContext).toBeUndefined();
          expect(brokerRequests).toBe(brokerRequestsBefore);
        }
        if (action === 'sync') {
          await page.bringToFront();
          await page.reload({ waitUntil: 'domcontentloaded' });
          const reloaded = await (await page.waitForSelector('iframe[src*="/settings/brokers/"]'))!.contentFrame();
          await reloaded!.locator('[data-action="manage"]').click();
          const historicalHelp = await reloaded!.waitForSelector('.sync-run [data-help]', { visible: true });
          const savedScope = await historicalHelp!.evaluate(button => JSON.parse((button as HTMLElement).dataset.help!));
          expect(savedScope).toEqual({ connection_id: 'primary', run_id: listBrokerSyncRuns(owner, 'ibkr').runs[0].id });
        }
      } finally {
        await context.close();
      }
    }
    const setupContext = await browser.createBrowserContext();
    try {
      await setupContext.setCookie({ name: 'bindrive_session', value: sessions.at(-1)!, url });
      const page = await setupContext.newPage();
      await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
      await page.goto(url + '/settings/brokers');
      const frame = (await (await page.waitForSelector('iframe[src*="/settings/brokers/"]'))!.contentFrame())!;
      await frame.locator('[data-action="start"]').click();
      await frame.locator('[data-action="choose-broker"][data-id="ibkr"]').click();
      await frame.locator('.connector details summary').click();
      const promptText = await frame.$eval('.setup-prompt', node => node.textContent);
      expect(promptText).toBe(flexPrompt.text);
      expect(flexPrompt.maxCharacters).toBe(200);
      expect(promptText!.length).toBeLessThanOrEqual(flexPrompt.maxCharacters);
      expect(await frame.$(`a[href="${flexPrompt.documentation}"]`)).not.toBeNull();
      expect(await frame.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      const openSetupHelp = async (stage: keyof typeof ibkrSetupReplies) => {
        const prepared = page.waitForResponse(res => res.url().endsWith('/broker-help'));
        const target = browser!.waitForTarget(item => item.browserContext() === setupContext && item.url().startsWith(url + '/?c='));
        await frame.locator('.connector button[data-help]').click();
        const { pageContext } = await (await prepared).json();
        const chat = (await (await target).page())!;
        await chat.waitForFunction(reply => document.querySelector('main')?.textContent?.includes(reply), { timeout: 18000 }, ibkrSetupReplies[stage]);
        const state = (await loadInvestor(newSetup)).state;
        const facts = readBrokerHelp(state, pageContext.broker_help_id)?.facts;
        expect(facts?.setup?.stage).toBe(stage);
        expect(JSON.stringify(facts)).not.toContain(token);
        expect(JSON.stringify(facts)).not.toContain(account);
        expect(JSON.stringify(facts)).not.toContain(setupQueryId);
        if (stage === 'account') {
          expect(await chat.$eval('main pre code', node => node.textContent?.trim())).toBe(flexPrompt.text);
          const screenshot = `main img[src="${screenshotUrl}"]`;
          await chat.waitForFunction(selector => (document.querySelector<HTMLImageElement>(selector)?.naturalWidth ?? 0) > 0, {}, screenshot);
          expect(await chat.$eval(screenshot, node => node.getAttribute('alt'))).toBe('Where to click in Interactive Brokers');
        }
        await chat.close();
      };
      await openSetupHelp('access');
      await frame.locator('#access-token').fill(token);
      await frame.locator('[data-action="create-access"]').click();
      await frame.waitForSelector('#config-activity_query_id');
      await openSetupHelp('account');
      await frame.locator('#config-activity_query_id').fill(setupQueryId);
      await frame.locator('[data-action="discover"]').click();
      await frame.waitForSelector('select#new-account');
      await openSetupHelp('select_account');
      await frame.select('#new-account', account);
      await frame.locator('#new-label').fill('My IBKR account');
      await frame.locator('[data-action="create-account"]').click();
      await frame.waitForSelector('[data-action="preview"]:not([disabled])');
      await openSetupHelp('preview');
      await frame.locator('[data-action="preview"]').click();
      await frame.waitForSelector('[data-action="sync"]:not([disabled])');
      await openSetupHelp('import');
      await frame.locator('[data-action="sync"]').click();
      await frame.waitForSelector('#sync-feedback.success');
      const saved = (await loadInvestor(newSetup)).state;
      expect(Object.values(saved.broker_connections!)[0].last_sync).toMatchObject({ ok: true, as_of: '2026-11-27' });
    } finally {
      await setupContext.close();
    }
    expect(documentationSearches).toEqual([
      'IBKR Activity Flex Query Cash Report Currency', 'IBKR Activity Flex Query Cash Report Currency',
      'MooMoo Cloud OpenAPI accounts', 'Webull OpenAPI setup',
      ...Object.keys(ibkrSetupReplies).map(stage => `IBKR Flex setup ${stage}`),
    ]);
    expect(documentationReads).toEqual([documentation, documentation, moomooDocumentation, webullDocumentation,
      ibkr.helpHref, flexPrompt.documentation, ibkr.helpHref, ibkr.helpHref, documentation]);
    expect(requests.filter(request => request.stream).every(request => request.model === 'deepseek-v4-flash')).toBe(true);
    expect(fixtureFailures).toEqual([]);
  } catch (error) {
    if (fixtureFailures.length) throw new AggregateError(fixtureFailures, 'Broker help model fixture failed', { cause: error });
    throw error;
  } finally {
    await browser?.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await framework.stop();
    await management.pool.end();
    model.closeAllConnections();
    await new Promise<void>(resolve => model.close(() => resolve()));
    vi.unstubAllGlobals();
  }
}, 105000);
