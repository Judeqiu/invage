import { publicBrokerAccounts } from './accounts.js';
import { latestBrokerRawData } from '../raw-data/store.js';
import type { InvestorState } from '../state/portfolio-state.js';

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
