import { publicBrokerAccounts } from './accounts.js';
import { latestBrokerRawData } from '../raw-data/store.js';
import type { InvestorState } from '../state/portfolio-state.js';
import { portfolioRepository } from '../state/projection-db.js';
import { brokerSyncRetry } from './sync-retries.js';

/** Prepare settings data on writes and during import of existing accounts. */
export function prepareBrokerConnectionMetadata(state: InvestorState) {
  const { connections, sources } = publicBrokerAccounts(state);
  return {
    sources,
    connections: connections.map(({ metrics: _metrics, ...connection }) => ({
      ...connection,
      latest_raw_data: latestBrokerRawData(state.user.id, connection.channel),
    })),
  };
}

export type BrokerConnectionMetadata = ReturnType<typeof prepareBrokerConnectionMetadata>;

/** Retry receipts can change after the connection's last account write. */
export async function publishBrokerRetryMetadata(userId: string, connectionId: string, binding: string, accessRevision?: string) {
  const repository = portfolioRepository();
  if (!repository) return;
  try {
    const retry = brokerSyncRetry(userId, connectionId, binding, accessRevision);
    await repository.updateBrokerRetryMetadata(userId, connectionId, binding, retry);
  } catch (error) {
    console.error('[broker/connection-metadata] Could not publish sync retry status', error);
  }
}
