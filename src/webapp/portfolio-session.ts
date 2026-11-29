import type { Request } from 'express';
import { loadSessionState, requestPrincipal, webPrincipalAuthority, type AuthUser } from 'utarus';
import type { InvestorSnapshot } from '../state/investor-store.js';
import { portfolioRepository } from '../state/projection-db.js';

/** Same registered principal as loadSessionState, with only the page settings. */
export async function readPortfolioSession(req: Request, withCustodians = false): Promise<InvestorSnapshot> {
  if (!(req as Request & { user?: AuthUser }).user?.userId) {
    throw Object.assign(new Error('No session user.'), { httpStatus: 401 });
  }
  const repository = portfolioRepository();
  if (!repository) {
    const snapshot = await loadSessionState(req);
    return snapshot as InvestorSnapshot;
  }
  const principal = webPrincipalAuthority.verify(requestPrincipal(req));
  if (principal.origin !== 'registered-user') throw new Error('Registered user required');
  return repository.source(principal.userId, withCustodians);
}
