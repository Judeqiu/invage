import { readProductProfile } from '../agents/roster.js';
import { createInspectBrokerHelpTool } from './broker_help.js';
import { createOptionDecisionReportTool } from './option_decision_report.js';
import { createFinancialScriptTool } from './financial_script.js';
import { createRestoreBrokerValuesTool } from './restore_broker_values.js';
import { createOptionRiskReportTool } from './option_risk_report.js';
import { createOptionRiskResultTool } from './option_risk_result.js';
import { createOptionRiskIndexTool } from './option_risk_index.js';
import { createOptionIndexReportTool } from './option_index_report.js';
import { createOptionQuotesTool } from './option_quotes.js';
import { createCalculationTools } from './portfolio_diagnostics.js';
import { createDataQueryTools } from './data_query.js';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import {
  createGetPortfolioTool,
  createListJournalEntriesTool,
  createPortfolioReadTools,
  createPortfolioTools,
} from './portfolio.js';
import { createGetPlaybookTool, createPlaybookTools } from './playbook.js';
import { createPortfolioAnalyzerTool } from './portfolio_analyzer.js';
import { createSaveReportTool } from './save_report.js';
import { createSendReportTool } from './send_report.js';
import {
  createSnapshotReadTools,
  createSnapshotTool,
} from './snapshot.js';
import { createQuoteTool } from './quote.js';
import {
  createHouseholdReadTools,
  createHouseholdTools,
} from './household.js';
import {
  createProjectionReadTools,
  createProjectionTools,
} from './projection.js';
import { createPropertyIntelTool } from './property_intel.js';
import { createUraCarparkTool } from './ura_carpark.js';
import {
  createOptimizePaymentPlanTool,
  createPaymentPlanTool,
} from './payment_plan.js';
import { createOpportunityCostTool } from './opportunity_cost.js';
import { createSubmitFactcheckVerdictTool } from './factcheck_verdict.js';
import {
  createComputeSleeveIndexTool,
  createListAidealSleevesTool,
  createSaveAidealNewsletterTool,
} from './aideal.js';
import {
  createApplyBrokerStatementTool,
  createListBrokerTriageTool,
  createParseBrokerRawTool,
  createReadBrokerRawTool,
  createSaveBrokerParserTool,
} from './broker_ingest.js';
import { createConfigureBrokerTool, createListBrokerAccountsTool, createSyncBrokerTool } from './broker_connect.js';
import { createConfigureIbkrFlexTool, createSyncIbkrFlexTool } from './ibkr_flex.js';
import { createInspectIbkrNavHistoryTool } from './ibkr_nav.js';
import { createOptionsInsightTool } from './options_insight.js';
import { createReconTools } from './recon.js';
import { createListOptionTradesTool } from './option_trades.js';

/**
 * Default host — direct read-only lookups and selective expert routing.
 *
 * **No books writes.** Portfolio / cash / FD / household ledger mutations are
 * Bookkeeper-only. Host may configure playbook and run read-side projections.
 */
export function createInvageTools(): AgentTool[] {
  return [
    createOptionIndexReportTool(),
    createOptionRiskIndexTool(),
    createOptionRiskResultTool(),
    createOptionRiskReportTool(),
    ...(readProductProfile() === 'consultant' ? [createOptionDecisionReportTool()] : []),
    createGetPortfolioTool(),
    createListOptionTradesTool(),
    createQuoteTool(),
    createOptionQuotesTool(),
    ...createDataQueryTools(),
    createFinancialScriptTool(),
    ...createCalculationTools(),
    createListBrokerAccountsTool(),
    createInspectBrokerHelpTool(),
    ...createPlaybookTools(),
    ...createHouseholdReadTools(),
    ...createProjectionReadTools(),
  ];
}

/**
 * Bookkeeper — **sole agent allowed to write/update books data**:
 * portfolio, cash, deposits, journals, household ledger, projection assumptions/scenarios, snapshots.
 */
export function createBookkeeperTools(): AgentTool[] {
  return [
    ...createDataQueryTools(),
    createFinancialScriptTool(),
    ...createCalculationTools(true),
    createRestoreBrokerValuesTool(),
    ...createPortfolioTools(),
    ...createHouseholdTools(),
    ...createProjectionTools(),
    ...createSnapshotTool(),
    createConfigureIbkrFlexTool(),
    createSyncIbkrFlexTool(),
    createInspectIbkrNavHistoryTool(),
    createConfigureBrokerTool(),
    createListBrokerAccountsTool(),
    createSyncBrokerTool(),
    createInspectBrokerHelpTool(),
    createListBrokerTriageTool(),
    createReadBrokerRawTool(),
    createSaveBrokerParserTool(),
    createParseBrokerRawTool(),
    createApplyBrokerStatementTool(),
    ...createReconTools(),
  ];
}

