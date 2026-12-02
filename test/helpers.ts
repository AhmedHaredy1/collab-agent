// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ahmed Haredy. Part of Collab Agent: https://github.com/AhmedHaredy1/collab-agent
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRelay } from '../src/relay/app.js';
import { migrate } from '../src/relay/db.js';
import { nodeSqliteDriver } from '../src/relay/node-sqlite.js';
import { CollabService, createOrg, enroll } from '../src/agent/service.js';
import { Tasks } from '../src/agent/tasks.js';

process.env.COLLAB_KEYSTORE = 'file';

export const RELAY = 'http://relay.test';
export const ORG_TOKEN = 'test-org-token';

export async function makeWorld() {
  const clock = { offset: 0 };
  const db = nodeSqliteDriver(':memory:');
  await migrate(db);
  const app = createRelay(db, { orgCreationToken: ORG_TOKEN, now: () => Date.now() + clock.offset });
  const fetchImpl = (req: Request) => app.fetch(req);
  const { invite } = await createOrg(RELAY, ORG_TOKEN, 'Test Org', fetchImpl);

  async function dev(name: string, useInvite = invite) {
    const home = mkdtempSync(join(tmpdir(), `collab-${name}-`));
    await enroll({ relayUrl: RELAY, invite: useInvite, displayName: name, home, fetchImpl });
    const svc = await CollabService.open(home, fetchImpl);
    return { svc, tasks: new Tasks(svc), name };
  }

  /** Request, approve and sync a connection between two developers. */
  async function connect(a: { svc: CollabService }, b: { svc: CollabService }) {
    const { id } = await a.svc.requestConnection(b.svc.me, 'hi');
    await b.svc.respondConnection(id, true);
    await a.svc.sync();
    await b.svc.sync();
  }

  return { db, app, fetchImpl, invite, clock, dev, connect };
}
