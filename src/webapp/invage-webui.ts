/**
 * Invage DomainExtension.webUi — Dashboard tab + chat empty-state guidance.
 *
 * Nav "Dashboard" and Settings → Brokers → iframe routes → static pages under
 * domain-assets that fetch /api/domain/invage/dashboard|watchlist|broker-accounts.
 *
 * chatEmptyState: WebUI-only hero on new / empty conversations
 * (utarus SPA manifest → ChatPage).
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import type { ChatEmptyState, DomainWebUiExtension } from 'utarus';
import { productDisplayName } from '../product-name.js';
import { type ProductProfileId, readProductProfile } from '../agents/roster.js';
import { readFlexEgressIpv4 } from '../brokers/egress.js';
import { createBrokerConnectionsRouter } from './broker-api.js';
import { createDashboardApiRouter } from './dashboard-api.js';
import { assertInvageChatQuestionCatalog, createInvageChatQuestionLibrary, sampleInvageChatQuestionStarters } from './chat-questions.js';
import { readDashboardConfig } from './dashboard-config.js';
import { createSubmissionAdminRouter } from '../signup/api.js';
import { createManagementRouter } from '../management/api.js';
import { createCreditsRouter } from './credits-api.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
// Both src/webapp and dist/webapp resolve to the deployed app package.
const { version: appVersion } = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
) as { version: string };

/** Absolute path to invage/webui (static domain assets). */
export function invageWebUiStaticDir(): string {
  return join(__dirname, '../../webui');
}

/**
 * Essential WebUI-only guidance on every new / empty conversation.
 * Covers portfolio analysis + household treasury projections.
 */
export const INVAGE_CHAT_EMPTY_STATE = {
  title: 'Your investment analyst — with household books',
  body: [
    'I analyze portfolios (live marks, playbook, undervalued screens) and can keep household books for cash flow and big decisions like buying a house.',
    'Use the Dashboard tab for portfolio value and Settings → Brokers to connect read-only IBKR Flex, Tiger, MooMoo, or Webull. Bookkeeper journals the ledger; InvestmentAdvisor researches; AIDeal runs the Aideal sleeve pack; Factchecker audits numbers before the final answer.',
  ],
  bullets: [
    'Import or add holdings (equity / fund / options) · set free cash and fixed deposits',
    'Configure your Investment Playbook when you want methodology tuned to you',
    'Household: set reporting currency, income/expense lines, property + mortgage',
    'Projections: set return/inflation/FX assumptions → run 5-year cash flow or house scenario',
    'Research: undervalued screens, news → price path, multi-market (US / HK / China)',
  ],
  starters: [
    {
      label: 'Show my portfolio',
      message: 'Show my portfolio, cash, and fixed deposits with a short status summary.',
    },
    {
      label: 'Find undervalued stocks',
      message: 'Find undervalued stocks I should research (use my playbook markets if set).',
    },
    {
      label: 'Household net worth',
      message:
        'Show my household books: reporting currency, free cash, property, liabilities, cash-flow lines, and any projection gaps.',
    },
    {
      label: '5-year cash flow',
      message:
        'Project my household cash flow and net worth for the next 60 months. Tell me what is missing if you cannot run the model yet.',
    },
    {
      label: 'Can we buy a house?',
      message:
        'Help me run a house affordability scenario. First check what household data I already have, then ask only for the missing purchase details.',
    },
    {
      label: 'Aideal sleeve pack',
      message:
        'Run the Aideal sleeve scorecard for today (all sleeves) and tell me what lots are missing category tags.',
    },
  ],
  footer:
    'Tables, code, and BinDrive reports render inline. Select text to quote it into your next message. Educational analysis only — not licensed financial advice.',
} as const;

