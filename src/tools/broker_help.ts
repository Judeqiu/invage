import { Type } from 'typebox';
import { getConversation, getWebRunContext, loadSkill } from 'utarus';
import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core';
import { brokerHelpBindingMatches, findBrokerHelp, reviewBrokerHelp } from '../brokers/support.js';
import { loadInvestor } from '../state/investor-store.js';

type BrokerHelpEvidence = Awaited<ReturnType<typeof reviewBrokerHelp>>;
type BrokerHelpResult = BrokerHelpEvidence & { savedReview?: string; preparedReply?: string };

const flexTradesGuide = 'https://www.ibkrguides.com/reportingreference/reportguide/tradesfq.htm';

function utcTime(at: string): string | undefined {
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return undefined;
  return new Intl.DateTimeFormat('en-SG', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }).format(date) + ' UTC';
}

function brokerHistoryReview(facts: BrokerHelpEvidence): string[] {
  const { flexHistory, savedOptionJournal, historyCoverage } = facts;
  const lines = [];
  if (savedOptionJournal?.fills === 0) {
    lines.push('Velovest has no saved option fills for this connection. Its Premium and Net Premium cards use recorded option trade cash flows.');
  }
  if (flexHistory && (flexHistory.missingExecutionDetail || flexHistory.missingFields.length)) {
    const at = utcTime(flexHistory.at);
    const source = at ? `The retained historical IBKR reports from the sync at ${at}` : 'The retained historical IBKR reports';
    const findings = flexHistory.missingFields.length
      ? `contain option trade rows with missing execution fields (${flexHistory.missingFields.join(', ')}).`
      : 'contain option trade rows without any at the Executions level.';
    lines.push(`${source} ${findings}`);
    lines.push('In IBKR Client Portal, open **Performance & Reports → Flex Queries** and edit the **Activity Flex Query** whose ID is saved for this connection in Velovest Brokers. In **Trades**, select **Executions** and include **Level of Detail**, **Trade ID**, and **Date/Time**. Keep the existing fields enabled, and include **Conid**, **Open/Close Indicator**, and **IB Commission Currency** for contract, position and fee details. Save the query, then run **Full sync** in Velovest Brokers to retrieve the historical fills.');
    lines.push(`[IBKR Flex Trades fields](${flexTradesGuide})`);
  } else if (flexHistory?.executionRows && savedOptionJournal?.fills === 0) {
    lines.push('The retained historical IBKR reports contain execution-level option rows. Review the saved import outcome for that run to determine why they did not reach the journal.');
  } else if (historyCoverage?.status === 'partial') {
    lines.push('Saved trade history coverage is partial.');
    if (savedOptionJournal?.fills === 0 && !flexHistory) {
      lines.push('The saved records do not identify why option fills are missing.');
    }
  }
  if (historyCoverage?.fees === 'partial') lines.push('Some historical fees are missing.');
  if (historyCoverage?.fees === 'unavailable' && savedOptionJournal?.fills !== 0) lines.push('Historical fee coverage is unavailable.');
  return lines;
}

function brokerHealthReply(facts: BrokerHelpEvidence): string {
  const { account, broker, sync, historyCoverage } = facts;
  const historyNeedsAttention = facts.flexHistory?.missingExecutionDetail || !!facts.flexHistory?.missingFields.length;
  const savedSyncSummary = historyNeedsAttention ? 'The last sync saved the account snapshot. Trade history needs attention.' :
    historyCoverage?.status === 'partial' ? 'The last sync saved the account snapshot.' :
      'The last saved sync succeeded with no recorded import warnings.';
  const lines = [
    `**${broker} connection health**`,
    account?.enabled === false ? 'Syncing is paused for this account.' : '',
    sync?.ok ? savedSyncSummary : 'Velovest has no saved sync for this account yet.',
  ];
  if (sync?.ok) {
    const recordedAt = utcTime(sync.at);
    if (recordedAt) lines.push(`Velovest recorded that sync on ${recordedAt}.`);
    if (sync.statementDate) lines.push(`The broker statement was dated ${sync.statementDate}.`);
  }
  lines.push(...brokerHistoryReview(facts));
  lines.push('This check uses Velovest’s saved records.');
  return lines.filter(Boolean).join('\n\n');
}

