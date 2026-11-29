import { portfolioStateSaved } from './projection-events.js';
import { loadStateById, resolveUserIdByAlias, saveState } from 'utarus';
import type { InvestorState } from './portfolio-state.js';
import { isBooksEnabled, withHouseholdPostCommit } from '../books/db.js';
import { ensureBooksSeeded, householdContextFromState } from '../books/service.js';
import { reconcileInvestorBooks } from '../books/state-reconcile.js';
import { buildOptionIdentityIndex } from '../brokers/option-identities.js';
import { isDeepStrictEqual } from 'node:util';
import { getAccountAuthority } from '../../node_modules/utarus/dist/database/binding.js';
import { prepareBrokerConnectionMetadata } from '../brokers/connection-metadata.js';
import { portfolioRepository } from './projection-db.js';

/** A database read and its concurrency token travel together through mutations. */
export interface InvestorSnapshot {
  state: InvestorState;
  revision: number;
}

export async function loadInvestor(slug: string): Promise<InvestorSnapshot> {
  const userId = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(slug) ? slug : await resolveUserIdByAlias(slug);
  if (!userId) throw new Error('Investor account not found');
  const snapshot = await loadStateById(userId);
  return { state: snapshot.state as InvestorState, revision: snapshot.revision };
}

/** Identity/thesis writes never seed or reconcile financial books, even on an unseeded account. */
export async function saveOptionJournalMetadata(snapshot: InvestorSnapshot): Promise<void> {
  const persisted = await loadStateById(snapshot.state.user.id);
  if (persisted.revision !== snapshot.revision) throw new Error('Investor state changed during this update; reload before saving.');
  const evidence = (state: InvestorState) => {
    const { option_identities, option_journal, ...rest } = state;
    return rest;
  };
  if (!isDeepStrictEqual(evidence(persisted.state as InvestorState),evidence(snapshot.state))) {
    throw new Error('Option journal metadata save cannot change financial or source evidence.');
  }
  snapshot.state.option_identities = buildOptionIdentityIndex(snapshot.state);
  await saveState(snapshot.state,snapshot.revision);
  snapshot.revision += 1;
  portfolioStateSaved(snapshot);
}

export async function saveInvestor(snapshot: InvestorSnapshot): Promise<void> {
  const identities = buildOptionIdentityIndex(snapshot.state);
  if (snapshot.state.option_identities || Object.keys(identities.options).length) snapshot.state.option_identities = identities;
  const persist = () => {
    const repository = portfolioRepository();
    if (!repository) return saveState(snapshot.state, snapshot.revision);
    const metadata = prepareBrokerConnectionMetadata(snapshot.state);
    return repository.writeBrokerConnectionMetadata(snapshot.state.user.id, async client => {
      await getAccountAuthority().users.updateInTransaction(client, snapshot.state, snapshot.revision);
      return metadata;
    });
  };
  if (isBooksEnabled()) {
    // Seed from the persisted revision, then hold one household lock until
    // books have committed and the optimistic state update has completed.
    const persisted = await loadStateById(snapshot.state.user.id);
    if (persisted.revision !== snapshot.revision) {
      throw new Error('Investor state changed during this update; reload before saving.');
    }
    await ensureBooksSeeded(persisted.state as InvestorState);
    const ctx = householdContextFromState(snapshot.state);
    await withHouseholdPostCommit(ctx.householdId,
      async client => {
        const current = await loadStateById(snapshot.state.user.id);
        if (current.revision !== snapshot.revision) {
          throw new Error('Investor state changed during this update; reload before saving.');
        }
        return reconcileInvestorBooks(current.state as InvestorState, snapshot.state, snapshot.revision, client);
      },
      persist,
      async client => {
        const actual = await loadStateById(snapshot.state.user.id);
        await reconcileInvestorBooks(snapshot.state, actual.state as InvestorState, actual.revision, client);
      },
    );
  } else {
    if (process.env.INVAGE_REQUIRE_BOOKS_FOR_PORTFOLIO === 'true') {
      const persisted = await loadStateById(snapshot.state.user.id);
      if (persisted.revision !== snapshot.revision) {
        throw new Error('Investor state changed during this update; reload before saving.');
      }
      await reconcileInvestorBooks(persisted.state as InvestorState, snapshot.state, snapshot.revision);
    }
    await persist();
  }
  // The repository increments exactly once on successful optimistic update.
  snapshot.revision += 1;
  portfolioStateSaved(snapshot);
}