export function chatEmptyStateFor(profile: ProductProfileId): ChatEmptyState {
  if (profile === 'consultant') {
    return {
      title: `Explore options with ${productDisplayName()}`,
      body: [
        'Explore listed calls and puts, compare risk and payoff, or review the option positions in your connected brokers.',
        'Choose a preset question below or ask about a ticker and expiry. Questions about a specific stock will ask which ticker to use. Chain quotes and IV are checked when available; missing data is called out.',
      ],
      bullets: [
        'Compare a covered call, protective put, or cash-secured put',
        'Check breakeven, max loss, assignment, and liquidity',
        'Review option lots and fills from connected brokers',
      ],
      startersVariant: 'cards',
      startersPlacement: 'above',
      // The framework reads this getter for each manifest request, rather than
      // freezing one random selection when the server starts.
      get starters() {
        return sampleInvageChatQuestionStarters();
      },
      footer: 'Options analysis is educational. Quotes change; verify the live chain before placing an order.',
    };
  }
  return {
    title: INVAGE_CHAT_EMPTY_STATE.title,
    body: [...INVAGE_CHAT_EMPTY_STATE.body],
    bullets: [...INVAGE_CHAT_EMPTY_STATE.bullets],
    starters: INVAGE_CHAT_EMPTY_STATE.starters.map((s) => ({ ...s })),
    footer: INVAGE_CHAT_EMPTY_STATE.footer,
  };
}

/** Match the visible framework Chat label to this product profile. */
export function createInvageChromeCatalogs(profile: ProductProfileId = readProductProfile()): Record<string, Record<string, string>> {
  const en = JSON.parse(readFileSync(new URL('../../l10n/en.json', import.meta.url), 'utf8')) as Record<string, string>;
  assertInvageChatQuestionCatalog(en, profile);
  return {en: {...en, 'nav.chat': profile === 'consultant' ? 'AI Chat' : 'Chat'}};
}

