import { tigerLedgerBundle } from './cash-ledger.js';

// Synthetic reproduction of the archived shape: multiple US stock fills share
// a missing, high-precision order ID alongside unrelated option executions.
export function tigerParentHistory(detail: (id: string) => Response) {
  const bundle = tigerLedgerBundle();
  const time = Date.parse(bundle.fetched_at);
  const stock = { secType: 'STK', symbol: 'AAPL', market: 'US', currency: 'USD', action: 'BUY' };
  const option = { ...stock, secType: 'OPT', right: 'CALL', expiry: '20261218', strike: '205', action: 'SELL' };
  const parentId = '90071992547409931';
  const order = { ...option, account: bundle.account, id: 'opt', multiplier: '100', isOpen: true,
    status: 'Filled', openTime: time, orderType: 'LMT', filledQuantity: '1', commission: '1', gst: '0' };
  const fill = { accountId: bundle.account, transactionTime: time, filledQuantity: '1', filledQuantityScale: 0 };
  const stocks = ['buy-a', 'buy-b'].map(id => ({ ...stock, ...fill, id, orderId: parentId,
    filledPrice: '200', filledAmount: '200' }));
  const options = [{ ...option, ...fill, id: 'sell', orderId: order.id, filledPrice: '3', filledAmount: '300' }];
  const lookups: string[] = [];
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    if (!init?.body) return Response.json([]);
    const { method, biz_content } = JSON.parse(String(init.body));
    const { id, sec_type } = JSON.parse(biz_content);
    const ok = (data: unknown) => Response.json({ code: 0, data });
    switch (method) {
      case 'accounts': return ok([{ account: bundle.account, accountType: 'PRIME' }]);
      case 'prime_assets': return Response.json(bundle.assets.envelope);
      case 'positions': return ok({ items: [] });
      case 'orders':
        if (!id) return ok({ items: [order] });
        lookups.push(id);
        return detail(id);
      case 'order_transactions': return ok({ items: sec_type === 'STK' ? stocks : options });
      case 'fund_details': return ok({ page: 1, pageCount: 0, itemCount: 0, items: [] });
      default: throw new Error('Unexpected broker request');
    }
  };
  return { fetch, parentId, lookups, bundle, stock, time };
}
