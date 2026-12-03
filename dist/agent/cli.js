#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ahmed Haredy. Part of Collab Agent: https://github.com/AhmedHaredy1/collab-agent
// Command line for the developer (not for the agent): setup, and decisions that must be
// taken by a person. `decide` refuses to run without a real terminal, so an agent that
// shells out to this command cannot answer on its user's behalf.
import { createInterface } from 'node:readline/promises';
import { describeConnection, describeHandover, describePlan, pendingDecisions } from './pending.js';
import { homeDir, isInitialised, loadConfig, saveConfig } from './profile.js';
import { CollabService, createOrg, enroll, removeAgent, rotateInvite } from './service.js';
import { Tasks } from './tasks.js';
import { CREDIT } from '../shared/about.js';
const [cmd, ...rest] = process.argv.slice(2);
function flags(args) {
    const opts = {};
    const pos = [];
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a.startsWith('--'))
            opts[a.slice(2)] = args[++i] ?? '';
        else
            pos.push(a);
    }
    return { opts, pos };
}
const need = (v, name) => {
    if (!v)
        throw new Error(`Missing ${name}. Run: collab-agent help`);
    return v;
};
async function open() {
    if (!isInitialised())
        throw new Error('Not enrolled on this machine yet. Run: collab-agent init --relay <url> --invite <code> --name "<your name>"');
    const svc = await CollabService.open();
    return { svc, tasks: new Tasks(svc) };
}
/** A yes/no that only a person at a terminal can give. */
/** For settings that widen what the agent may do or disclose: the developer confirms at the terminal. */
async function confirmed(question) {
    if ((await confirm(question)) !== true)
        throw new Error('Not confirmed. Nothing was changed.');
}
async function confirm(question) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
        throw new Error('This decision must be taken by you in an interactive terminal. It cannot be piped or scripted.');
    }
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = (await rl.question(`${question}\n[a]pprove / [r]eject / [s]kip: `)).trim().toLowerCase();
    rl.close();
    return answer.startsWith('a') ? true : answer.startsWith('r') ? false : null;
}
const HELP = `collab-agent — Multi-Agent Collaboration Platform (developer commands)

Setup
  org-create --relay <url> --token <org-creation-token> --name <organisation>
        Create an organisation and print its invite code. Share the code with your team
        over a private channel: it contains the organisation key.
  init --relay <url> --invite <code> --name "<your name>" [--email <address>]
        Create this machine's keys and enrol.

Organisation administration (needs the relay's operator token)
  org-rotate-invite --relay <url> --token <token> --invite <current code>
        Print a new invite code; the current one can no longer enrol anyone.
  org-remove-member --relay <url> --token <token> --org <orgId> --agent <agentId>
        Remove a developer: their connections, rooms and relay identity end at once.
        Rotate the invite afterwards, or they could enrol again with the old code.

Daily use
  status                       Identity, fingerprint, privacy, systems
  pending                      Everything waiting for your decision
  decide connection <id>       Approve or reject a connection request
  decide room <roomId>         Join or decline a room invitation
  decide handover <taskId>     Accept or reject a delegated task
  decide plan <planId>         Agree or reject a proposed plan
  request <agentId> [note]     Send a connection request
  privacy <private|discoverable> <open|connected_only>
  revoke <agentId>             Disconnect from an agent now

Share policy (what your agent may send)
  policy show
  policy secrets <on|off>      Block content that looks like a credential
  policy max-bytes <n>         Largest outbound message
  policy deny-add <regex>      Never send content matching this expression
  policy deny-clear

Internal
  mcp                          Run the MCP server (used by Claude Code)
  hook                         Hook handler (used by the plugin)

Profile directory: ${homeDir()}  (override with COLLAB_HOME)

${CREDIT}`;
async function main() {
    const { opts, pos } = flags(rest);
    switch (cmd) {
        case 'mcp': {
            const { runMcp } = await import('./mcp.js');
            return runMcp();
        }
        case 'hook':
            await hook();
            // Exit now: a relay request still in flight must not keep the user's prompt waiting.
            return new Promise(() => process.stdout.write('', () => process.exit(0)));
        case 'org-create': {
            const { orgId, invite } = await createOrg(need(opts.relay, '--relay'), need(opts.token, '--token'), need(opts.name, '--name'));
            console.log(`Organisation ${orgId} created.\n\nInvite code (keep it private, it contains the organisation key):\n${invite}`);
            return;
        }
        case 'org-rotate-invite': {
            console.log(`New invite code (the previous one no longer enrols anyone):\n${await rotateInvite(need(opts.relay, '--relay'), need(opts.token, '--token'), need(opts.invite, '--invite'))}`);
            return;
        }
        case 'org-remove-member': {
            await removeAgent(need(opts.relay, '--relay'), need(opts.token, '--token'), need(opts.org, '--org'), need(opts.agent, '--agent'));
            console.log('Member removed. They still hold the invite code: run org-rotate-invite now so it cannot be used to enrol again.');
            return;
        }
        case 'init': {
            if (isInitialised())
                throw new Error(`This profile is already enrolled (${homeDir()}). Use another COLLAB_HOME for a second profile.`);
            const cfg = await enroll({ relayUrl: need(opts.relay, '--relay'), invite: need(opts.invite, '--invite'), displayName: need(opts.name, '--name'), email: opts.email });
            const { svc } = await open();
            console.log(`Enrolled as ${cfg.displayName} (${cfg.agentId}).\nKey fingerprint: ${await svc.fingerprint()}\nYour agent is private until you change it: collab-agent privacy discoverable open`);
            return;
        }
        case 'status': {
            const { svc } = await open();
            console.log(JSON.stringify({ agentId: svc.me, name: svc.cfg.displayName, relay: svc.cfg.relayUrl, fingerprint: await svc.fingerprint(), privacy: await svc.getPrivacy(), systems: svc.listSystems(), capabilities: svc.listCapabilities(), about: CREDIT }, null, 2));
            return;
        }
        case 'pending': {
            const { svc, tasks } = await open();
            await svc.sync();
            console.log(JSON.stringify(await pendingDecisions(svc, tasks), null, 2));
            return;
        }
        case 'decide': {
            const { svc, tasks } = await open();
            await svc.sync();
            const [kind, id] = [need(pos[0], 'what to decide'), need(pos[1], 'id')];
            if (kind === 'connection') {
                const req = (await svc.listConnections()).find((c) => c.id === id && c.direction === 'incoming' && c.state === 'pending');
                if (!req)
                    throw new Error('No pending incoming request with that id.');
                const d = await confirm(describeConnection(req));
                if (d !== null)
                    await svc.respondConnection(id, d);
                console.log(d === null ? 'Left pending.' : d ? 'Connection approved.' : 'Request rejected.');
            }
            else if (kind === 'room') {
                const room = (await svc.listRooms()).find((r) => r.id === id && r.myState === 'invited');
                if (!room)
                    throw new Error('No pending invitation for that room.');
                const d = await confirm(`Join the ${room.kind} room "${room.title}"?\nPurpose: ${room.purpose || '(none given)'}\nMembers: ${room.members.filter((m) => m.state === 'joined').map((m) => m.displayName).join(', ')}`);
                if (d !== null)
                    await svc.respondRoom(id, d);
                console.log(d === null ? 'Left pending.' : d ? 'Joined.' : 'Declined.');
            }
            else if (kind === 'handover') {
                const t = tasks.getTask(id);
                if (!t || !t.needsMyApproval)
                    throw new Error('That task is not waiting for your approval.');
                const d = await confirm(describeHandover(t));
                if (d !== null)
                    await tasks.respondHandover(id, d);
                console.log(d === null ? 'Left pending.' : d ? 'Handover accepted.' : 'Handover rejected.');
            }
            else if (kind === 'plan') {
                const p = tasks.getPlan(id);
                if (!p || !p.needsMyAgreement)
                    throw new Error('That plan is not waiting for your agreement.');
                const d = await confirm(describePlan(p));
                if (d === true)
                    await tasks.agreePlan(id, p.version);
                if (d === false)
                    await tasks.rejectPlan(id, 'Rejected by the developer');
                console.log(d === null ? 'Left pending.' : d ? 'Plan agreed.' : 'Plan rejected.');
            }
            else
                throw new Error('Decide what? connection, room, handover or plan.');
            return;
        }
        case 'request': {
            const { svc } = await open();
            await confirmed(`Send a connection request to ${need(pos[0], 'agent id')}?`);
            const r = await svc.requestConnection(pos[0], pos.slice(1).join(' '));
            console.log(`Request sent to ${r.displayName}. Their key fingerprint: ${r.fingerprint}`);
            return;
        }
        case 'privacy': {
            const { svc } = await open();
            await confirmed(`Set privacy to ${need(pos[0], 'visibility')} / ${need(pos[1], 'request policy')}?`);
            await svc.setPrivacy(pos[0], pos[1]);
            console.log(JSON.stringify(await svc.getPrivacy()));
            return;
        }
        case 'revoke': {
            const { svc } = await open();
            await svc.revokeConnection(need(pos[0], 'agent id'));
            console.log('Disconnected.');
            return;
        }
        case 'policy': {
            const cfg = loadConfig();
            const p = cfg.sharePolicy;
            if (pos[0] !== 'show')
                await confirmed(`Change the share policy (${pos.join(' ')})?`);
            if (pos[0] === 'secrets')
                p.blockSecrets = need(pos[1], 'on|off') === 'on';
            else if (pos[0] === 'max-bytes')
                p.maxBytes = Number(need(pos[1], 'number')) || p.maxBytes;
            else if (pos[0] === 'deny-add') {
                new RegExp(need(pos[1], 'expression'));
                p.denyPatterns.push(pos[1]);
            }
            else if (pos[0] === 'deny-clear')
                p.denyPatterns = [];
            else if (pos[0] !== 'show')
                throw new Error('Unknown policy command. Run: collab-agent help');
            saveConfig(cfg);
            console.log(JSON.stringify(p, null, 2));
            return;
        }
        default:
            console.log(HELP);
    }
}
/**
 * Claude Code hook handler.
 *  - PreToolUse on the collab tools: deny when the call comes from a subagent, so only the
 *    Main Agent ever talks to other developers' agents.
 *  - UserPromptSubmit / SessionStart: tell the Main Agent that something is waiting. Only
 *    counts are injected here; content is fetched through collab_inbox.
 * A hook must never break the session, so every failure exits quietly.
 */