export function createInvageWebUi(): DomainWebUiExtension {
  readDashboardConfig();
  readFlexEgressIpv4();
  const consultant = readProductProfile() === 'consultant';
  const empty = chatEmptyStateFor(readProductProfile());
  return {
    agentKey: 'invage',
    productName: productDisplayName(),
    version: appVersion,
    defaultPath: '/dashboard',
    navLabels: { chat: consultant ? 'AI Chat' : 'Chat' },
    ...(consultant ? {loginPage: {shell: 'login/shell.html', formChrome: false}, shell: {
      variant: 'trading' as const,
      primaryNavIds: ['dashboard','positions','trades','insights','account-risk','chat','brokers'],
      syncAction: {label:'Sync brokers',statusPath:'/api/domain/invage/broker-sync/status',actionPath:'/api/domain/invage/broker-sync'},
      logo: 'velovest-logo-dark.webp',
    }} : {}),
    navOrder: { chat: 15, notifications: 16, notes: 17, tasks: 18, settings: 19 },
    hiddenNav: ['workflows'],
    chatEmptyState: empty,
    chatQuestionLibrary: createInvageChatQuestionLibrary(),
    get nav() { return [
      ...(consultant ? [{id:'brokers',label:'Brokers',path:'/settings/brokers',icon:'settings',order:15.5}] : []),
      {
        id: 'dashboard',
        label: 'Dashboard',
        path: '/dashboard',
        icon: 'layout-dashboard',
        order: 10,
      },
      {
        id: 'positions',
        label: 'Positions',
        path: '/positions',
        icon: 'table',
        order: 11,
      },
      {
        id: 'option-risk',
        label: 'Option risk',
        path: '/option-risk',
        icon: 'calculator',
        order: 12,
      },
      {
        id: 'trades',
        label: 'Trades',
        path: '/trades',
        icon: 'list',
        order: 13,
      },
      {id:'account-risk',label:'Risk',path:'/risk',icon:'shield',order:14.5},
      {
        id: 'insights',
        label: 'Insights',
        path: '/insights',
        icon: 'sparkles',
        order: 14,
      },
    ].filter(item => item.id !== 'option-risk' || readDashboardConfig().showOptionRiskCalculator); },
    get routes() { return ([
      {path:'/risk',pageKind:'iframe',iframeSrc:'/domain-assets/invage/account-risk/index.html',title:'Account risk'},
      {
        path: '/option-risk',
        pageKind: 'iframe',
        iframeSrc: '/domain-assets/invage/option-risk/index.html',
        title: 'Option risk index',
      },
      {
        path: '/dashboard',
        pageKind: 'iframe',
        iframeSrc: readDashboardConfig().dashboardVersion === 'v2'
          ? '/domain-assets/invage/dashboard/v2.html'
          : '/domain-assets/invage/dashboard/index.html',
        title: 'Portfolio Dashboard',
      },
      {
        path: '/positions',
        pageKind: 'iframe',
        iframeSrc: readDashboardConfig().positionsVersion === 'v2'
          ? '/domain-assets/invage/positions/v2.html'
          : '/domain-assets/invage/positions/index.html',
        title: 'Positions',
      },
      {
        path: '/book',
        pageKind: 'iframe',
        iframeSrc: '/domain-assets/invage/book/index.html',
        title: 'Book',
      },
      {
        path: '/watchlist',
        pageKind: 'iframe',
        iframeSrc: '/domain-assets/invage/watchlist/index.html',
        title: 'Watch List',
      },
      {
        path: '/trades',
        pageKind: 'iframe',
        iframeSrc: readDashboardConfig().tradesVersion === 'v2'
          ? '/domain-assets/invage/trades/v2.html'
          : '/domain-assets/invage/trades/index.html',
        title: 'Trades',
      },
      {
        path: '/insights',
        pageKind: 'iframe',
        iframeSrc: readDashboardConfig().insightsVersion === 'v2'
          ? '/domain-assets/invage/insights/v2.html'
          : '/domain-assets/invage/insights/index.html',
        title: 'Insights',
      },
      // Utarus matchRoute returns the first prefix hit (`path.startsWith(route + '/')`).
      // `/brokers/guide` must be listed before `/brokers` or the guide URL keeps the Brokers iframe.
      {
        path: '/brokers/guide',
        pageKind: 'iframe',
        iframeSrc: '/domain-assets/invage/brokers/retired/index.html',
        title: 'Connect a broker',
      },
      {
        path: '/brokers',
        pageKind: 'iframe',
        iframeSrc: '/domain-assets/invage/brokers/retired/index.html',
        title: 'Brokers',
      },
    ] satisfies NonNullable<DomainWebUiExtension['routes']>).filter(route => route.path !== '/option-risk' || readDashboardConfig().showOptionRiskCalculator); },
    ...(consultant ? {visibleSettingsSections: ['brokers','credits','premarket-options','security']} : {}),
    settingsSections: [
      ...(consultant ? [{id:'credits',title:'Credits',description:'Your weekly AI credit allowance',icon:'credit-card',
        iframeSrc:'/domain-assets/invage/settings/credits/index.html',iframeHeightPx:520}, {id:'premarket-options',title:'Premarket options',description:'Daily short-put reports and notifications',
        iframeSrc:'/domain-assets/invage/settings/premarket/index.html',iframeHeightPx:340}, {
        id:'security',title:'Security',description:'Change password',icon:'shield',
        iframeSrc:'/domain-assets/invage/settings/security/index.html',iframeHeightPx:460}] : []),
      {id:'experience',title:'Your experience',description:'Choose the optional pages in your workspace',icon:'layout-dashboard',iframeSrc:'/domain-assets/invage/settings/experience/index.html',iframeHeightPx:460},
      {
        id: 'portfolio',
        title: 'Portfolio',
        description: 'Choose the currency used for portfolio totals',
        icon: 'layout-dashboard',
        iframeSrc: '/domain-assets/invage/settings/portfolio/index.html',
        iframeHeightPx: 300,
      },
      {
        id: 'brokers',
        title: 'Brokers',
        description: 'Connect read-only brokerage channels',
        icon: 'landmark',
        iframeSrc: '/domain-assets/invage/settings/brokers/index.html',
        iframeHeightPx: 760,
      },
    ],
    ...(consultant && process.env.INVAGE_SHOW_SIGNUP_SUBMISSIONS === 'true' ? {managementSections: [{
      id: 'signup-submissions', title: 'Signup submissions',
      description: 'Review payment evidence, approve signups and track access emails.',
      iframeSrc: '/domain-assets/invage/signup-submissions/index.html',
    }]} : {}),
    ...(consultant ? {managementUserSections:[{
      id:'velovest-manager-role',title:'Velovest manager',
      iframeSrc:'/domain-assets/invage/management/role.html',iframeHeightPx:230,
    }]} : {}),
    apiRouters: [
      ...(consultant ? [
        {mountPath: '/credits', router: createCreditsRouter(), auth: 'user' as const},
        {mountPath: '/academy-signup/admin', router: createSubmissionAdminRouter(), auth: 'admin' as const},
        {mountPath: '/management', router: createManagementRouter(), auth: 'user' as const},
      ] : []),
      {
        mountPath: '',
        router: createDashboardApiRouter(),
        auth: 'user',
      },
      {
        mountPath: '',
        router: createBrokerConnectionsRouter(),
        auth: 'user',
      },
    ],
    staticDir: invageWebUiStaticDir(),
  };
}
