import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import express from 'express';
import puppeteer, { type Page, type Viewport } from 'puppeteer-core';
import { buildWebUiManifest } from 'utarus';
import { expect, it, vi } from 'vitest';
import { buildDashboardModel, buildLivePositions } from '../src/report/dashboard-model.js';
import { dashboardConfig, readDashboardConfig } from '../src/webapp/dashboard-config.js';
import type { DashboardPayload } from '../src/webapp/dashboard-data.js';
import { createInvageChromeCatalogs, createInvageWebUi } from '../src/webapp/invage-webui.js';
import { tradingShellFirstPaint } from '../src/webapp/trading-shell.js';
import { withPageProjections } from './helpers/portfolio-projection.js';

const composer = '[data-tour="chat-composer"] textarea';
const chatTab = '[data-tour="shell-nav-item-chat"]';

async function waitForDashboard(page: Page) {
  await page.waitForFunction(() => location.pathname === '/dashboard' &&
    document.querySelector<HTMLIFrameElement>('iframe.domain-page-frame')?.contentDocument
      ?.querySelector('#loadProgress')?.getAttribute('aria-valuenow') === '8');
}

async function waitForChat(page: Page) {
  await page.waitForSelector(composer, { visible: true });
  expect(new URL(page.url()).pathname).toBe('/');
  expect(await page.$eval(chatTab, tab => tab.getAttribute('aria-current'))).toBe('page');
  expect(await page.$('iframe.domain-page-frame')).toBeNull();
}

