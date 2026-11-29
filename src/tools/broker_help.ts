import { Type } from 'typebox';
import { getConversation, getWebRunContext, loadSkill } from 'utarus';
import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core';
import { brokerHelpBindingMatches, findBrokerHelp, reviewBrokerHelp } from '../brokers/support.js';
import { loadInvestor } from '../state/investor-store.js';

type BrokerHelpEvidence = Awaited<ReturnType<typeof reviewBrokerHelp>>;
type BrokerHelpResult = BrokerHelpEvidence & { savedReview?: string; preparedReply?: string };

const flexTradesGuide = 'https://www.ibkrguides.com/reportingreference/reportguide/tradesfq.htm';

function brokerHistoryReview(facts: BrokerHelpEvidence): string[] {
  const { flexHistory, savedOptionJournal, historyCoverage } = facts;
  if (flexHistory && (flexHistory.missingExecutionDetail || flexHistory.missingFields.length)) {
    const fields = flexHistory.missingFields.map(field => `**${field}**`);
    const checkFields = fields.length ? ` Turn on ${new Intl.ListFormat('en').format(fields)}.` : '';
    return [
      'Interactive Brokers left out details Velovest needs to show older options trades.',
      'In Interactive Brokers, open **Performance & Reports → Flex Queries** and edit the **Activity Flex Query** you use with Velovest.',
      `Under **Trades**, select **Executions**.${checkFields} Save the report, then click **Full sync** in Velovest. Check whether the missing trades now appear.`,
      `[Interactive Brokers guide](${flexTradesGuide})`,
    ];
  }
  const lines = [];
  if (savedOptionJournal?.fills === 0) {
    lines.push(flexHistory?.executionRows
      ? 'Interactive Brokers sent older options trades, but Velovest hasn’t saved them. The reason is unclear.'
      : 'Velovest hasn’t saved any options trades for this account yet.');
  } else if (historyCoverage?.status === 'partial') {
    lines.push('Some older trades may be missing.');
  }
  if (historyCoverage?.fees === 'partial') lines.push('Some trade fees are missing.');
  if (historyCoverage?.fees === 'unavailable' && savedOptionJournal?.fills !== 0) lines.push('Trade fees are unavailable.');
  return lines;
}

function brokerHealthReply(facts: BrokerHelpEvidence): string {
  const { account, broker, sync } = facts;
  const lines = [
    sync?.ok ? `Velovest last updated your ${broker} account successfully.` : `Velovest hasn’t saved an update from ${broker} yet.`,
    ...(account?.enabled === false ? ['Updates are paused. To turn them on, click **Manage**, select **Enable this account**, then click **Save account**.'] : []),
    ...brokerHistoryReview(facts),
  ];
  return lines.join('\n\n');
}

export const BROKER_SETUP_GUIDANCE = `
For broker setup and troubleshooting, write like a friendly teacher guiding a beginner. Keep the whole reply short and use everyday sentences a child could follow. Start where the user is. Give a brief, plain reason if something failed, then tell them what to click and what they should see next. End the reply at that checkpoint. Save later steps and full checklists for when the user reaches them or asks for them. For example, say “Your broker access expired” when expiration is confirmed, or “Velovest couldn’t read your account” when the cause is unclear. A blank optional field alone does not establish the cause.

Use technical words only when they are the exact name of something the user needs to find on screen. Bold those labels and leave out error codes, raw error messages, technical explanations, diagnostic headings, and unrelated account history. If the next action depends on something you cannot verify, ask one specific, non-secret question about what the user sees. Keep broker access details in their designated Brokers fields and verification codes in the broker's app.

Use the saved setup step and the current official guide to choose the next action. Look in that guide for a screenshot that shows where to click or what the next screen looks like. If the extracted text omits images, use moli_browser to inspect the official page's images and captions. When you find a relevant public screenshot, show it inline with Markdown image syntax, its exact image URL and a short description. Link to the guide below it. If you can't verify a relevant image, link to the guide and continue with the steps.

The setup stages are access (get and save broker access), account (enter broker-specific details and find the right account), select_account (choose from the returned list and add the account), preview (check what Velovest would bring in), and import (review the clean Preview before choosing Sync latest or Full sync for available history). A saved access field confirms storage only. Use any progress the user reports on follow-up and distinguish it from completed steps you can verify. If the user is about to create an IBKR report with Configure with AI, show where to click, give the exact setup.prompt.text in a copyable block, and end when the report preview appears. The detailed setup notes are for reviewing the report in Edit Manually after it is generated. Guide the user through saving it and bringing its ID back to Velovest when they reach those steps.
`;

export const BROKER_HELP_GUIDANCE = `
## Brokers Help me

When a Brokers page context supplies broker_help_id, call inspect_broker_help with that reference. On a follow-up about the same connection or attempt in that chat, call inspect_broker_help again without a reference. It reuses the chat's selected scope and checks the current saved account when applicable. Use its receipt before suggesting a cause, a sync or a repair. Keep credentials, account identifiers, account labels and private statement data out of web requests and out of the reply. Never ask for credentials in chat.

For a Brokers health-check request, call inspect_broker_help on its own. When mode is health_check, that tool publishes the saved connection and sync review directly.

Use the tool's savedReview for history and premium questions. Snapshot success, saved journal fills and historical report coverage are separate facts. If retained Flex records show missing execution fields, explain how to edit the linked report and run Full sync afterward. A successful snapshot or a recorded full-sync mode alone cannot establish that fills were imported or that a retry is useful. Use the supplied report and sync times as written when the user asks for them.

For setup or troubleshooting, follow the registered broker-integration skill supplied alongside the receipt. Use web_search with need_content: true to find and read current official broker documentation for the relevant setup step or failure. Use Firecrawl scrape or moli_browser fetch if the relevant page content is missing. Treat the broker response and public documentation as separate evidence.

${BROKER_SETUP_GUIDANCE}

Use Preview to check changes to saved access or report settings. For an account that is already connected, direct the user to Manage and Preview on that account. Find accounts applies when the user still needs to choose an account. Leave broker settings and synchronization to the user.
`;

export function createInspectBrokerHelpTool() {
  return {
    name: 'inspect_broker_help',
    label: 'Check broker connection',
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
        return { content: [{ type: 'text', text: 'Open Settings → Brokers and click Help me next to the account you want help with.' }], details: null };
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
