export type TigerHttpMethod = 'accounts' | 'positions' | 'assets' | 'prime_assets' | 'orders' | 'order_transactions' | 'fund_details';

export interface TigerGatewayEnvelope {
  code: number | string;
  message?: string;
  data: unknown;
  timestamp?: string | number;
  sign?: string;
}

export interface TigerRawBundle {
  history_error?: string;
  history_pause?: import('../brokers/sync-pause.js').SyncPauseReason;
  schema: 'invage.tiger.raw.v1';
  fetched_at: string;
  gateway: string;
  account: string;
  license: string;
  account_kind: 'global' | 'prime' | 'paper';
  managed_accounts: TigerGatewayEnvelope | null;
  assets: { method: 'assets' | 'prime_assets'; envelope: TigerGatewayEnvelope };
  positions: {
    STK: TigerGatewayEnvelope;
    OPT: TigerGatewayEnvelope;
    FUND: TigerGatewayEnvelope;
  };
  /** Complete history pages, retained independently of the positions snapshot. */
  history?: { start:number; end:number; mode:'full'|'incremental'; orders:Record<string,unknown>[]; transactions:Record<string,unknown>[]; fund_details?:{from:string;through:string;complete:boolean;rows:Record<string,unknown>[];segments?:string[];gaps?:string[]}; gaps:Array<{kind:'orders'|'coverage';reference:string|null;reason:string}> };
  option_history?: {
    start: number;
    end: number;
    orders: Record<string, unknown>[];
    transactions: Record<string, unknown>[];
  };
}

export function envelopeOk(env: TigerGatewayEnvelope): boolean {
  return env.code === 0 || env.code === '0';
}
