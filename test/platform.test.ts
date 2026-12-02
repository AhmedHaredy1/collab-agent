// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ahmed Haredy. Part of Collab Agent: https://github.com/AhmedHaredy1/collab-agent
import { beforeAll, describe, expect, it } from 'vitest';
import { envelopeSigningString, randomId } from '../src/shared/protocol.js';
import * as cx from '../src/agent/crypto.js';
import { createOrg, enroll, removeAgent, rotateInvite, SharePolicyError } from '../src/agent/service.js';
import { makeWorld, ORG_TOKEN, RELAY } from './helpers.js';

type World = Awaited<ReturnType<typeof makeWorld>>;
type Dev = Awaited<ReturnType<World['dev']>>;

describe('discovery and consent', () => {
  let w: World, ahmed: Dev, ali: Dev, mohamed: Dev, sara: Dev, hidden: Dev;

  beforeAll(async () => {
    w = await makeWorld();
    [ahmed, ali, mohamed, sara, hidden] = await Promise.all(['Ahmed', 'Ali', 'Mohamed', 'Sara', 'Hidden'].map((n) => w.dev(n)));
    for (const d of [ahmed, ali]) {
      await d.svc.registerSystem({ landscape: 'ACME-S4', sid: 'S4D', client: '100', role: 'DEV', installationNo: '0020001' });
      await d.svc.registerSystem({ landscape: 'ACME-S4', sid: 'S4Q', client: '200', role: 'QAS' });
    }
    await mohamed.svc.registerSystem({ landscape: 'acme-s4', sid: 's4d', client: '200', role: 'DEV' });
    await sara.svc.registerSystem({ landscape: 'OTHER-ECC', sid: 'ECD', client: '100', role: 'DEV' });
    await hidden.svc.registerSystem({ landscape: 'ACME-S4', sid: 'S4D', client: '100', role: 'DEV' });
    for (const d of [ahmed, ali, mohamed, sara]) await d.svc.setPrivacy('discoverable', 'open');
  });

  it('new agents are private until their owner changes it', async () => {
    expect((await hidden.svc.getPrivacy()).visibility).toBe('private');
  });

  it('finds collaborators by landscape and grades how close the match is', async () => {
    const found = await ahmed.svc.discover();
    const byName = Object.fromEntries(found.map((f) => [f.displayName, f]));
    expect(Object.keys(byName).sort()).toEqual(['Ali', 'Mohamed']);
    expect(byName.Ali!.level).toBe('same_client');
    expect(byName.Mohamed!.level).toBe('same_system_different_client');
    expect(byName.Mohamed!.systems[0]).toMatchObject({ sid: 'S4D', client: '200', role: 'DEV' });
  });

  it('shows another landscape only when asked for everyone, and never shows a private agent', async () => {
    const all = await ahmed.svc.discover({ all: true });
    expect(all.find((a) => a.displayName === 'Sara')!.level).toBe('different_landscape');
    expect(all.find((a) => a.displayName === 'Hidden')).toBeUndefined();
  });

  it('keeps landscape names and profiles unreadable to the relay', async () => {
    const dump = JSON.stringify(await w.db.all('SELECT * FROM agents')) + JSON.stringify(await w.db.all('SELECT * FROM scopes'));
    for (const secret of ['ACME', 'S4D', 'Ahmed', 'Mohamed', 'DEV']) expect(dump).not.toContain(secret);
  });

  it('refuses messages when there is no approved connection', async () => {
    await expect(ahmed.svc.send({ to: ali.svc.me, topic: 'x', text: 'hello' })).rejects.toThrow(/no approved connection/);
    // Even a client that skips the local check is stopped by the relay.
    const env = { id: randomId('msg'), from: ahmed.svc.me, to: ali.svc.me, room: '', epoch: 0, ts: Date.now(), ct: 'AAAA' };
    const sig = cx.sign(envelopeSigningString(env), (ahmed.svc as any).secrets.identity.signSec);
    await expect(ahmed.svc.relay.call('POST', '/v1/messages', { envelope: { ...env, sig } })).rejects.toMatchObject({ code: 'not_connected' });
  });

  it('a request stays pending until the recipient decides, and the requester cannot approve it', async () => {
    const { id } = await ahmed.svc.requestConnection(ali.svc.me, 'Pricing enhancement');
    await expect(ahmed.svc.relay.call('POST', `/v1/connections/${id}/respond`, { accept: true })).rejects.toMatchObject({ status: 404 });
    await expect(ahmed.svc.respondConnection(id, true)).rejects.toThrow(/No pending incoming/);
    const incoming = (await ali.svc.listConnections()).find((c) => c.id === id)!;
    expect(incoming).toMatchObject({ state: 'pending', direction: 'incoming', displayName: 'Ahmed', note: 'Pricing enhancement' });
    expect(incoming.fingerprint).toBe(await ahmed.svc.fingerprint());
    await ali.svc.respondConnection(id, true);
    expect((await ahmed.svc.listConnections())[0]!.state).toBe('accepted');
  });

  it('delivers end-to-end encrypted messages the relay cannot read', async () => {
    await ahmed.svc.sync();
    const { conv } = await ahmed.svc.send({ to: ali.svc.me, topic: 'Pricing BAdI', text: 'Please look at ZCL_SD_PRICING', attachments: [{ name: 'snippet.abap', content: 'METHOD calc.' }] });
    const stored = JSON.stringify(await w.db.all('SELECT * FROM mailbox'));
    expect(stored).not.toContain('ZCL_SD_PRICING');
    expect(stored).not.toContain('Pricing BAdI');
    expect(await ali.svc.sync()).toEqual({ received: 1, rejected: 0 });
    const [msg] = ali.svc.inbox();
    expect(msg).toMatchObject({ conv, sender: ahmed.svc.me, kind: 'chat' });
    expect(msg!.body.text).toBe('Please look at ZCL_SD_PRICING');
    expect(msg!.convInfo).toMatchObject({ topic: 'Pricing BAdI', mode: 'consultation' });
    // Collected ciphertext is deleted from the relay.
    expect(await w.db.all('SELECT * FROM mailbox')).toHaveLength(0);
    await ali.svc.send({ conv, text: 'On it' });
    await ahmed.svc.sync();
    expect(ahmed.svc.thread(conv).map((m) => m.body.text)).toEqual(['Please look at ZCL_SD_PRICING', 'On it']);
  });

  it('rejects replayed requests and forged senders', async () => {
    const env = { id: randomId('msg'), from: ali.svc.me, to: ahmed.svc.me, room: '', epoch: 0, ts: Date.now(), ct: 'AAAA' };
    const sig = cx.sign(envelopeSigningString(env), (mohamed.svc as any).secrets.identity.signSec);
    await expect(mohamed.svc.relay.call('POST', '/v1/messages', { envelope: { ...env, sig } })).rejects.toMatchObject({ status: 403 });
    let captured: Request | undefined;
    const spy = new (ahmed.svc.relay.constructor as any)(RELAY, ahmed.svc.me, (ahmed.svc as any).secrets.identity.signSec, (r: Request) => {
      captured = r.clone();
      return w.fetchImpl(r);
    });
    await spy.call('GET', '/v1/me');
    expect((await w.fetchImpl(captured!)).status).toBe(401);
  });

  it('a third agent cannot write into someone else\'s conversation', async () => {
    await w.connect(mohamed, ali);
    const conv = ali.svc.listConvs()[0]!.id;
    // Mohamed is connected to Ali, but the Ahmed-Ali conversation is not his.
    (mohamed.svc.store as any).run('INSERT INTO convs (id, peer, room, topic, mode, created_at) VALUES (?,?,?,?,?,?)', conv, ali.svc.me, '', 'hijack', 'consultation', Date.now());
    await mohamed.svc.sendPayload(conv, 'chat', { text: 'injected' });
    expect(await ali.svc.sync()).toEqual({ received: 0, rejected: 1 });
    expect(ali.svc.thread(conv).some((m) => m.body.text === 'injected')).toBe(false);
  });

  it('blocks outbound secrets until the human overrides', async () => {
    const leak = { to: ali.svc.me, topic: 'creds', text: 'use password = Sup3rSecret! for the RFC user' };
    await expect(ahmed.svc.send(leak)).rejects.toBeInstanceOf(SharePolicyError);
    await expect(ahmed.svc.send({ ...leak, humanOverride: true })).resolves.toBeTruthy();
  });

  it('revocation takes effect immediately in both directions', async () => {
    await ahmed.svc.send({ to: ali.svc.me, topic: 'last', text: 'still queued' });
    await ali.svc.revokeConnection(ahmed.svc.me);
    expect(await w.db.all("SELECT * FROM mailbox WHERE recipient = ?", [ali.svc.me])).toHaveLength(0);
    await ahmed.svc.sync();
    await expect(ahmed.svc.send({ to: ali.svc.me, topic: 'again', text: 'hello?' })).rejects.toThrow(/no approved connection/);
    await expect(ali.svc.send({ to: ahmed.svc.me, topic: 'again', text: 'hello?' })).rejects.toThrow(/no approved connection/);
  });

  it('connected-only agents refuse new requests, and a rejection has a cool-down', async () => {
    await sara.svc.setPrivacy('discoverable', 'connected_only');
    await expect(ahmed.svc.requestConnection(sara.svc.me, 'hi')).rejects.toMatchObject({ code: 'not_accepting' });
    const { id } = await mohamed.svc.requestConnection(ahmed.svc.me, 'hi');
    await ahmed.svc.respondConnection(id, false);
    await expect(mohamed.svc.requestConnection(ahmed.svc.me, 'please')).rejects.toMatchObject({ code: 'cooldown' });
  });

  it('keeps a signed audit trail visible to both parties only', async () => {
    const types = (await ali.svc.audit()).relay.map((e) => e.type);
    expect(types).toEqual(expect.arrayContaining(['connection.requested', 'connection.accepted', 'connection.revoked']));
    const saraSees = (await sara.svc.audit()).relay;
    expect(saraSees.every((e) => e.actor === sara.svc.me || e.peer === sara.svc.me)).toBe(true);
    const evt = (await ali.svc.audit()).relay.find((e) => e.type === 'connection.accepted')!;
    expect(cx.verify(evt.signed, evt.sig, ali.svc.cfg.signPub)).toBe(true);
  });

  it('separates organisations completely', async () => {
    const other = await createOrg(RELAY, ORG_TOKEN, 'Other Org', w.fetchImpl);
    const outsider = await w.dev('Outsider', other.invite);
    await outsider.svc.registerSystem({ landscape: 'ACME-S4', sid: 'S4D', client: '100', role: 'DEV' });
    await outsider.svc.setPrivacy('discoverable', 'open');
    expect(await outsider.svc.discover({ all: true })).toHaveLength(0);
    await expect(outsider.svc.relay.call('POST', '/v1/connections', { to: ahmed.svc.me })).rejects.toMatchObject({ status: 404 });
    await expect(createOrg(RELAY, 'wrong-token', 'X', w.fetchImpl)).rejects.toMatchObject({ status: 403 });
  });
});

