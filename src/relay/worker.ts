// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ahmed Haredy. Part of Collab Agent: https://github.com/AhmedHaredy1/collab-agent

// Cloudflare Workers entry point. Deploy with `npx wrangler deploy` (see wrangler.toml).
import type { D1Database } from '@cloudflare/workers-types';
import { createRelay } from './app.js';
import { d1Driver } from './d1.js';
import { migrate } from './db.js';

interface Bindings {
  DB: D1Database;
  ORG_CREATION_TOKEN?: string;
}

let migrated = false;

export default {
  async fetch(request: Request, env: Bindings): Promise<Response> {
    const db = d1Driver(env.DB);
    if (!migrated) {
      await migrate(db);
      migrated = true;
    }
    return createRelay(db, { orgCreationToken: env.ORG_CREATION_TOKEN ?? '' }).fetch(request);
  },
};