async function withTradingShell(
  run: (fixture: {
    origin: string;
    newPage: (viewport: Viewport) => Promise<Page>;
    fixtures: Map<string, unknown>;
    conversationId: string;
    existingReply: string;
  }) => Promise<void>,
  useWheelDesk = false,
) {
  vi.stubEnv('INVAGE_PRODUCT_PROFILE', 'consultant');
  vi.stubEnv('UTARUS_AGENT_NAME', 'Velovest');
  const configDir = join(process.env.UTARUS_DATA_ROOT!, 'config', 'agent-config');
  const configPath = join(configDir, dashboardConfig.id + '.json');
  if (useWheelDesk) {
    mkdirSync(configDir, { recursive: true });
    writeFileSync(configPath, JSON.stringify({
      dashboard_version: 'v2', positions_version: 'v2', trades_version: 'v2', insights_version: 'v2',
    }));
  }
  const manifest = buildWebUiManifest({ webUi: createInvageWebUi() } as Parameters<typeof buildWebUiManifest>[0]);
  const catalog = JSON.parse(readFileSync('node_modules/utarus/src/l10n/en.json', 'utf8'));
  const userId = randomUUID();
  const conversationId = randomUUID();
  const timestamp = new Date().toISOString();
  const existingReply = 'Reply from the saved discussion.';
  const user = { type: 'user', userId, displayName: 'Navigation test' };
  const language = { language: 'en', languages: ['en'], defaultLanguage: 'en',
    catalogs: { en: { ...catalog, ...createInvageChromeCatalogs('consultant').en } },
    countries: [], languageByCountry: {} };
  const fixtures = new Map<string, unknown>([
    ['/api/chat/agent', { ...user, agentName: 'Velovest', isStreaming: false }],
    ['/api/onboard/login-config', { ...language, defaultPath: manifest.defaultPath, productName: manifest.productName }],
    ['/api/onboard/profile/l10n', { ...language, location: null, needsLanguagePick: false }],
    ['/api/onboard/profile/preferences', { conversation_font_size: 'sm', product_tour_completed: true, product_tour_version: 1 }],
    ['/api/webui/manifest', { ...manifest, nav: manifest.nav.filter(item => !item.adminOnly) }],
    ['/api/domain/invage/dashboard', { empty: true, productProfile: 'consultant', model: null }],
    ['/api/domain/invage/broker-sync/status', { running: false, updatedAt: null, items: [] }],
    ['/api/chat/conversations', { conversations: [] }],
    [`/api/chat/conversations/${conversationId}`, { id: conversationId, title: 'Saved discussion',
      messages: [{ id: randomUUID(), role: 'assistant', text: existingReply, created_at: timestamp }],
      created_at: timestamp, updated_at: timestamp }],
    ['/api/chat/agents', { agents: [], multi_local: false, agent_api_enabled: false }],
    ['/api/questions', { agents: [] }],
    ['/api/orgs/context', { enabled: false, required: false, org: null, members: [] }],
    ['/api/agent/v1/me/connections', { connections: [] }],
    ['/api/agent/v1/me/authority-connections', { supported: false, connections: [] }],
    ['/api/embeds', { embeds: [] }],
  ]);
  const app = express();
  const dist = 'node_modules/utarus/web/dist';
  const index = readFileSync(`${dist}/index.html`, 'utf8');
  app.use(tradingShellFirstPaint);
  app.use('/assets', express.static(`${dist}/assets`));
  app.use('/domain-assets/invage', express.static('webui'));
  app.get('/login', (_req, res) => res.type('html').send(readFileSync('webui/login/shell.html', 'utf8')));
  app.use('/login', express.static('node_modules/utarus/login-static'));
  app.post('/api/onboard/login', (_req, res) => res.json(user));
  app.get('/api/chat/live', (_req, res) => res.type('text/event-stream').end());
  app.get(/^\/api\//, (req, res) => res.json(fixtures.get(req.path) ?? { count: 0 }));
  app.get(['/', '/dashboard'], (_req, res) => res.type('html').send(index));
  const server = app.listen(0, '127.0.0.1');
  let browser: Awaited<ReturnType<typeof puppeteer.launch>> | undefined;
  try {
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    browser = await puppeteer.launch({ executablePath: process.env.CHROME_BINARY || '/usr/bin/chromium',
      headless: true, pipe: true, args: ['--no-sandbox', '--ozone-platform=headless'] });
    const newPage = async (viewport: Viewport) => {
      const context = await browser!.createBrowserContext();
      const page = await context.newPage();
      page.setDefaultTimeout(8000);
      await page.setViewport(viewport);
      await page.setRequestInterception(true);
      page.on('request', request => {
        const url = new URL(request.url());
        return url.origin === origin || url.protocol === 'data:' ? request.continue() : request.abort();
      });
      return page;
    };
    await run({ origin, newPage, fixtures, conversationId, existingReply });
  } finally {
    await browser?.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    if (useWheelDesk) rmSync(configPath, { force: true });
    vi.unstubAllEnvs();
  }
}

it('opens AI Chat on the first tap after a direct entry and preserves the browser history', async () => {
  await withTradingShell(async ({ origin, newPage, conversationId, existingReply }) => {
    for (const viewport of [
      { width: 390, height: 844, isMobile: true, hasTouch: true },
      { width: 1440, height: 900, isMobile: false, hasTouch: false },
    ]) {
      const page = await newPage(viewport);
      try {
        const openChat = async () => {
          const button = (await page.waitForSelector(chatTab, { visible: true }))!;
          await button.scrollIntoView();
          if (viewport.hasTouch) await button.tap();
          else await button.click();
          await waitForChat(page);
        };

        await page.goto(`${origin}/dashboard`, { waitUntil: 'domcontentloaded' });
        await waitForDashboard(page);
        await openChat();
        await page.evaluate(() => history.back());
        await waitForDashboard(page);
        await page.evaluate(() => history.forward());
        await waitForChat(page);

        await page.evaluate(() => sessionStorage.clear());
        await page.goto(origin, { waitUntil: 'domcontentloaded' });
        await waitForDashboard(page);
        await openChat();

        await page.evaluate(() => sessionStorage.clear());
        await page.goto(`${origin}/?c=${conversationId}`, { waitUntil: 'domcontentloaded' });
        await waitForChat(page);
        await page.waitForFunction(reply => document.querySelector('main')?.textContent?.includes(reply), {}, existingReply);
        await page.locator('[data-tour="shell-nav-item-dashboard"]').click();
        await waitForDashboard(page);
        await openChat();

        await page.evaluate(() => { sessionStorage.clear(); localStorage.clear(); });
        await page.goto(`${origin}/login`, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('[data-login-ready="true"]');
        await page.locator('#identifier').fill('navigation@example.invalid');
        await page.locator('#password').fill(randomUUID());
        await page.focus('#password');
        await page.keyboard.press('Enter');
        await waitForDashboard(page);
        await openChat();
      } finally {
        await page.browserContext().close();
      }
    }
  });
}, 45_000);

it('opens the tapped More destination on mobile and dismisses More when returning to the dashboard', async () => {
  await withTradingShell(async ({ origin, newPage, fixtures }) => {
    const more = '.trading-more > summary';
    const openMenu = '.trading-more[open]';
    const notifications = '[data-tour="shell-nav-item-notifications"]';
    const feedback = '[data-feedback-mobile-fallback] button';
    const feedbackDialog = 'aside[role="dialog"]';
    fixtures.set('/api/domain/invage/dashboard', withPageProjections({
      empty: false, slug: 'navigation', displayName: 'Navigation test',
      productProfile: 'consultant', productName: 'Velovest', generatedAt: new Date().toISOString(),
      benchmark: null, model: buildDashboardModel(buildLivePositions({
        AAPL: { units: 10, avg_price: 100, currency: 'USD', channel: 'ibkr' },
      }, { AAPL: 120 }), []),
    } satisfies DashboardPayload));
    fixtures.set('/api/domain/invage/option-history', { episodes: [], connections: [], gaps: [], next_offset: null });
    for (const width of [320, 390, 430]) {
      const page = await newPage({ width, height: 844, isMobile: true, hasTouch: true });
      try {
        await page.goto(`${origin}/dashboard`, { waitUntil: 'domcontentloaded' });
        await waitForDashboard(page);
        await page.tap(more);
        await page.waitForSelector(notifications, { visible: true });
        const menuItem = (await (await page.$(notifications))?.boundingBox())!;
        const feedbackButton = (await (await page.$(feedback))?.boundingBox())!;
        const overlap = {
          left: Math.max(menuItem.x, feedbackButton.x),
          right: Math.min(menuItem.x + menuItem.width, feedbackButton.x + feedbackButton.width),
          top: Math.max(menuItem.y, feedbackButton.y),
          bottom: Math.min(menuItem.y + menuItem.height, feedbackButton.y + feedbackButton.height),
        };
        expect(overlap.right).toBeGreaterThan(overlap.left);
        expect(overlap.bottom).toBeGreaterThan(overlap.top);
        await page.touchscreen.tap((overlap.left + overlap.right) / 2, (overlap.top + overlap.bottom) / 2);
        expect(await page.$(feedbackDialog)).toBeNull();
        expect(new URL(page.url()).pathname).toBe('/notifications');
        expect(await page.$(openMenu)).toBeNull();

        await page.tap('[data-tour="shell-nav-item-dashboard"]');
        await waitForDashboard(page);
        await page.tap(more);
        await page.waitForSelector(openMenu);
        const panel = (await (await page.$('.trading-more-panel'))?.boundingBox())!;
        const frame = (await (await page.$('iframe.domain-page-frame'))?.boundingBox())!;
        await page.touchscreen.tap(frame.x + frame.width / 2, (panel.y + panel.height + frame.y + frame.height) / 2);
        expect(await page.$(openMenu)).toBeNull();
        expect(new URL(page.url()).pathname).toBe('/dashboard');

        await page.tap(more);
        await page.waitForSelector(openMenu);
        await page.keyboard.press('Escape');
        expect(await page.$(openMenu)).toBeNull();
        await page.tap(feedback);
        await page.waitForSelector(feedbackDialog, { visible: true });
      } finally {
        await page.browserContext().close();
      }
    }
  }, true);
}, 45_000);

it('returns to the Wheel Desk header without resetting the scrolled table', async () => {
  await withTradingShell(async ({ origin, newPage, fixtures }) => {
    const holdings: Parameters<typeof buildLivePositions>[0] = {};
    for (let i = 0; i < 40; i++) {
      holdings['put-' + i] = {
        instrument: 'option', channel: 'moomoo', units: 1, currency: 'USD', avg_price: 500,
        option: { underlying: 'AAPL', side: 'short', right: 'put', strike: 110 + i,
          expiry: '2027-10-22', multiplier: 100, settlement: 'physical', mark: 1000 + i * 100 },
      };
    }
    const live = buildLivePositions(holdings, { AAPL: 100 }, {}, null, null, '2026-10-22');
    fixtures.set('/api/domain/invage/dashboard', withPageProjections({
      empty: false, slug: 'navigation', displayName: 'Navigation test', productProfile: 'consultant',
      productName: 'Velovest', generatedAt: '2026-10-22T10:00:00Z', benchmark: null,
      brokerAsOf: { moomoo: '2026-10-22' }, equityPrices: { AAPL: 100 },
      dashboardConfig: readDashboardConfig(), model: buildDashboardModel(live, []),
    } satisfies DashboardPayload & { dashboardConfig: ReturnType<typeof readDashboardConfig> }));
    fixtures.set('/api/domain/invage/option-history', { episodes: [], connections: [], gaps: [], next_offset: null });

    const button = 'body > button[aria-label="Back to top"]';
    const table = '.risk-card .table-scroll';
    for (const viewport of [
      { width: 390, height: 844, isMobile: true, hasTouch: true },
      { width: 1440, height: 900, isMobile: false, hasTouch: false },
    ]) {
      const page = await newPage(viewport);
      await page.goto(`${origin}/dashboard`, { waitUntil: 'domcontentloaded' });
      await waitForDashboard(page);
      const frame = (await (await page.waitForSelector('iframe.domain-page-frame'))!.contentFrame())!;
      expect(await frame.$eval(button, node => node.hasAttribute('hidden'))).toBe(true);
      const layout = () => frame.$eval(table, node => {
        const box = node.getBoundingClientRect();
        return [box.x, box.y + scrollY, box.width, box.height, document.documentElement.scrollHeight];
      });
      const before = await layout();
      const scrollDown = () => frame.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      await scrollDown();
      await page.waitForSelector('.trading-shell.velovest-scrolled');
      await frame.waitForSelector(button, { visible: true });
      expect(await layout()).toEqual(before);
      const box = (await (await frame.$(button))!.boundingBox())!;
      expect(box.width).toBeGreaterThanOrEqual(44);
      expect(box.height).toBeGreaterThanOrEqual(44);
      expect(box.x + box.width / 2).toBeGreaterThan(viewport.width - box.width);
      expect(box.y + box.height / 2).toBeGreaterThan(viewport.height - box.height);
      expect(await frame.$eval('.option-ledger-card .table-scroll', node => node.getBoundingClientRect().bottom))
        .toBeLessThanOrEqual(await frame.$eval(button + ' svg', node => node.getBoundingClientRect().top));

      const offsets = () => frame.$eval(table, node => [node.scrollLeft, node.scrollTop]);
      if (viewport.hasTouch) {
        await frame.$eval(table, node => node.scrollIntoView({ block: 'center' }));
        expect(await frame.$eval('.risk-legend', node => node.getBoundingClientRect().bottom)).toBeLessThan(box.y);
        const swipe = async (dx: number, dy: number) => {
          const x = viewport.width / 2, y = viewport.height / 2;
          const touch = await page.touchscreen.touchStart(x, y);
          for (let step = 1; step <= 6; step++) {
            await touch.move(x + dx * step / 6, y + dy * step / 6);
          }
          await touch.end();
        };
        // A downward swipe at the top edge of the table should move the page.
        const start = await frame.evaluate(() => scrollY);
        await swipe(0, 100);
        await frame.waitForFunction(from => scrollY < from, {}, start);
        await swipe(-100, 0);
        await swipe(0, -100);
        await frame.waitForFunction(selector => {
          const node = document.querySelector(selector)!;
          return node.scrollLeft > 0 && node.scrollTop > 0;
        }, {}, table);
        // Put the table behind the shortcut, as it is when the rows fill the screen.
        await frame.$eval(table, node => node.scrollIntoView({ block: 'end' }));
        expect(await frame.evaluate(({ x, y, width, height }, selector) =>
          document.elementsFromPoint(x + width / 2, y + height / 2).includes(document.querySelector(selector)!),
        box, table)).toBe(true);
      }
      const saved = await offsets();
      if (viewport.hasTouch) {
        const y = await frame.evaluate(() => scrollY);
        await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
        await frame.waitForFunction(from => scrollY > 0 && scrollY < from, {}, y);
      } else {
        await frame.focus(button);
        await page.keyboard.press('Enter');
      }
      await frame.waitForFunction(() => scrollY === 0);
      await page.waitForSelector('.trading-header', { visible: true });
      expect(await frame.$eval(button, node => node.hasAttribute('hidden'))).toBe(true);
      expect(await frame.evaluate(() => document.activeElement?.tagName)).toBe('H1');
      expect(await offsets()).toEqual(saved);
      await scrollDown();
      await frame.waitForSelector(button, { visible: true });
      await page.browserContext().close();
    }
  }, true);
}, 30_000);

it('loads the mobile Wheel Desk for an account with no holdings', async () => {
  await withTradingShell(async ({ origin, newPage, fixtures }) => {
    fixtures.set('/api/domain/invage/dashboard', {
      empty: true, slug: 'navigation', displayName: 'Navigation test',
      productProfile: 'consultant', productName: 'Velovest', generatedAt: new Date().toISOString(),
      benchmark: null, model: null,
    } satisfies DashboardPayload);
    const page = await newPage({ width: 390, height: 844, isMobile: true, hasTouch: true });
    await page.goto(`${origin}/dashboard`, { waitUntil: 'domcontentloaded' });
    const dashboard = await (await page.waitForSelector('iframe.domain-page-frame'))!.contentFrame();
    await dashboard!.waitForSelector('#dashboard:not(.hidden)');
    await waitForDashboard(page);
    expect(await dashboard!.$('#error:not(.hidden)')).toBeNull();
    expect(await dashboard!.$eval('#v2Summary', el => el.textContent)).toContain('Cash available');
  }, true);
}, 20_000);