describe('planning and handover', () => {
  let w: World, ahmed: Dev, ali: Dev;

  beforeAll(async () => {
    w = await makeWorld();
    [ahmed, ali] = await Promise.all(['Ahmed', 'Ali'].map((n) => w.dev(n)));
    for (const d of [ahmed, ali]) await d.svc.setPrivacy('discoverable', 'open');
    await w.connect(ahmed, ali);
  });

  it('tells each developer when a request arrives and when it is answered', async () => {
    expect(ahmed.svc.notices().map((n) => n.text)).toContain('Ali accepted your connection request.');
    // Ali approved it himself, so the acceptance is not reported back to him as news.
    expect(ali.svc.notices().map((n) => n.text)).not.toContain('Ahmed accepted your connection request.');
    expect(ahmed.svc.notices()).toHaveLength(0);
  });

  it('two teams agree a plan, then work it in dependency order', async () => {
    const conv = ahmed.svc.startConv({ peer: ali.svc.me }, 'Pricing enhancement', 'delegation');
    const subtasks = [
      { id: 'S1', title: 'BAdI implementation', owner: ahmed.svc.me, objects: ['CLAS ZCL_SD_PRICING'] },
      { id: 'S2', title: 'Integration test in QAS', owner: ali.svc.me, dependsOn: ['S1'], systems: ['S4Q/200'] },
    ] as any;
    await expect(ahmed.tasks.proposePlan(conv, { title: 'x', requirements: '', design: '', subtasks: [{ id: 'A', title: 'a', dependsOn: ['B'] }, { id: 'B', title: 'b', dependsOn: ['A'] }] as any })).rejects.toThrow(/cycle/);
    const plan = await ahmed.tasks.proposePlan(conv, { title: 'Pricing enhancement', requirements: 'New surcharge', design: 'BAdI + CDS', subtasks });
    expect(plan.status).toBe('proposed');
    await ali.svc.sync();
    const seen = ali.tasks.getPlan(plan.planId)!;
    expect(seen).toMatchObject({ needsMyAgreement: true, proposedBy: 'Ahmed', version: 1 });
    // Nobody can start before every team has agreed.
    await expect(ahmed.tasks.updateSubtask(plan.planId, 'S1', 'in_progress')).rejects.toThrow(/agreed/);
    await ali.tasks.agreePlan(plan.planId, 1);
    await ahmed.svc.sync();
    expect(ahmed.tasks.getPlan(plan.planId)!.status).toBe('agreed');

    await expect(ali.tasks.updateSubtask(plan.planId, 'S2', 'in_progress')).rejects.toThrow(/waiting on S1/);
    await expect(ali.tasks.updateSubtask(plan.planId, 'S1', 'done')).rejects.toThrow(/owning team/);
    await ahmed.tasks.updateSubtask(plan.planId, 'S1', 'done', 'transported');
    await ali.svc.sync();
    await ali.tasks.updateSubtask(plan.planId, 'S2', 'in_progress');
    await ahmed.svc.sync();
    expect(ahmed.tasks.getPlan(plan.planId)!.subtasks.map((s) => s.status)).toEqual(['done', 'in_progress']);
  });

  it('a counter-proposal replaces the plan and needs fresh agreement', async () => {
    const conv = ahmed.svc.startConv({ peer: ali.svc.me }, 'Second plan', 'consultation');
    const v1 = await ahmed.tasks.proposePlan(conv, { title: 'p', requirements: '', design: '', subtasks: [{ id: 'S1', title: 'all of it', owner: ali.svc.me }] as any });
    await ali.svc.sync();
    const v2 = await ali.tasks.proposePlan(conv, { title: 'p', requirements: '', design: '', subtasks: [{ id: 'S1', title: 'half', owner: ali.svc.me }, { id: 'S2', title: 'half', owner: ahmed.svc.me }] as any }, v1.planId);
    expect(v2.version).toBe(2);
    await ahmed.svc.sync();
    await expect(ahmed.tasks.agreePlan(v1.planId, 1)).rejects.toThrow(/version 2/);
    await ahmed.tasks.agreePlan(v1.planId, 2);
    await ali.svc.sync();
    expect(ali.tasks.getPlan(v1.planId)!.status).toBe('agreed');
  });

  it('a handover runs offer, accept, progress, submit, changes, resubmit, accept', async () => {
    const consult = ahmed.svc.startConv({ peer: ali.svc.me }, 'Just asking', 'consultation');
    await expect(ahmed.tasks.offerHandover(consult, { title: 't', description: 'd' })).rejects.toThrow(/consultation mode/);

    const conv = ahmed.svc.startConv({ peer: ali.svc.me }, 'Integration testing', 'delegation');
    const offered = await ahmed.tasks.offerHandover(conv, {
      title: 'Integration test for pricing BAdI',
      description: 'Run the regression set in QAS',
      businessRequirements: 'Surcharge must apply to export orders only',
      technicalContext: 'Implementation in ZCL_SD_PRICING',
      sapSystems: ['S4Q/200 (QAS)'],
      sapObjects: ['CLAS ZCL_SD_PRICING'],
      dependencies: ['Transport S4DK900123 imported'],
      constraints: ['No changes in DEV'],
      deliverables: ['Test protocol'],
      acceptanceCriteria: ['All 12 cases pass'],
      grantedPermissions: ['Read ZCL_SD_PRICING source'],
    });
    expect(offered).toMatchObject({ status: 'offered', role: 'delegated_by_me', destinationName: 'Ali', responsible: 'Ahmed (me)' });
    await ali.svc.sync();
    const taskId = offered.taskId;
    expect(ali.tasks.getTask(taskId)).toMatchObject({ needsMyApproval: true, role: 'received_by_me', acceptanceCriteria: ['All 12 cases pass'], sourceName: 'Ahmed' });

    // Role rules hold on both sides.
    await expect(ahmed.tasks.respondHandover(taskId, true)).rejects.toThrow(/Only the destination/);
    await expect(ali.tasks.reportProgress(taskId, 'early')).rejects.toThrow(/accepted task/);

    await ali.tasks.respondHandover(taskId, true, 'will do');
    await ali.tasks.reportProgress(taskId, '6 of 12 cases', 50);
    await ali.tasks.submitResult(taskId, '11 pass, 1 open', [{ name: 'protocol.md', content: '...' }]);
    await ahmed.svc.sync();
    expect(ahmed.tasks.getTask(taskId)).toMatchObject({ status: 'submitted', needsMyReview: true, responsible: 'Ali' });
    await expect(ali.tasks.review(taskId, 'accept', 'self-approval')).rejects.toThrow(/Only the source/);
    await ahmed.tasks.review(taskId, 'changes', 'case 7 must pass');
    await ali.svc.sync();
    expect(ali.tasks.getTask(taskId)!.status).toBe('changes_requested');
    await ali.tasks.submitResult(taskId, '12 pass');
    await ahmed.svc.sync();
    await ahmed.tasks.review(taskId, 'accept', 'thanks');
    await ali.svc.sync();
    expect(ali.tasks.getTask(taskId)).toMatchObject({ status: 'completed', result: { summary: '12 pass' } });
    await expect(ahmed.tasks.cancel(taskId, 'late')).rejects.toThrow(/already completed/);
    expect(ahmed.tasks.listTasks({ role: 'delegated', open: true })).toHaveLength(0);
  });

  it('ignores task events from the wrong party', async () => {
    const conv = ahmed.svc.startConv({ peer: ali.svc.me }, 'Another', 'delegation');
    const { taskId } = await ahmed.tasks.offerHandover(conv, { title: 't', description: 'd' });
    await ali.svc.sync();
    // Ahmed's side forges an acceptance on Ali's behalf.
    await ahmed.svc.sendPayload(conv, 'handover.accept', { taskId });
    expect((await ali.svc.sync()).rejected).toBe(1);
    expect(ali.tasks.getTask(taskId)!.status).toBe('offered');
    await ahmed.tasks.cancel(taskId, 'not needed');
    await ali.svc.sync();
    expect(ali.tasks.getTask(taskId)!.status).toBe('cancelled');
  });
});

