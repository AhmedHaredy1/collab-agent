// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ahmed Haredy. Part of Collab Agent: https://github.com/AhmedHaredy1/collab-agent
// Self-hosted / local entry point: the same relay on Node with a SQLite file.
//   RELAY_PORT=8787 RELAY_DB=./relay.db ORG_CREATION_TOKEN=... node dist/relay/node.js
import { serve } from '@hono/node-server';
import { createRelay } from './app.js';
import { migrate } from './db.js';
import { nodeSqliteDriver } from './node-sqlite.js';
const port = Number(process.env.RELAY_PORT ?? 8787);
const db = nodeSqliteDriver(process.env.RELAY_DB ?? './relay.db');
await migrate(db);
const token = process.env.ORG_CREATION_TOKEN ?? '';
if (!token)
    console.error('ORG_CREATION_TOKEN is not set: organisation creation is disabled.');
serve({ fetch: createRelay(db, { orgCreationToken: token }).fetch, port, hostname: process.env.RELAY_HOST ?? '127.0.0.1' });
console.error(`collab relay listening on http://127.0.0.1:${port}`);
//# sourceMappingURL=node.js.map