/**
 * FinancialPlanner — read books + payment-plan craft. **No ledger mutations.**
 * Journal changes → hand off to @Bookkeeper.
 */
export function createFinancialPlannerTools(): AgentTool[] {
  return [
    ...createDataQueryTools(),
    createFinancialScriptTool(),
    ...createCalculationTools(),
    ...createPortfolioReadTools(),
    ...createHouseholdReadTools(),
    ...createProjectionReadTools(),
    createOptimizePaymentPlanTool(),
    createPaymentPlanTool(),
    createOpportunityCostTool(),
    createQuoteTool(),
    createPortfolioAnalyzerTool(),
    ...createSnapshotReadTools(),
  ];
}

/**
 * InvestmentAdvisor — portfolio + thesis analysis (read-only books).
 */
export function createInvestmentAdvisorTools(): AgentTool[] {
  return [
    ...createDataQueryTools(),
    createFinancialScriptTool(),
    ...createCalculationTools(),
    createGetPortfolioTool(),
    createListOptionTradesTool(),
    createGetPlaybookTool(),
    createQuoteTool(),
    createPortfolioAnalyzerTool(),
    createSaveReportTool(),
  ];
}

/**
 * OptionsExpert — listed call/put insight. Read-only books. No mutations.
 */
export function createOptionsExpertTools(): AgentTool[] {
  return [
    createOptionIndexReportTool(),
    createOptionRiskIndexTool(),
    createOptionRiskResultTool(),
    createOptionRiskReportTool(),
    ...(readProductProfile() === 'consultant' ? [createOptionDecisionReportTool()] : []),
    ...createDataQueryTools(),
    createFinancialScriptTool(),
    ...createCalculationTools(),
    createGetPortfolioTool(),
    createListOptionTradesTool(),
    createGetPlaybookTool(),
    createQuoteTool(),
    createPortfolioAnalyzerTool(),
    createOptionsInsightTool(),
    createSaveReportTool(),
  ];
}

/**
 * Real Estate Expert — comps/research + **read** household/portfolio.
 * Property marks / payments / liability journal → @Bookkeeper.
 */
export function createRealEstateExpertTools(): AgentTool[] {
  return [
    ...createDataQueryTools(),
    createFinancialScriptTool(),
    ...createCalculationTools(),
    createPropertyIntelTool(),
    createUraCarparkTool(),
    ...createHouseholdReadTools(),
    ...createProjectionReadTools(),
    createGetPortfolioTool(),
  ];
}

/**
 * AIDeal — named-portfolio production (sleeve index, weekly pack, newsletter).
 * Read-only books. No ledger writes. No generic thesis DIY (that is InvestmentAdvisor).
 */
export function createAidealTools(): AgentTool[] {
  return [
    ...createDataQueryTools(),
    createFinancialScriptTool(),
    ...createCalculationTools(),
    createListAidealSleevesTool(),
    createComputeSleeveIndexTool(),
    createSaveAidealNewsletterTool(),
    createGetPortfolioTool(),
    createQuoteTool(),
    createPortfolioAnalyzerTool(),
    createSaveReportTool(),
  ];
}

/**
 * Factchecker — read-only re-check tools + typed verdict submit.
 * No mutations, no optimize_payment_plan, no snapshots, no save_report.
 * Exact set: tests assert name equality.
 */
export function createFactcheckerTools(): AgentTool[] {
  return [
    ...createDataQueryTools(),
    createFinancialScriptTool(),
    ...createCalculationTools(),
    createGetPortfolioTool(),
    createListOptionTradesTool(),
    createListJournalEntriesTool(),
    ...createHouseholdReadTools(),
    createGetPlaybookTool(),
    ...createProjectionReadTools(),
    createQuoteTool(),
    createPortfolioAnalyzerTool(),
    createPaymentPlanTool(),
    createOpportunityCostTool(),
    createPropertyIntelTool(),
    createUraCarparkTool(),
    createOptionsInsightTool(),
    createInspectIbkrNavHistoryTool(),
    createSubmitFactcheckVerdictTool(),
  ];
}

export { createSubmitFactcheckVerdictTool, validateFactcheckVerdict } from './factcheck_verdict.js';
