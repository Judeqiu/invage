import { BrokerHttpError, BrokerParseError } from './errors.js';
import { FlexHttpError } from '../ibkr/flex-client.js';
import { FlexProtocolError } from '../ibkr/flex-parse.js';

// Only protocol codes with a known corrective action. Never persist an arbitrary
// vendor message (which may echo credentials) or infer expiry from HTTP 401.
const guidance = {
  missing: 'Broker credentials are incomplete. Update them under Manage → Access.',
  expired: 'The broker token expired. Update credentials under Manage → Access.',
  token: 'The broker rejected the token. Update credentials under Manage → Access.',
  access: 'The broker denied account access. Check permissions and credentials under Manage → Access.',
  query: 'The Flex query is invalid or unsupported. Update the Activity query under Manage → Account settings.',
  inactive: 'The Flex service account is inactive. Restore broker access and update credentials under Manage → Access.',
  ip: 'The broker blocked this IP address. Check the Flex IP restriction and update access under Manage.',
};
export type SyncPauseReason = keyof typeof guidance;

export function isSyncPauseReason(value: unknown): value is SyncPauseReason {
  return typeof value === 'string' && Object.hasOwn(guidance, value);
}

export function pauseMessage(reason: SyncPauseReason): string {
  return `Sync paused. ${guidance[reason]}`;
}

export class MissingBrokerCredentials extends BrokerParseError {}

export function syncPauseReason(broker: string, error: unknown): SyncPauseReason | undefined {
  if (error instanceof MissingBrokerCredentials) return 'missing';
  if (broker === 'ibkr' && (error instanceof FlexHttpError || error instanceof FlexProtocolError)) {
    // https://www.ibkrguides.com/complianceportal/flex3error.htm
    switch (error.code) {
      case '1010': case '1014': return 'query';
      case '1011': return 'inactive';
      case '1012': return 'expired';
      case '1013': return 'ip';
      case '1015': return 'token';
      case '1016': return 'access';
    }
  }
  if (!(error instanceof BrokerHttpError)) return;
  // https://docs.itigerup.com/docs/error-code
  if (broker === 'tiger' && error.vendorCode === '2400') return 'token';
  // https://developer.webull.com/apis/docs/trade-api/faq/
  if (broker === 'webull') {
    if (error.vendorCode === 'INVALID_TOKEN') return 'token';
    if (error.vendorCode === 'ACCOUNT_ACCESS_DENIED') return 'access';
  }
  // https://open.moomoo.com/api/overview/getting-started
  if (broker === 'moomoo' || broker === 'futubull') {
    if (error.vendorCode === '-12102') return 'expired';
    if (error.vendorCode === '-12009') return 'access';
  }
}

/** Keep protocol evidence for broker help, without logging the vendor body
 * as a nested error cause when the scheduler reports a paused sync. */
export function safePauseCause(error: unknown): unknown {
  if (error instanceof BrokerHttpError) return new BrokerHttpError('Access rejected', error.vendorCode);
  if (error instanceof FlexHttpError) return new FlexHttpError(error.code, 'Access rejected');
  if (error instanceof FlexProtocolError) return new FlexProtocolError(error.code, 'Access rejected');
}
