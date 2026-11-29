import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RequestHandler } from 'express';
import { publicBrokerCatalog } from '../brokers/accounts.js';
import type { BrokerConnectionMetadata } from '../brokers/connection-metadata.js';
import { readFlexEgressIpv4 } from '../brokers/egress.js';
import type { PortfolioRepository } from '../state/projection-db.js';
import { readBrokerSyncConfig } from './dashboard-config.js';
import { portfolioSessionUserId } from './portfolio-session.js';

export function brokerSettingsPayload(metadata: BrokerConnectionMetadata) {
  return { ...metadata, catalog: publicBrokerCatalog(), automatic_sync: readBrokerSyncConfig(), egress_ipv4: readFlexEgressIpv4() };
}

export function brokerSettingsPage(staticDir: string, repository: PortfolioRepository): RequestHandler {
  const template = readFileSync(join(staticDir, 'settings/brokers/index.html'), 'utf8');
  return async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    try {
      const metadata = await repository.brokerConnectionMetadata(portfolioSessionUserId(req));
      const initial = JSON.stringify(brokerSettingsPayload(metadata)).replaceAll('<', '\\u003c');
      res.type('html').send(template.replace('<!-- broker-settings-metadata -->',
        () => `<script type="application/json" id="broker-settings-metadata">${initial}</script>`));
    } catch {
      // The page's existing load/retry path reports metadata errors.
      res.type('html').send(template);
    }
  };
}