export const BROKER_SETUP_GUIDANCE = `
For broker setup, use the receipt's setup.stage, setup.steps and setup.notes with current official documentation for that provider and transport. Start from the user's current screen and what they already finished. Speak in plain language and use the actual portal and Velovest button labels. Give the next action and what they should see afterward. Save detailed prerequisites and later steps for when they are relevant or the user asks for a checklist. Explain unfamiliar terms in a few words. If their screen differs, ask one specific, non-secret question to resolve it. Use any progress the user reports on follow-up, and distinguish that from steps verified by the receipt.

The setup stages are access (get and save broker access), account (enter broker-specific details and find the right account), select_account (choose from the returned list and add the account), preview (inspect what Velovest would import), and import (a clean Preview was recorded; review it before choosing Sync latest or Full sync for available history). A saved access field confirms storage only. Keep any credentials in their designated Brokers fields and verification codes in the broker's app. If IBKR users choose Configure with AI, offer the exact setup.prompt.text as a separate copyable block. Refer to its documentation and guide them through Edit Manually to verify the generated sections before they save. Use the supplied prompt as written.
`;

export const BROKER_HELP_GUIDANCE = `
## Brokers Help me

When a Brokers page context supplies broker_help_id, call inspect_broker_help with that reference. On a follow-up about the same connection or attempt in that chat, call inspect_broker_help again without a reference. It reuses the chat's selected scope and checks the current saved account when applicable. Use its receipt before suggesting a cause, a sync or a repair. Keep credentials, account identifiers, account labels and private statement data out of web requests and out of the reply. Never ask for credentials in chat.

For a Brokers health-check request, call inspect_broker_help on its own. When mode is health_check, that tool publishes the saved connection and sync review directly.

Use the tool's savedReview for history and premium questions. Snapshot success, saved journal fills and historical report coverage are separate facts. If retained Flex records show missing execution fields, explain how to edit the bound Activity query and that a Full sync is needed afterward. A successful snapshot or a recorded full-sync mode alone cannot establish that fills were imported or that a retry is useful. Use the supplied report and sync times as written. If evidence is unavailable, state the remaining uncertainty before attributing a cause.

For setup or troubleshooting, follow the registered broker-integration skill supplied alongside the receipt. Use web_search with need_content: true to find and read current official broker documentation for the relevant setup step or failure. Use Firecrawl scrape or moli_browser fetch if the relevant page content is missing. Treat the broker response and public documentation as separate evidence.

${BROKER_SETUP_GUIDANCE}

Keep the first reply short. For troubleshooting, state the observed issue, the specific setting or field to check, and how to verify it from Brokers. Use Preview for a change to saved access or report fields, and Sync latest once Preview succeeds. Link any official page you verified. Leave broker settings and synchronization to the user.
`;

export function createInspectBrokerHelpTool() {
  return {
    name: 'inspect_broker_help',
    label: 'Inspect broker setup and sync diagnostics',
    description: 'Review saved health, option fills, report coverage and next steps for the selected broker in this Help me chat. Omit the reference on follow-up to reuse the chat scope. Read-only.',
    parameters: Type.Object({ broker_help_id: Type.Optional(Type.String()) }),
    execute: async (_id, raw) => {
      const { broker_help_id } = raw as { broker_help_id?: unknown };
      const context = getWebRunContext();
      const messages = context?.humanInput ? (await getConversation(context.userId, context.conversationId)).messages : [];
      const currentIndex = messages.findIndex(item => item.id === context?.humanInput?.messageId && item.role === 'user');
      const attached = messages[currentIndex]?.pageContext?.value.broker_help_id;
      const prior = messages.slice(0, Math.max(0, currentIndex)).reverse()
        .find(item => item.role === 'user' && typeof item.pageContext?.value.broker_help_id === 'string');
      const reference = attached ?? broker_help_id ?? prior?.pageContext?.value.broker_help_id;
      const receipt = context?.userId ? findBrokerHelp(context.userId, reference) : null;
      const state = context?.userId && receipt?.connectionId ? (await loadInvestor(context.userId)).state : undefined;
      if (!receipt || (state && !brokerHelpBindingMatches(state, receipt))) {
        return { content: [{ type: 'text', text: 'Diagnostics are unavailable for this account or connection.' }], details: null };
      }
      const facts: BrokerHelpEvidence = state ? await reviewBrokerHelp(state, receipt, attached !== receipt.id) : receipt.facts;
      const savedReview = brokerHistoryReview(facts).join('\n\n') || undefined;
      const evidence = { ...facts, savedReview,
        ...(facts.mode === 'troubleshooting' ? { triageSkill: loadSkill('broker-integration') } : {}) };
      const preparedReply = facts.mode === 'health_check' && attached === receipt.id ? brokerHealthReply(facts) : undefined;
      return { content: [{ type: 'text', text: JSON.stringify(evidence) }], details: { ...facts, savedReview, preparedReply } };
    },
    renderReceipt(result: AgentToolResult<BrokerHelpResult | null>) {
      return result.details?.preparedReply;
    },
  } satisfies AgentTool & { renderReceipt(result: AgentToolResult<BrokerHelpResult | null>): string | undefined };
}
