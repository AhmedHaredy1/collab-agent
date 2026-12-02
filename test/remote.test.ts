// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ahmed Haredy. Part of Collab Agent: https://github.com/AhmedHaredy1/collab-agent
// End-to-end check against a relay that is already running somewhere (local Node relay,
// `wrangler dev`, or the deployed Cloudflare Worker). Skipped unless both variables are set:
//   COLLAB_REMOTE_RELAY=https://...  COLLAB_REMOTE_TOKEN=<operator token>  npm test
// It creates its own throw-away organisation and removes its two test members afterwards.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CollabService, createOrg, enroll, removeAgent } from '../src/agent/service.js';
import { Tasks } from '../src/agent/tasks.js';

const relayUrl = process.env.COLLAB_REMOTE_RELAY ?? '';
const token = process.env.COLLAB_REMOTE_TOKEN ?? '';

describe.skipIf(!relayUrl || !token)('against a running relay', () => {
  it('enrols, connects, messages, hands over and runs a room', async () => {
    process.env.COLLAB_KEYSTORE = 'file';
    const { orgId, invite } = await createOrg(relayUrl, token, `remote-check-${Date.now()}`);
    const dev = async (name: string) => {
      const home = mkdtempSync(join(tmpdir(), `collab-remote-${name}-`));
      await enroll({ relayUrl, invite, displayName: name, home });
      const svc = await CollabService.open(home);
      return { svc, tasks: new Tasks(svc) };
    };
    const a = await dev('Remote A');
    const b = await dev('Remote B');
    try {
      for (const d of [a, b]) {
        await d.svc.registerSystem({ landscape: 'CHECK', sid: 'S4D', client: '100', role: 'DEV' });
        await d.svc.setPrivacy('discoverable', 'open');
      }
      const found = await a.svc.discover();
      expect(found).toHaveLength(1);
      expect(found[0]).toMatchObject({ displayName: 'Remote B', level: 'same_client' });

      await expect(a.svc.send({ to: b.svc.me, topic: 't', text: 'too early' })).rejects.toThrow(/no approved connection/);
      const { id } = await a.svc.requestConnection(b.svc.me, 'check');
      await expect(a.svc.relay.call('POST', `/v1/connections/${id}/respond`, { accept: true })).rejects.toMatchObject({ status: 404 });
      await b.svc.respondConnection(id, true);

      const { conv } = await a.svc.send({ to: b.svc.me, topic: 'Remote check', mode: 'delegation', text: 'hello over the wire' });
      expect(await b.svc.sync()).toEqual({ received: 1, rejected: 0 });
      expect(b.svc.inbox()[0]!.body.text).toBe('hello over the wire');

      const { taskId } = await a.tasks.offerHandover(conv, { title: 'Task', description: 'd' });
      await b.svc.sync();
      await b.tasks.respondHandover(taskId, true);
      await b.tasks.submitResult(taskId, 'done');
      await a.svc.sync();
      await a.tasks.review(taskId, 'accept', 'ok');
      await b.svc.sync();
      expect(b.tasks.getTask(taskId)!.status).toBe('completed');

      const room = await a.svc.createRoom({ kind: 'temporary', title: 'Check room', expiresInMinutes: 10 });
      await a.svc.inviteToRoom(room, b.svc.me);
      await b.svc.respondRoom(room, true);
      await a.svc.sync();
      await b.svc.sync();
      await a.svc.send({ room, topic: 'room', text: 'room hello' });
      await b.svc.sync();
      expect(b.svc.inbox().map((m) => m.body.text)).toContain('room hello');
      await a.svc.closeRoom(room);

      await b.svc.revokeConnection(a.svc.me);
      await a.svc.sync();
      await expect(a.svc.send({ to: b.svc.me, topic: 'after', text: 'x' })).rejects.toThrow(/no approved connection/);
      expect((await a.svc.audit()).relay.map((e) => e.type)).toEqual(expect.arrayContaining(['connection.accepted', 'connection.revoked', 'room.closed']));
    } finally {
      for (const d of [a, b]) await removeAgent(relayUrl, token, orgId, d.svc.me);
    }
  }, 120_000);
});
