/**
 * Connector catalog — capability descriptions keyed by id.
 * Selection is catalog.get(id), never keyword matching on user text.
 */

import { IBKR_CHANNEL } from '../ibkr/flex-map.js';

export type CredentialFieldType = 'secret' | 'text';
export type CredentialWidget = 'input' | 'textarea';
export type CredentialFormat = 'plain' | 'pem';

export interface CredentialFieldDef {
  id: string;
  label: string;
  type: CredentialFieldType;
  required: boolean;
  help?: string;
  widget?: CredentialWidget;
  format?: CredentialFormat;
}

export interface BrokerConnectorDef {
  id: string;
  displayName: string;
  channel: string;
  capability: string;
  credentialFields: CredentialFieldDef[];
  helpNotes?: string[];
  /** Ordered Client Portal / vendor steps (IP note is assembled at GET time). */
  helpSteps?: string[];
  helpPrompt?: { text: string; documentation: string; maxCharacters: number };
  helpHref?: string;
  helpHrefLabel?: string;
  ipWhitelistHelp?: boolean;
  syncQueryFieldId?: string;
}

export const BROKER_CATALOG: readonly BrokerConnectorDef[] = [
  {
    id: 'ibkr',
    displayName: 'Interactive Brokers',
    channel: IBKR_CHANNEL,
    capability:
      'Read-only IBKR Flex Web Service. Pulls Open Positions and Cash Report into the selected account channel and imports option execution history when Trades is included. Cannot trade or submit orders. Activity data is prior-day; dashboard marks stay Yahoo.',
    credentialFields: [
      {
        id: 'token',
        label: 'Flex Web Service token',
        type: 'secret',
        required: true,
        help: 'Copy the Current Token from Flex Web Service Configuration in IBKR Client Portal.',
      },
      {
        id: 'activity_query_id',
        label: 'Activity Flex Query ID',
        type: 'text',
        required: true,
        help: 'Copy the Query ID from the info icon beside your saved Activity Flex Query in IBKR. See Setup instructions for the report fields.',
      },
      {
        id: 'tradeconf_query_id',
        label: 'Trade Confirmation Flex Query ID',
        type: 'text',
        required: false,
        help: 'Leave blank for this setup. Velovest imports from the Activity Flex Query.',
      },
    ],
    helpNotes: [
      'Before saving the report, use Edit Manually to check these settings. Choose XML and Last Business Day, use the account you want to connect, and include Account ID on the report rows.',
      'In Cash Report, include Currency and Ending Cash. In Net Asset Value (NAV) in Base, include Report Date, Currency, Cash and Total for the account value and any base-currency cash total.',
      'In Open Positions, choose Summary. Include Account ID, Currency, Asset Class, Symbol, Quantity, Mark Price, and Cost Basis Price or Cost Basis Money. For options, also include Multiplier, Underlying Symbol, Strike, Expiry and Put/Call.',
      'In Trades, select Executions. Include Level of Detail, Trade ID, Conid, Date/Time, Asset Class, Currency, Buy/Sell, Quantity and Proceeds. For options, also include Multiplier, Underlying Symbol, Strike, Expiry and Put/Call. Include Open/Close Indicator, IB Commission and IB Commission Currency for trade classification and fees.',
      'Use YYYYMMDD for dates and HHMMSS for times, with a semicolon between them. Include Option Exercises, Assignments and Expirations if you want broker-confirmed option outcomes.',
    ],
    helpSteps: [
      'In IBKR Client Portal, go to Performance & Reports → Flex Queries. Open Flex Web Service Configuration, enable the service and save. Copy the Current Token.',
      'In Velovest, paste it into Flex Web Service token and click Save access.',
      'In IBKR Flex Queries, click Configure with AI, paste the prompt below and click Generate Flex Query. You can also create an Activity Flex Query manually. Review the fields below before saving.',
      'Use the info icon beside the saved query to copy its Query ID. Enter it in Velovest, click Find accounts, choose your account and click Add account.',
      'Click Preview on the new account card and check the positions, cash currencies and any warnings. Use Sync latest for recent data or Full sync to bring in available history.',
    ],
    helpPrompt: {
      text: 'XML Activity Flex, Last Business Day. Open Positions, Cash Report (Currency, Ending Cash), Net Asset Value (NAV) in Base, Trades Executions with Level of Detail, Trade ID, Conid, Date/Time, Proceeds.',
      // The prompt counter appears in the official guide's screenshot.
      maxCharacters: 200,
      documentation: 'https://www.ibkrguides.com/clientportal/configure-flex-with-ai.htm',
    },
    helpHref: 'https://www.interactivebrokers.com/docs/web-api/flex-web-service/client-portal-configuration/enable-and-create-access-token',
    helpHrefLabel: 'Flex Web Service docs',
    ipWhitelistHelp: true,
    syncQueryFieldId: 'activity_query_id',
  },
  {
    id: 'tiger',
    displayName: 'Tiger Brokers',
    channel: 'tiger',
    capability:
      'Read-only Tiger Brokers OpenAPI. Pulls a live snapshot of stock, option, and fund positions plus per-currency cash into the selected account channel. Cannot trade or submit orders. Snapshot time is the UTC date of Sync (not prior-day Flex). Dashboard marks stay Yahoo. Sync latest refreshes recent data; Full sync imports available history into shared agent queries. Coverage gaps remain explicit. Paper accounts ingest only if you select a paper account ID.',
    credentialFields: [
      {
        id: 'tiger_id',
        label: 'Tiger ID',
        type: 'text',
        required: true,
        help: 'Developer ID from https://developer.itigerup.com/profile.',
      },
      {
        id: 'account',
        label: 'Account',
        type: 'text',
        required: true,
        help: 'Global (U…), Prime (5–10 digits), or paper (17 digits). Paper only if you intend to ingest sim.',
      },
      {
        id: 'license',
        label: 'License',
        type: 'text',
        required: true,
        help: 'e.g. TBSG, TBHK, TBNZ. Must match the developer portal license.',
      },
      {
        id: 'private_key',
        label: 'RSA private key',
        type: 'secret',
        required: true,
        widget: 'textarea',
        format: 'pem',
        help: 'Shown once at developer registration. PKCS#1 or PKCS#8 PEM. Never echoed.',
      },
      {
        id: 'token',
        label: 'TBHK token',
        type: 'secret',
        required: false,
        help: 'Required for TBHK (~30-day). Paste-rotate when expired. Other licenses omit.',
      },
      {
        id: 'secret_key',
        label: 'Institutional secret key',
        type: 'secret',
        required: false,
        help: 'Institutional accounts only. Individuals leave blank.',
      },
    ],
    helpNotes: [
      'Optional IP whitelist: if Settings shows an egress IPv4, paste it on the developer portal. Rotating egress without a whitelist is fine; a stale whitelist fails like IBKR 1013.',
      'Invage never places or cancels orders. Choose a paper account only if you want simulated lots in its own account channel.',
    ],
    helpSteps: [
      'Sign in to the Tiger Developer Center with your Tiger account. Activate OpenAPI access and complete the API agreement.',
      'From Developer Information, copy the Tiger ID, license and RSA private key into the matching fields in Velovest, then click Save access. For a TBHK license, also enter the token from Tiger.',
      'Enter the trading account ID from Tiger in Broker account, give it a name and click Add account.',
      'Click Preview on the new account card to review the positions and cash, then click Sync latest or Full sync for available history.',
    ],
    helpHref: 'https://docs-en.itigerup.com/docs/prepare',
    helpHrefLabel: 'Tiger OpenAPI docs',
    ipWhitelistHelp: true,
  },
  {
    id: 'moomoo',
    displayName: 'MooMoo',
    channel: 'moomoo',
    capability:
      'Read-only moomoo Cloud Open API (not the local OpenD gateway). Pulls a live snapshot of stock and listed option lots, per-currency cash and aggregate fund value into the selected account channel. Cannot trade or submit orders. Requests trade:read only. Snapshot time is the UTC date of Sync. Dashboard marks stay Yahoo. Sync also imports all available paginated stock/option fills, historical parent orders and spread legs. Broker-managed moomoo channels are separate from jude_futu — existing Futu-tagged lots and FDs stay until you move them.',
    credentialFields: [
      {
        id: 'app_key',
        label: 'AppKey ID',
        type: 'text',
        required: true,
        help: 'From https://open.moomoo.com/dashboard User Center.',
      },
      {
        id: 'private_key',
        label: 'AppKey private key',
        type: 'secret',
        required: true,
        widget: 'textarea',
        format: 'pem',
        help: 'Local private key matching the public key uploaded for the AppKey. Ed25519 or RSA. Never echoed.',
      },
      {
        id: 'acc_id',
        label: 'Trading account',
        type: 'text',
        required: false,
        help: 'After saving your AppKey, click Find accounts and choose the trading account you want to connect.',
      },
      {
        id: 'sign_alg',
        label: 'Signature algorithm',
        type: 'text',
        required: false,
        help: 'Ed25519 (default) or RSA-SHA256. Must match the AppKey.',
      },
    ],
    helpNotes: [
      'Do not install OpenD and do not unlock trade. Invage talks only to https://webapi.moomoo.com.',
      'Invage gets trading accounts from the OpenAPI Get Authorized Trading Accounts endpoint. The profile moomoo ID and account card number are different identifiers.',
      'jude_futu is a manual custody tag. Enabling moomoo does not move those lots or FDs.',
    ],
    helpSteps: [
      'Sign in to the MooMoo OpenAPI dashboard and open AppKey Management. Create an AppKey for reading account and trade data.',
      'Choose Ed25519 or RSA and upload its public key to MooMoo. Paste the matching private key and AppKey ID into Velovest, choose the same Signature algorithm and click Save access.',
      'Click Find accounts, select the intended account, name it and click Add account.',
      'Click Preview on the new account card to review the positions and cash, then click Sync latest or Full sync for available history.',
    ],
    helpHref: 'https://open.moomoo.com/api/overview/getting-started',
    helpHrefLabel: 'moomoo OpenAPI docs',
    ipWhitelistHelp: false,
  },
  {
    id: 'futubull',
    displayName: 'Futubull',
    channel: 'futubull',
    capability:
      'Read-only Futu Cloud Open API (not the local OpenD gateway). Pulls a live snapshot of stock and listed option lots plus per-currency cash into the selected account channel. Cannot trade or submit orders. Invage only queries account and market data. Snapshot time is the UTC date of Sync. Dashboard marks stay Yahoo. Sync also imports all available paginated stock/option fills, historical parent orders and spread legs. Sync latest requests recent data; Full sync imports available history. Unavailable expired-contract metadata and fees remain explicitly unknown. Broker-managed futubull channels are separate from jude_futu — existing Futu-tagged lots and FDs stay until you move them.',
    credentialFields: [
      {
        id: 'app_key',
        label: 'AppKey ID',
        type: 'text',
        required: true,
        help: 'Create an AppKey in User Center at https://open.futunn.com/dashboard. Use the Futubull login for the account you want to connect.',
      },
      {
        id: 'private_key',
        label: 'AppKey private key',
        type: 'secret',
        required: true,
        widget: 'textarea',
        format: 'pem',
        help: 'Paste the entire private-key PEM file, including BEGIN and END PRIVATE KEY lines. It must match the public key uploaded to Futu; a public key or password will not work. Never echoed.',
      },
      {
        id: 'acc_id',
        label: 'Trading account',
        type: 'text',
        required: false,
        help: 'Click Find accounts after saving access, then choose the authorized account. Use the discovered API account ID, not your Futubull profile ID or account card number.',
      },
      {
        id: 'sign_alg',
        label: 'Signature algorithm',
        type: 'text',
        required: false,
        help: 'Ed25519 (default) or RSA-SHA256. Must match the AppKey.',
      },
    ],
    helpNotes: [
      'Follow the API Key / AppKey section of the Futu documentation for this form. Its OAuth client ID and access token cannot be used in the AppKey fields.',
      'Upload futubull-public.pem to Futu. Paste futubull-private.pem into the AppKey private key field in Velovest and keep a secure copy.',
      'If Find accounts returns nothing, confirm that the developer login and AppKey belong to the intended Futubull account. Invage can list only accounts authorized by Futu for that key.',
      'For a signature error, check that the AppKey, uploaded public key, private key, and signature algorithm all match. For an invalid PEM error, paste the full private-key file with its header, footer, and line breaks.',
      'Cloud setup requires no OpenD or Python. Existing saved OpenD connections remain supported. Futubull sync keeps its own account channel; it does not move moomoo or manual jude_futu holdings.',
    ],
    helpSteps: [
      'In Settings → Brokers, click Add broker account and choose Futubull.',
      'Open https://open.futunn.com/dashboard and sign in with the Futubull account you want to connect. In Futu’s setup documentation, use the API Key / AppKey method.',
      'Generate a key pair on your computer. In a new folder, open Terminal with OpenSSL installed and run: openssl genpkey -algorithm ED25519 -out futubull-private.pem',
      'Create the matching public-key file by running: openssl pkey -in futubull-private.pem -pubout -out futubull-public.pem',
      'In the Futu dashboard, open User Center, create an AppKey, choose Ed25519, and upload futubull-public.pem. Copy the resulting AppKey ID.',
      'Back in Velovest, enter the AppKey ID, paste the complete contents of futubull-private.pem into AppKey private key, and set Signature algorithm to Ed25519. For an existing RSA AppKey, choose RSA-SHA256 and use the matching private key.',
      'Click Save access, then Find accounts. Choose the intended account using its account card ending, enter an account label, and click Add account.',
      'On the new account card, click Preview and check the positions, cash currencies, and skipped rows. Click Sync latest to import current data; use Full sync when you want the available historical trades too.',
    ],
    helpHref: 'https://open.futunn.com/api/overview/getting-started',
    helpHrefLabel: 'Futu Cloud OpenAPI docs',
    ipWhitelistHelp: false,
  },
  {
    id: 'webull',
    displayName: 'Webull',
    channel: 'webull',
    capability:
      'Read-only Webull OpenAPI. Pulls a live snapshot of equity and single-leg listed option lots plus per-currency cash into the selected account channel. Cannot trade or submit orders. Snapshot time is the UTC date of Sync. Dashboard marks stay Yahoo. Combo/multi-leg options are skipped. Sync latest refreshes recent data; Full sync imports available history into shared agent queries. Coverage gaps remain explicit. Paper/sandbox hosts are not used.',
    credentialFields: [
      {
        id: 'app_key',
        label: 'App Key',
        type: 'text',
        required: true,
        help: 'From Developer Tool → API Keys Management on the Webull website for your license.',
      },
      {
        id: 'app_secret',
        label: 'App Secret',
        type: 'secret',
        required: true,
        help: 'Shown when you Generate Key. Never echoed. Used only to sign requests (not sent as a header).',
      },
      {
        id: 'region',
        label: 'Region',
        type: 'text',
        required: true,
        help: 'License host: us, hk, jp, sg, th, au, my, uk, or eu. Must match the site where you created the key.',
      },
      {
        id: 'account_id',
        label: 'Account ID',
        type: 'text',
        required: false,
        help: 'Optional. Required when more than one brokerage account is on the key.',
      },
      {
        id: 'access_token',
        label: 'Access token',
        type: 'secret',
        required: false,
        help: 'For in-app 2FA, use Create token below and approve it in Webull, or paste a token here. Rotate when it expires.',
      },
    ],
    helpNotes: [
      'Invage never places or cancels orders. App Secret is HMAC-only; it is not sent in HTTP headers.',
      'US individual API applications typically need about $100 net account value and a 1–2 business day review.',
      'Institutional IP whitelist: if Settings shows an egress IPv4, paste it in the Webull portal. Individuals usually skip the whitelist.',
    ],
    helpSteps: [
      'Open the official Webull website for your license (for example webull.com, webull.hk, or webull.com.sg) and sign in.',
      'Avatar → Developer Tool → My Application. Submit the API application and wait for approval (often 1–2 business days).',
      'API Keys Management → register the app → Generate Key. Copy App Key and App Secret (secret shown once).',
      'Enter App Key, App Secret and the region that issued them in Velovest, then click Save access.',
      'If your Webull API has two-factor authentication enabled, click Create token and confirm it in the Webull app. Use Check token to confirm the status is NORMAL.',
      'Click Find accounts, select the intended account, name it and click Add account. Use Preview to check the data, then click Sync latest or Full sync for available history.',
    ],
    helpHref: 'https://developer.webull.com/apis/docs/getting-started',
    helpHrefLabel: 'Webull OpenAPI docs',
    ipWhitelistHelp: false,
  },
];

export function getBrokerConnector(id: string): BrokerConnectorDef {
  const found = BROKER_CATALOG.find((c) => c.id === id);
  if (!found) {
    throw new Error(`Unknown broker connector "${id}".`);
  }
  return found;
}

export function assertIbkrChannelMatchesCatalog(): void {
  const ibkr = getBrokerConnector('ibkr');
  if (ibkr.channel !== IBKR_CHANNEL) {
    throw new Error(
      `IBKR catalog channel "${ibkr.channel}" must equal IBKR_CHANNEL "${IBKR_CHANNEL}".`,
    );
  }
}

export function assertCatalogChannelEqualsId(): void {
  for (const def of BROKER_CATALOG) {
    if (def.channel !== def.id) {
      throw new Error(`Catalog connector "${def.id}" channel "${def.channel}" must equal id.`);
    }
  }
}