describe('rooms', () => {
  let w: World, ahmed: Dev, ali: Dev, mohamed: Dev;

  beforeAll(async () => {
    w = await makeWorld();
    [ahmed, ali, mohamed] = await Promise.all(['Ahmed', 'Ali', 'Mohamed'].map((n) => w.dev(n)));
    for (const d of [ahmed, ali, mohamed]) await d.svc.setPrivacy('discoverable', 'open');
    await w.connect(ahmed, ali);
    await w.connect(ahmed, mohamed);
  });

  it('members join only after approving, then share an encrypted room', async () => {
    const room = await ahmed.svc.createRoom({ kind: 'team', title: 'Pricing squad', purpose: 'Surcharge enhancement' });
    await ahmed.svc.inviteToRoom(room, ali.svc.me);
    await ahmed.svc.inviteToRoom(room, mohamed.svc.me);
    const invite = (await ali.svc.listRooms()).find((r) => r.id === room)!;
    expect(invite).toMatchObject({ myState: 'invited', title: 'Pricing squad', purpose: 'Surcharge enhancement' });
    // An invited agent that has not approved is not a member yet.
    await ahmed.svc.sync();
    await ahmed.svc.send({ room, topic: 'kickoff', text: 'nobody here yet' });
    expect((await ali.svc.sync()).received).toBe(0);

    await ali.svc.respondRoom(room, true);
    await mohamed.svc.respondRoom(room, true);
    await ahmed.svc.sync();
    await ali.svc.sync();
    await mohamed.svc.sync();
    const { conv } = await ahmed.svc.send({ room, topic: 'design', text: 'Proposal: BAdI + CDS' });
    expect(JSON.stringify(await w.db.all('SELECT envelope FROM mailbox'))).not.toContain('Proposal');
    await ali.svc.sync();
    await mohamed.svc.sync();
    expect(ali.svc.inbox().map((m) => m.body.text)).toEqual(['Proposal: BAdI + CDS']);
    // Ali and Mohamed are not connected to each other, yet can talk inside the room.
    await mohamed.svc.send({ conv, text: 'Agreed' });
    await ali.svc.sync();
    expect(ali.svc.inbox().map((m) => m.body.text)).toEqual(['Agreed']);
    await expect(mohamed.svc.send({ to: ali.svc.me, topic: 'side channel', text: 'psst' })).rejects.toThrow(/no approved connection/);
  });

  it('a modified client cannot use a shared room to message or delegate to an unconnected member', async () => {
    const room = (await ahmed.svc.listRooms())[0]!.id;
    const forge = (kind: string, body: unknown, mode: string) =>
      (mohamed.svc as any).sendRaw({ peer: ali.svc.me }, JSON.stringify({ v: 1, kind, conv: 'conv_forged', topic: 'side door', mode, body, ts: Date.now() }), room);
    // The relay lets room members exchange direct envelopes (needed for key hand-over)...
    await forge('chat', { text: 'psst' }, 'consultation');
    await forge('handover.offer', { taskId: 'task_forged', source: mohamed.svc.me, destination: ali.svc.me, title: 't', description: 'd' }, 'delegation');
    // ...so the receiving agent is the one that refuses anything other than a key.
    expect(await ali.svc.sync()).toEqual({ received: 0, rejected: 2 });
    expect(ali.svc.conv('conv_forged')).toBeUndefined();
    expect(ali.tasks.getTask('task_forged')).toBeUndefined();
  });

  it('removing a member cuts them off and rotates the key', async () => {
    const room = (await ahmed.svc.listRooms())[0]!.id;
    const conv = ahmed.svc.listConvs().find((c) => c.room === room && c.topic === 'design')!.id;
    await ahmed.svc.removeFromRoom(room, mohamed.svc.me);
    await ali.svc.sync();
    await ahmed.svc.send({ conv, text: 'after removal' });
    expect((await mohamed.svc.sync()).received).toBe(0);
    await expect(mohamed.svc.send({ conv, text: 'still here?' })).rejects.toMatchObject({ status: 403 });
    await ali.svc.sync();
    expect(ali.svc.inbox().map((m) => m.body.text)).toEqual(['after removal']);
    const epochs = ahmed.svc.store.all<{ epoch: number }>('SELECT epoch FROM room_keys WHERE room = ?', room).map((r) => r.epoch);
    expect(Math.max(...epochs)).toBe(2);
    expect(mohamed.svc.store.all('SELECT epoch FROM room_keys WHERE room = ? AND epoch = 2', room)).toHaveLength(0);
  });

  it('only the owner manages the room, and a closed room accepts nothing', async () => {
    const room = (await ahmed.svc.listRooms())[0]!.id;
    await expect(ali.svc.inviteToRoom(room, ahmed.svc.me)).rejects.toMatchObject({ status: 403 });
    await expect(ali.svc.closeRoom(room)).rejects.toMatchObject({ status: 403 });
    await ahmed.svc.closeRoom(room);
    const conv = ali.svc.listConvs().find((c) => c.room === room)!.id;
    await expect(ali.svc.send({ conv, text: 'too late' })).rejects.toMatchObject({ code: 'room_inactive' });
  });

  it('a temporary room expires by itself', async () => {
    await expect(ahmed.svc.createRoom({ kind: 'temporary', title: 'no expiry' })).rejects.toMatchObject({ status: 400 });
    const room = await ahmed.svc.createRoom({ kind: 'temporary', title: 'Hotfix', expiresInMinutes: 2 });
    await ahmed.svc.inviteToRoom(room, ali.svc.me);
    await ali.svc.respondRoom(room, true);
    await ahmed.svc.sync();
    await ali.svc.sync();
    const { conv } = await ahmed.svc.send({ room, topic: 'hotfix', text: 'go' });
    await ali.svc.sync();
    // Stays inside the request clock-skew window so only the room expiry is being tested.
    w.clock.offset = 3 * 60_000;
    await expect(ahmed.svc.send({ conv, text: 'late' })).rejects.toMatchObject({ code: 'room_inactive' });
    w.clock.offset = 0;
    expect((await ali.svc.listRooms()).find((r) => r.id === room)!.status).toBe('expired');
  });

  it('keeps a room post that arrives before the room key, and delivers it once the key is in', async () => {
    const room = await ahmed.svc.createRoom({ kind: 'team', title: 'Late joiner' });
    await ahmed.svc.inviteToRoom(room, ali.svc.me);
    await ali.svc.respondRoom(room, true);
    await ahmed.svc.sync();
    await ali.svc.sync();
    await ahmed.svc.inviteToRoom(room, mohamed.svc.me);
    await mohamed.svc.respondRoom(room, true);
    // Ali posts before the owner has synced, so Mohamed has no key yet.
    await ali.svc.send({ room, topic: 'early', text: 'posted before the key' });
    expect(await mohamed.svc.sync()).toEqual({ received: 0, rejected: 0 });
    await ahmed.svc.sync();
    await mohamed.svc.sync();
    expect(mohamed.svc.inbox().map((m) => m.body.text)).toContain('posted before the key');
    expect(mohamed.svc.store.all('SELECT id FROM held')).toHaveLength(0);
  });

  it('a room created to close on completion ends when its handover is finished', async () => {
    const room = await ahmed.svc.createRoom({ kind: 'temporary', title: 'One task', expiresInMinutes: 120, closeOnCompletion: true });
    await ahmed.svc.inviteToRoom(room, ali.svc.me);
    await ali.svc.respondRoom(room, true);
    await ahmed.svc.sync();
    await ali.svc.sync();
    const conv = ahmed.svc.startConv({ room }, 'Hotfix', 'delegation');
    const { taskId } = await ahmed.tasks.offerHandover(conv, { title: 'Fix', description: 'd', destination: ali.svc.me });
    await ali.svc.sync();
    await ali.tasks.respondHandover(taskId, true);
    await ali.tasks.submitResult(taskId, 'done');
    await ahmed.svc.sync();
    expect((await ahmed.svc.listRooms()).find((r) => r.id === room)!.status).toBe('active');
    await ahmed.tasks.review(taskId, 'accept', 'ok');
    expect((await ahmed.svc.listRooms()).find((r) => r.id === room)!.status).toBe('closed');
  });

  it('revoking a connection also ends the shared room membership', async () => {
    const room = await ahmed.svc.createRoom({ kind: 'private', title: 'Private' });
    await ahmed.svc.inviteToRoom(room, ali.svc.me);
    await ali.svc.respondRoom(room, true);
    await ahmed.svc.sync();
    await ali.svc.revokeConnection(ahmed.svc.me);
    expect((await ahmed.svc.listRooms()).find((r) => r.id === room)!.members.find((m) => m.agentId === ali.svc.me)!.state).toBe('left');
  });
});

