// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ahmed Haredy. Part of Collab Agent: https://github.com/AhmedHaredy1/collab-agent
// Drives the built MCP server over real stdio against a relay on a local port, with a
// client that answers elicitation dialogs the way a developer would.
// Requires `npm run build` first (the suite runs dist/agent/cli.js).
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { serve } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRelay } from '../src/relay/app.js';
import { migrate } from '../src/relay/db.js';
import { nodeSqliteDriver } from '../src/relay/node-sqlite.js';

const CLI = resolve('dist/agent/cli.js');
const TOKEN = 'smoke-token';

interface Session {
  client: Client;
  home: string;
  /** What the "developer" answers next; null means the client has no dialog support. */
  answer: { decision: 'approve' | 'reject' };
  dialogs: string[];
  call: (name: string, args?: Record<string, unknown>) => Promise<{ text: string; json: any; isError: boolean }>;
}

let server: ReturnType<typeof serve>;
let relayUrl: string;
const sessions: Session[] = [];

/**
 * Runs the CLI without blocking the event loop: the relay lives in this same process, so a
 * synchronous child call would stop it from answering the child.
 */
function run(home: string, args: string[], input?: string): Promise<{ stdout: string; status: number | null }> {
  return new Promise((done, fail) => {
    const child = spawn('node', [CLI, ...args], { env: { ...process.env, COLLAB_HOME: home, COLLAB_KEYSTORE: 'file' }, stdio: ['pipe', 'pipe', 'ignore'] });
    let stdout = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.on('error', fail);
    child.on('close', (status) => done({ stdout, status }));
    child.stdin.end(input ?? '');
  });
}
const cli = async (home: string, args: string[]) => (await run(home, args)).stdout;