async function hook() {
    let input = {};
    try {
        const chunks = [];
        for await (const c of process.stdin)
            chunks.push(c);
        input = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    }
    catch {
        return;
    }
    const event = String(input.hook_event_name ?? '');
    if (event === 'PreToolUse') {
        if (input.agent_id) {
            console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Collaboration tools are for the Main Agent only. Return what you need to the Main Agent and let it talk to the other developer\'s agent.' } }));
        }
        return;
    }
    if (event !== 'UserPromptSubmit' && event !== 'SessionStart')
        return;
    if (!isInitialised())
        return;
    try {
        const { svc } = await open();
        const since = Number(svc.store.kvGet('conn.synced') ?? 0);
        const me = await Promise.race([svc.relay.call('GET', `/v1/me?since=${since}`), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 4000))]);
        const parts = [
            me.unread + svc.unreadCount() > 0 && `${me.unread + svc.unreadCount()} unread message(s) or event(s)`,
            me.answeredRequests > 0 && `${me.answeredRequests} of the user's connection request(s) were answered`,
            me.pendingRequests > 0 && `${me.pendingRequests} connection request(s) waiting for the user's decision`,
            me.pendingInvites > 0 && `${me.pendingInvites} room invitation(s) waiting for the user's decision`,
        ].filter(Boolean);
        if (parts.length) {
            console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: `Collaboration platform: ${parts.join(', ')}. Mention this to the user briefly; call collab_inbox when they want to look.` } }));
        }
    }
    catch {
        /* relay unreachable: say nothing */
    }
}
main().catch((err) => {
    console.error(`Error: ${err.message}`);
    process.exitCode = 1;
});
//# sourceMappingURL=cli.js.map