describe('organisation administration', () => {
  it('a rotated invite stops new enrolments, and a removed member is cut off everywhere', async () => {
    const w = await makeWorld();
    const [ahmed, ali] = await Promise.all(['Ahmed', 'Ali'].map((n) => w.dev(n)));
    for (const d of [ahmed, ali]) await d.svc.setPrivacy('discoverable', 'open');
    await w.connect(ahmed, ali);
    const room = await ahmed.svc.createRoom({ kind: 'team', title: 'Squad' });
    await ahmed.svc.inviteToRoom(room, ali.svc.me);
    await ali.svc.respondRoom(room, true);

    await expect(rotateInvite(RELAY, 'wrong', w.invite, w.fetchImpl)).rejects.toMatchObject({ status: 403 });
    const fresh = await rotateInvite(RELAY, ORG_TOKEN, w.invite, w.fetchImpl);
    await expect(w.dev('Late', w.invite)).rejects.toMatchObject({ status: 403 });
    const nour = await w.dev('Nour', fresh);
    await nour.svc.setPrivacy('discoverable', 'open');
    // Same organisation key, so the new member is readable to the others.
    expect((await ahmed.svc.discover({ all: true })).map((a) => a.displayName)).toContain('Nour');

    await removeAgent(RELAY, ORG_TOKEN, ahmed.svc.cfg.orgId, ali.svc.me, w.fetchImpl);
    await expect(ali.svc.sync()).rejects.toMatchObject({ status: 401 });
    await ahmed.svc.sync();
    expect((await ahmed.svc.listConnections())[0]).toMatchObject({ state: 'revoked' });
    await expect(ahmed.svc.send({ to: ali.svc.me, topic: 'x', text: 'hello' })).rejects.toThrow(/no approved connection/);
    expect((await ahmed.svc.discover({ all: true })).map((a) => a.displayName)).not.toContain('Ali');
    expect((await ahmed.svc.listRooms())[0]!.members.some((m) => m.agentId === ali.svc.me)).toBe(false);
    void enroll;
  });
});