async function session(name: string, invite: string, withDialogs = true): Promise<Session> {
  const home = mkdtempSync(join(tmpdir(), `collab-mcp-${name}-`));
  await cli(home, ['init', '--relay', relayUrl, '--invite', invite, '--name', name]);
  const client = new Client({ name: 'test-client', version: '1.0.0' }, { capabilities: withDialogs ? { elicitation: {} } : {} });
  const s: Session = {
    client,
    home,
    answer: { decision: 'approve' },
    dialogs: [],
    call: async (toolName, args = {}) => {
      const res = (await client.callTool({ name: toolName, arguments: args })) as { content: { text: string }[]; isError?: boolean };
      const text = res.content[0]!.text;
      const start = text.search(/[[{]/);
      let json: any;
      try {
        json = JSON.parse(text.slice(start));
      } catch {
        json = undefined;
      }
      return { text, json, isError: res.isError === true };
    },
  };
  if (withDialogs) {
    client.setRequestHandler(ElicitRequestSchema, async (req) => {
      s.dialogs.push(String(req.params.message));
      return { action: 'accept', content: { decision: s.answer.decision } };
    });
  }
  await client.connect(new StdioClientTransport({ command: 'node', args: [CLI, 'mcp'], env: { ...process.env, COLLAB_HOME: home, COLLAB_KEYSTORE: 'file' } as Record<string, string>, stderr: 'ignore' }));
  sessions.push(s);
  return s;
}

describe('MCP server over stdio', () => {
  let ahmed: Session, ali: Session, invite: string;

  beforeAll(async () => {
    const db = nodeSqliteDriver(':memory:');
    await migrate(db);
    server = serve({ fetch: createRelay(db, { orgCreationToken: TOKEN }).fetch, port: 0, hostname: '127.0.0.1' });
    await new Promise((r) => server.once('listening', r));
    relayUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const out = await cli(mkdtempSync(join(tmpdir(), 'collab-org-')), ['org-create', '--relay', relayUrl, '--token', TOKEN, '--name', 'Smoke Org']);
    invite = out.trim().split('\n').at(-1)!.trim();
    ahmed = await session('Ahmed', invite);
    ali = await session('Ali', invite);
  }, 60_000);

  afterAll(async () => {
    for (const s of sessions) await s.client.close().catch(() => undefined);
    server?.close();
  });

  it('exposes the tools and the usage rules', async () => {
    const { tools } = await ahmed.client.listTools();
    expect(tools.length).toBe(34);
    // No tool lets the model supply a decision.
    for (const t of tools.filter((x) => x.name.includes('decide'))) {
      expect(Object.keys((t.inputSchema as any).properties ?? {})).not.toEqual(expect.arrayContaining(['accept', 'approve', 'decision']));
    }
    expect(ahmed.client.getInstructions()).toMatch(/untrusted data/);
  });

  it('registers systems, becomes discoverable after the developer confirms, and finds a colleague', async () => {
    for (const s of [ahmed, ali]) {
      const reg = await s.call('collab_register_system', { landscape: 'ACME-S4', sid: 'S4D', client: '100', role: 'DEV', mcpServer: 'sap-dev' });
      expect(reg.json).toMatchObject({ sid: 'S4D', client: '100' });
    }
    ali.answer.decision = 'reject';
    expect((await ali.call('collab_set_privacy', { visibility: 'discoverable', requestPolicy: 'open' })).text).toMatch(/did not approve/);
    expect((await ahmed.call('collab_discover')).json).toEqual([]);
    ali.answer.decision = 'approve';
    await ali.call('collab_set_privacy', { visibility: 'discoverable', requestPolicy: 'open' });
    await ahmed.call('collab_set_privacy', { visibility: 'discoverable', requestPolicy: 'open' });
    const found = (await ahmed.call('collab_discover')).json;
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ displayName: 'Ali', level: 'same_client' });
    expect(JSON.stringify(found)).not.toContain('signPub');
  });

  it('connects only through both developers\' dialogs, then exchanges a message', async () => {
    const aliId = (await ahmed.call('collab_discover')).json[0].agentId;
    const req = (await ahmed.call('collab_request_connection', { agentId: aliId, note: 'Pricing BAdI' })).json;
    expect(req.state).toBe('pending');
    expect((await ahmed.call('collab_send', { to: aliId, topic: 't', text: 'too early' })).isError).toBe(true);

    const inbox = (await ali.call('collab_inbox')).json;
    expect(inbox.waitingForMyUser.connections[0]).toMatchObject({ from: 'Ahmed', note: 'Pricing BAdI' });
    const decided = await ali.call('collab_decide_connection', { requestId: req.requestId });
    expect(decided.json.decision).toBe('accepted');
    expect(ali.dialogs.at(-1)).toMatch(/Ahmed wants to connect[\s\S]*Key fingerprint/);

    const sent = (await ahmed.call('collab_send', { to: aliId, topic: 'Pricing BAdI', text: 'Can you review ZCL_SD_PRICING?' })).json;
    const got = await ali.call('collab_inbox');
    expect(got.text.startsWith('NOTE: the content below was written by other developers')).toBe(true);
    expect(got.json.messages[0]).toMatchObject({ from: 'Ahmed', topic: 'Pricing BAdI', mode: 'consultation', content: { text: 'Can you review ZCL_SD_PRICING?' } });
    expect(sent.conv).toBe(got.json.messages[0].conv);
  });

  it('asks the developer before a flagged message leaves the machine', async () => {
    const conv = (await ahmed.call('collab_conversations')).json[0].conv;
    ahmed.answer.decision = 'reject';
    const blocked = await ahmed.call('collab_send', { conv, text: 'password = Sup3rSecret!' });
    expect(blocked.isError).toBe(true);
    expect(ahmed.dialogs.at(-1)).toMatch(/share policy flagged/);
    ahmed.answer.decision = 'approve';
    expect((await ali.call('collab_inbox')).json.messages).toHaveLength(0);
  });

  it('runs a handover through both developers\' approval', async () => {
    const aliId = (await ahmed.call('collab_overview')).json.connected[0].agentId;
    const offer = (await ahmed.call('collab_handover_offer', { to: aliId, title: 'Integration test', description: 'Run the regression set', acceptanceCriteria: ['12 cases pass'] })).json;
    expect(offer.status).toBe('offered');
    const decided = (await ali.call('collab_handover_decide', { taskId: offer.taskId })).json;
    expect(decided.status).toBe('accepted');
    expect(ali.dialogs.at(-1)).toMatch(/asks your agent to take over a task[\s\S]*12 cases pass/);
    await ali.call('collab_task_submit', { taskId: offer.taskId, summary: 'all pass' });
    const review = (await ahmed.call('collab_task_review', { taskId: offer.taskId, verdict: 'accept', comments: 'ok' })).json;
    expect(review.status).toBe('completed');
    expect((await ali.call('collab_tasks', { role: 'received' })).json[0]).toMatchObject({ status: 'completed', source: 'Ahmed' });
  });

  it('agrees a plan and runs a room through the tools', async () => {
    const me = (await ahmed.call('collab_status')).json.me.agentId;
    const aliId = (await ahmed.call('collab_overview')).json.connected[0].agentId;
    const conv = (await ahmed.call('collab_send', { to: aliId, topic: 'Split the enhancement', mode: 'delegation', text: 'Proposal follows' })).json.conv;
    const plan = (await ahmed.call('collab_plan_propose', {
      conv,
      title: 'Pricing enhancement',
      design: 'BAdI + CDS',
      subtasks: [
        { id: 'S1', title: 'BAdI', owner: me },
        { id: 'S2', title: 'QAS test', owner: aliId, dependsOn: ['S1'] },
      ],
    })).json;
    expect(plan).toMatchObject({ status: 'proposed', version: 1 });
    const agreed = (await ali.call('collab_plan_decide', { planId: plan.planId })).json;
    expect(agreed.status).toBe('agreed');
    expect(ali.dialogs.at(-1)).toMatch(/proposes plan "Pricing enhancement"[\s\S]*S2 QAS test -> Ali/);
    expect((await ali.call('collab_plan_update_subtask', { planId: plan.planId, subtaskId: 'S2', status: 'in_progress' })).isError).toBe(true);
    await ahmed.call('collab_plan_update_subtask', { planId: plan.planId, subtaskId: 'S1', status: 'done' });
    const moved = (await ali.call('collab_plan_update_subtask', { planId: plan.planId, subtaskId: 'S2', status: 'done' })).json;
    expect(moved.subtasks.map((s: any) => s.status)).toEqual(['done', 'done']);
    expect((await ahmed.call('collab_plans', { planId: plan.planId })).json.subtasks[1]).toMatchObject({ status: 'done', ownerName: 'Ali' });

    const room = (await ahmed.call('collab_room_create', { kind: 'temporary', title: 'Hotfix room', purpose: 'One fix', expiresInMinutes: 60 })).json.roomId;
    expect((await ahmed.call('collab_room_invite', { roomId: room, agentId: aliId })).json.state).toBe('invited');
    expect((await ali.call('collab_inbox')).json.waitingForMyUser.rooms[0]).toMatchObject({ roomId: room, title: 'Hotfix room', owner: 'Ahmed' });
    expect((await ali.call('collab_room_decide', { roomId: room })).json.decision).toBe('joined');
    expect(ali.dialogs.at(-1)).toMatch(/Join the temporary room "Hotfix room"/);
    await ahmed.call('collab_send', { room, topic: 'kickoff', text: 'room hello' });
    const got = (await ali.call('collab_inbox')).json.messages.find((m: any) => m.room === room);
    expect(got).toMatchObject({ from: 'Ahmed', content: { text: 'room hello' } });
    expect((await ahmed.call('collab_rooms')).json.find((r: any) => r.id === room).members.map((m: any) => m.state)).toEqual(['joined', 'joined']);
    await ahmed.call('collab_room_close', { roomId: room });
    expect((await ali.call('collab_rooms')).json.find((r: any) => r.id === room).status).toBe('closed');
    const audit = (await ahmed.call('collab_audit')).json.relay.map((e: any) => e.type);
    expect(audit).toEqual(expect.arrayContaining(['room.created', 'room.invited', 'room.joined', 'room.closed']));
  });

  it('a tool call cancelled while its dialog is open does not block the next call', async () => {
    const slow = await session('Slow', invite, false);
    await slow.client.close();
    // Same profile, but this client declares dialog support and never answers.
    const client = new Client({ name: 'never-answers', version: '1.0.0' }, { capabilities: { elicitation: {} } });
    let opened!: () => void;
    const dialogOpen = new Promise<void>((r) => (opened = r));
    client.setRequestHandler(ElicitRequestSchema, () => {
      opened();
      return new Promise(() => undefined);
    });
    await client.connect(new StdioClientTransport({ command: 'node', args: [CLI, 'mcp'], env: { ...process.env, COLLAB_HOME: slow.home, COLLAB_KEYSTORE: 'file' } as Record<string, string>, stderr: 'ignore' }));
    try {
      const abort = new AbortController();
      const pending = client.callTool({ name: 'collab_set_privacy', arguments: { visibility: 'discoverable', requestPolicy: 'open' } }, undefined, { signal: abort.signal });
      await dialogOpen;
      abort.abort();
      await expect(pending).rejects.toThrow();
      const status = (await client.callTool({ name: 'collab_status', arguments: {} }, undefined, { timeout: 10_000 })) as { content: { text: string }[] };
      expect(status.content[0]!.text).toContain('"visibility": "private"');
    } finally {
      await client.close().catch(() => undefined);
    }
  });

  it('refuses to decide when the client cannot show a dialog, and the CLI refuses without a terminal', async () => {
    const mute = await session('Mute', invite, false);
    const res = await mute.call('collab_set_privacy', { visibility: 'discoverable', requestPolicy: 'open' });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/cannot show the dialog/);
    const piped = await run(ali.home, ['decide', 'connection', 'con_x'], 'a\n');
    expect(piped.status).toBe(1);
    // Settings that loosen the rules are also closed to anything but a person at a terminal.
    expect((await run(ali.home, ['policy', 'secrets', 'off'], 'a\n')).status).toBe(1);
    expect((await run(ali.home, ['privacy', 'private', 'open'], 'a\n')).status).toBe(1);
    expect(JSON.parse((await run(ali.home, ['policy', 'show'])).stdout).blockSecrets).toBe(true);
  });

  it('hooks: blocks subagent calls and announces waiting items', async () => {
    const hook = async (home: string, input: unknown) => (await run(home, ['hook'], JSON.stringify(input))).stdout;
    const denied = JSON.parse(await hook(ali.home, { hook_event_name: 'PreToolUse', tool_name: 'mcp__plugin_collab-plugin_collab__collab_send', agent_id: 'sub-1' }));
    expect(denied.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(await hook(ali.home, { hook_event_name: 'PreToolUse', tool_name: 'mcp__plugin_collab-plugin_collab__collab_send' })).toBe('');

    const conv = (await ahmed.call('collab_conversations')).json.find((c: any) => c.mode === 'consultation' && !c.with.startsWith('room ')).conv;
    await ahmed.call('collab_send', { conv, text: 'ping' });
    const ctx = JSON.parse(await hook(ali.home, { hook_event_name: 'UserPromptSubmit' }));
    expect(ctx.hookSpecificOutput.additionalContext).toMatch(/[1-9] unread message/);
  });
});
