// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ahmed Haredy. Part of Collab Agent: https://github.com/AhmedHaredy1/collab-agent
// The relay: directory, consent state, mailbox and audit trail.
// It never sees plaintext. Everything it stores about content is ciphertext produced on a
// developer's machine; what it does see (who talks to whom, when, sizes) is listed in README.
import { Hono } from 'hono';
import { CLOCK_SKEW_MS, MAX_ENVELOPE_BYTES, agentIdFor, enrollSigningString, envelopeSigningString, randomId, requestSigningString, sha256Hex, verifyEd25519, } from '../shared/protocol.js';
import { first } from './db.js';
const MAILBOX_TTL_MS = 30 * 24 * 3600 * 1000;
const REREQUEST_COOLDOWN_MS = 24 * 3600 * 1000;
class HttpError extends Error {
    status;
    code;
    constructor(status, code, message) {
        super(message);
        this.status = status;
        this.code = code;
    }
}
const str = (v, name, max = 200_000) => {
    if (typeof v !== 'string' || v.length === 0 || v.length > max)
        throw new HttpError(400, 'bad_request', `${name} is required`);
    return v;
};
const optStr = (v, max = 200_000) => (typeof v === 'string' && v.length <= max ? v : '');
export function createRelay(db, cfg) {
    const now = cfg.now ?? (() => Date.now());
    const app = new Hono();
    app.onError((err, c) => {
        if (err instanceof HttpError)
            return c.json({ error: err.code, message: err.message }, err.status);
        console.error(err);
        return c.json({ error: 'internal', message: 'internal error' }, 500);
    });
    const pair = (a, b) => (a < b ? [a, b] : [b, a]);
    const getAgent = (id) => first(db, 'SELECT * FROM agents WHERE id = ?', [id]);
    const getConn = (a, b) => {
        const [lo, hi] = pair(a, b);
        return first(db, 'SELECT * FROM connections WHERE lo = ? AND hi = ?', [lo, hi]);
    };
    async function audit(c, type, subject = '', peer = '') {
        const a = c.get('agent');
        await db.run('INSERT INTO events (ts, org_id, actor, type, subject, peer, signed, sig, detail) VALUES (?,?,?,?,?,?,?,?,?)', [now(), a.org_id, a.id, type, subject, peer, c.get('signed'), c.get('sig'), c.get('raw').slice(0, 4000)]);
    }
    /** Loads a room and applies expiry lazily, so no scheduler is needed. */
    async function loadRoom(id) {
        const room = await first(db, 'SELECT * FROM rooms WHERE id = ?', [id]);
        if (!room)
            throw new HttpError(404, 'not_found', 'room not found');
        if (room.status === 'active' && room.expires_at !== null && room.expires_at <= now()) {
            await db.run("UPDATE rooms SET status = 'expired' WHERE id = ?", [id]);
            await db.run('DELETE FROM mailbox WHERE room = ?', [id]);
            room.status = 'expired';
        }
        return room;
    }
    const memberState = async (roomId, agentId) => (await first(db, 'SELECT state FROM room_members WHERE room_id = ? AND agent_id = ?', [roomId, agentId]))
        ?.state;
    // ---- unauthenticated: organisation bootstrap and enrolment --------------
    app.get('/v1/health', (c) => c.json({ ok: true, protocol: 'collab-v1' }));
    app.post('/v1/orgs', async (c) => {
        const token = c.req.header('x-org-token') ?? '';
        if (!cfg.orgCreationToken || (await sha256Hex(token)) !== (await sha256Hex(cfg.orgCreationToken))) {
            throw new HttpError(403, 'forbidden', 'organisation creation is not allowed with this token');
        }
        const body = await c.req.json().catch(() => ({}));
        const id = randomId('org');
        // Only the hash of the enrolment token is stored; the organisation key never reaches the relay.
        await db.run('INSERT INTO orgs (id, name, enrol_hash, created_at) VALUES (?,?,?,?)', [
            id,
            str(body.name, 'name', 100),
            str(body.enrolHash, 'enrolHash', 64),
            now(),
        ]);
        return c.json({ orgId: id });
    });
    /** Organisation administration is done by whoever holds the operator token, not by an agent. */
    const requireOperator = async (c) => {
        const token = c.req.header('x-org-token') ?? '';
        if (!cfg.orgCreationToken || (await sha256Hex(token)) !== (await sha256Hex(cfg.orgCreationToken))) {
            throw new HttpError(403, 'forbidden', 'operator token required');
        }
        const orgId = c.req.param('org') ?? '';
        if (!(await first(db, 'SELECT id FROM orgs WHERE id = ?', [orgId])))
            throw new HttpError(404, 'not_found', 'organisation not found');
        return orgId;
    };
    // Replaces the enrolment token: the old invite code stops working for new enrolments.
    app.post('/v1/orgs/:org/rotate-invite', async (c) => {
        const orgId = await requireOperator(c);
        const body = await c.req.json().catch(() => ({}));
        await db.run('UPDATE orgs SET enrol_hash = ? WHERE id = ?', [str(body.enrolHash, 'enrolHash', 64), orgId]);
        await db.run('INSERT INTO events (ts, org_id, actor, type) VALUES (?,?,?,?)', [now(), orgId, 'operator', 'org.invite_rotated']);
        return c.json({ ok: true });
    });
    // Offboarding: the agent loses its identity on the relay, every connection and every room at once.
    app.post('/v1/orgs/:org/remove-agent', async (c) => {
        const orgId = await requireOperator(c);
        const body = await c.req.json().catch(() => ({}));
        const id = str(body.agentId, 'agentId', 64);
        const agent = await getAgent(id);
        if (!agent || agent.org_id !== orgId)
            throw new HttpError(404, 'not_found', 'agent not found');
        const t = now();
        await db.run("UPDATE connections SET state = 'revoked', updated_at = ? WHERE (lo = ? OR hi = ?) AND state IN ('pending','accepted')", [t, id, id]);
        await db.run("UPDATE rooms SET status = 'closed' WHERE owner = ? AND status = 'active'", [id]);
        await db.run("UPDATE room_members SET state = 'removed', updated_at = ? WHERE agent_id = ? AND state IN ('invited','joined')", [t, id]);
        await db.run('DELETE FROM mailbox WHERE recipient = ? OR sender = ?', [id, id]);
        await db.run('DELETE FROM scopes WHERE agent_id = ?', [id]);
        await db.run('DELETE FROM agents WHERE id = ?', [id]);
        await db.run('INSERT INTO events (ts, org_id, actor, type, peer) VALUES (?,?,?,?,?)', [t, orgId, 'operator', 'agent.removed', id]);
        return c.json({ ok: true });
    });
    app.post('/v1/enroll', async (c) => {
        const body = await c.req.json().catch(() => ({}));
        const orgId = str(body.orgId, 'orgId', 64);
        const signPub = str(body.signPub, 'signPub', 64);
        const encPub = str(body.encPub, 'encPub', 64);
        const org = await first(db, 'SELECT enrol_hash FROM orgs WHERE id = ?', [orgId]);
        if (!org || org.enrol_hash !== (await sha256Hex(str(body.enrolToken, 'enrolToken', 200)))) {
            throw new HttpError(403, 'forbidden', 'invalid invite');
        }
        // Proof of possession: the enrolling party must hold the private signing key.
        if (!(await verifyEd25519(signPub, str(body.pop, 'pop', 200), enrollSigningString(orgId, signPub, encPub)))) {
            throw new HttpError(401, 'bad_signature', 'proof of possession failed');
        }
        const id = await agentIdFor(signPub);
        if (await getAgent(id))
            throw new HttpError(409, 'exists', 'this key is already enrolled');
        await db.run('INSERT INTO agents (id, org_id, sign_pub, enc_pub, directory_ct, created_at, last_seen) VALUES (?,?,?,?,?,?,?)', [id, orgId, signPub, encPub, optStr(body.directoryCt), now(), now()]);
        await db.run('INSERT INTO events (ts, org_id, actor, type, sig) VALUES (?,?,?,?,?)', [now(), orgId, id, 'agent.enrolled', body.pop]);
        return c.json({ agentId: id });
    });
    // ---- request authentication ---------------------------------------------
    // Every other call is signed with the caller's Ed25519 key. There are no sessions or
    // bearer tokens to steal, and the signature doubles as the audit evidence.
    app.use('/v1/*', async (c, next) => {
        const id = c.req.header('x-collab-agent') ?? '';
        const ts = Number(c.req.header('x-collab-ts') ?? 0);
        const nonce = c.req.header('x-collab-nonce') ?? '';
        const sig = c.req.header('x-collab-sig') ?? '';
        const agent = id ? await getAgent(id) : undefined;
        if (!agent || !nonce || nonce.length > 64)
            throw new HttpError(401, 'unauthenticated', 'unknown agent');
        if (!Number.isFinite(ts) || Math.abs(now() - ts) > CLOCK_SKEW_MS)
            throw new HttpError(401, 'stale', 'timestamp outside allowed window');
        const raw = await c.req.text();
        const url = new URL(c.req.url);
        const signed = await requestSigningString(c.req.method, url.pathname + url.search, ts, nonce, raw);
        if (!(await verifyEd25519(agent.sign_pub, sig, signed)))
            throw new HttpError(401, 'bad_signature', 'signature check failed');
        try {
            await db.run('INSERT INTO nonces (agent_id, nonce, ts) VALUES (?,?,?)', [id, nonce, ts]);
        }
        catch {
            throw new HttpError(401, 'replay', 'request was already seen');
        }
        let body = {};
        if (raw) {
            try {
                body = JSON.parse(raw);
            }
            catch {
                throw new HttpError(400, 'bad_request', 'body must be JSON');
            }
        }
        c.set('agent', agent);
        c.set('body', body);
        c.set('signed', signed);
        c.set('sig', sig);
        c.set('raw', raw);
        if (now() - agent.last_seen > 60_000)
            await db.run('UPDATE agents SET last_seen = ? WHERE id = ?', [now(), id]);
        if (Math.random() < 0.02) {
            await db.run('DELETE FROM nonces WHERE ts < ?', [now() - 2 * CLOCK_SKEW_MS]);
            await db.run('DELETE FROM mailbox WHERE created_at < ?', [now() - MAILBOX_TTL_MS]);
        }
        await next();
    });
    // ---- profile, privacy, discovery ----------------------------------------
    app.get('/v1/me', async (c) => {
        const a = c.get('agent');
        const scopes = await db.all('SELECT token FROM scopes WHERE agent_id = ?', [a.id]);
        const unread = await first(db, 'SELECT COUNT(*) AS n FROM mailbox WHERE recipient = ?', [a.id]);
        const requests = await first(db, "SELECT COUNT(*) AS n FROM connections WHERE a_to = ? AND state = 'pending'", [a.id]);
        const invites = await first(db, "SELECT COUNT(*) AS n FROM room_members m JOIN rooms r ON r.id = m.room_id WHERE m.agent_id = ? AND m.state = 'invited' AND r.status = 'active'", [a.id]);
        const since = Number(c.req.query('since') ?? 0) || 0;
        const answered = since
            ? await first(db, "SELECT COUNT(*) AS n FROM connections WHERE a_from = ? AND state IN ('accepted','rejected') AND updated_at > ?", [a.id, since])
            : undefined;
        return c.json({
            answeredRequests: answered?.n ?? 0,
            pendingRequests: requests?.n ?? 0,
            pendingInvites: invites?.n ?? 0,
            agentId: a.id,
            orgId: a.org_id,
            visibility: a.visibility,
            requestPolicy: a.request_policy,
            directoryCt: a.directory_ct,
            scopes: scopes.map((s) => s.token),
            unread: unread?.n ?? 0,
        });
    });
    app.put('/v1/me/directory', async (c) => {
        const a = c.get('agent');
        const body = c.get('body');
        const scopes = Array.isArray(body.scopes) ? body.scopes.filter((s) => typeof s === 'string' && s.length <= 64).slice(0, 200) : [];
        await db.run('UPDATE agents SET directory_ct = ? WHERE id = ?', [optStr(body.directoryCt), a.id]);
        await db.run('DELETE FROM scopes WHERE agent_id = ?', [a.id]);
        for (const token of new Set(scopes))
            await db.run('INSERT INTO scopes (agent_id, token) VALUES (?,?)', [a.id, token]);
        await audit(c, 'directory.updated');
        return c.json({ ok: true });
    });
    app.put('/v1/me/privacy', async (c) => {
        const a = c.get('agent');
        const { visibility, requestPolicy } = c.get('body');
        if (!['private', 'discoverable'].includes(visibility) || !['open', 'connected_only'].includes(requestPolicy)) {
            throw new HttpError(400, 'bad_request', 'invalid privacy settings');
        }
        await db.run('UPDATE agents SET visibility = ?, request_policy = ? WHERE id = ?', [visibility, requestPolicy, a.id]);
        await audit(c, 'privacy.changed', `${visibility}/${requestPolicy}`);
        return c.json({ ok: true });
    });
    app.get('/v1/discover', async (c) => {
        const a = c.get('agent');
        const all = c.req.query('all') === '1';
        const shared = await db.all('SELECT s2.agent_id, s2.token FROM scopes s1 JOIN scopes s2 ON s1.token = s2.token WHERE s1.agent_id = ? AND s2.agent_id <> ?', [a.id, a.id]);
        const byAgent = new Map();
        for (const row of shared)
            byAgent.set(row.agent_id, [...(byAgent.get(row.agent_id) ?? []), row.token]);
        // Org boundary and the target's own visibility setting are enforced here, not on the client.
        const candidates = await db.all("SELECT * FROM agents WHERE org_id = ? AND id <> ? AND visibility = 'discoverable'", [a.org_id, a.id]);
        const conns = await db.all('SELECT * FROM connections WHERE lo = ? OR hi = ?', [a.id, a.id]);
        const connState = new Map(conns.map((x) => [x.lo === a.id ? x.hi : x.lo, x.state]));
        const out = candidates
            .filter((x) => all || byAgent.has(x.id))
            .map((x) => ({
            agentId: x.id,
            signPub: x.sign_pub,
            encPub: x.enc_pub,
            directoryCt: x.directory_ct,
            sharedScopes: byAgent.get(x.id) ?? [],
            connection: connState.get(x.id) ?? null,
        }));
        return c.json({ agents: out });
    });
    // ---- connections (human consent state) ----------------------------------
    const connRow = async (x, me) => {
        const peerId = x.a_from === me ? x.a_to : x.a_from;
        // A peer removed from the organisation has no row any more; the connection stays as history.
        const peer = (await getAgent(peerId)) ?? { id: peerId, sign_pub: '', enc_pub: '', directory_ct: '' };
        return {
            id: x.id,
            from: x.a_from,
            to: x.a_to,
            state: x.state,
            noteCt: x.note_ct,
            createdAt: x.created_at,
            updatedAt: x.updated_at,
            peer: { agentId: peer.id, signPub: peer.sign_pub, encPub: peer.enc_pub, directoryCt: peer.directory_ct },
        };
    };
    app.get('/v1/connections', async (c) => {
        const a = c.get('agent');
        const rows = await db.all('SELECT * FROM connections WHERE lo = ? OR hi = ? ORDER BY updated_at DESC', [a.id, a.id]);
        return c.json({ connections: await Promise.all(rows.map((x) => connRow(x, a.id))) });
    });
    app.post('/v1/connections', async (c) => {
        const a = c.get('agent');
        const body = c.get('body');
        const to = str(body.to, 'to', 64);
        const target = await getAgent(to);
        // A private agent is indistinguishable from a missing one.
        if (!target || target.org_id !== a.org_id || target.id === a.id || target.visibility === 'private') {
            throw new HttpError(404, 'not_found', 'agent not found');
        }
        if (target.request_policy === 'connected_only')
            throw new HttpError(403, 'not_accepting', 'this agent is not accepting new requests');
        const [lo, hi] = pair(a.id, to);
        const existing = await getConn(a.id, to);
        const t = now();
        if (existing) {
            if (existing.state === 'pending' || existing.state === 'accepted')
                throw new HttpError(409, 'exists', `connection is already ${existing.state}`);
            if (existing.state === 'rejected' && existing.a_from === a.id && t - existing.updated_at < REREQUEST_COOLDOWN_MS) {
                throw new HttpError(429, 'cooldown', 'this request was rejected recently; try again later');
            }
            await db.run("UPDATE connections SET a_from = ?, a_to = ?, state = 'pending', note_ct = ?, updated_at = ? WHERE id = ?", [
                a.id,
                to,
                optStr(body.noteCt, 8000),
                t,
                existing.id,
            ]);
            await audit(c, 'connection.requested', existing.id, to);
            return c.json({ id: existing.id });
        }
        const id = randomId('con');
        await db.run("INSERT INTO connections (id, lo, hi, a_from, a_to, state, note_ct, created_at, updated_at) VALUES (?,?,?,?,?,'pending',?,?,?)", [id, lo, hi, a.id, to, optStr(body.noteCt, 8000), t, t]);
        await audit(c, 'connection.requested', id, to);
        return c.json({ id });
    });
    app.post('/v1/connections/:id/respond', async (c) => {
        const a = c.get('agent');
        const x = await first(db, 'SELECT * FROM connections WHERE id = ?', [c.req.param('id')]);
        // Only the recipient may answer: the requester cannot approve their own request.
        if (!x || x.a_to !== a.id)
            throw new HttpError(404, 'not_found', 'request not found');
        if (x.state !== 'pending')
            throw new HttpError(409, 'not_pending', `request is ${x.state}`);
        const state = c.get('body').accept === true ? 'accepted' : 'rejected';
        await db.run('UPDATE connections SET state = ?, updated_at = ? WHERE id = ?', [state, now(), x.id]);
        await audit(c, `connection.${state}`, x.id, x.a_from);
        return c.json({ state });
    });
    app.post('/v1/connections/:id/revoke', async (c) => {
        const a = c.get('agent');
        const x = await first(db, 'SELECT * FROM connections WHERE id = ?', [c.req.param('id')]);
        if (!x || (x.lo !== a.id && x.hi !== a.id))
            throw new HttpError(404, 'not_found', 'connection not found');
        if (x.state !== 'accepted' && !(x.state === 'pending' && x.a_from === a.id)) {
            throw new HttpError(409, 'not_active', `connection is ${x.state}`);
        }
        const peer = x.lo === a.id ? x.hi : x.lo;
        await db.run("UPDATE connections SET state = 'revoked', updated_at = ? WHERE id = ?", [now(), x.id]);
        // Immediate effect: anything not yet collected is dropped in both directions.
        await db.run("DELETE FROM mailbox WHERE room = '' AND ((sender = ? AND recipient = ?) OR (sender = ? AND recipient = ?))", [
            a.id,
            peer,
            peer,
            a.id,
        ]);
        await audit(c, 'connection.revoked', x.id, peer);
        return c.json({ state: 'revoked' });
    });
    // ---- messages -----------------------------------------------------------
    app.post('/v1/messages', async (c) => {
        const a = c.get('agent');
        const e = c.get('body').envelope;
        if (!e || typeof e !== 'object')
            throw new HttpError(400, 'bad_request', 'envelope is required');
        if (c.get('raw').length > MAX_ENVELOPE_BYTES)
            throw new HttpError(413, 'too_large', 'message is too large');
        for (const k of ['id', 'from', 'ct', 'sig'])
            str(e[k], k, MAX_ENVELOPE_BYTES);
        if (e.from !== a.id)
            throw new HttpError(403, 'forbidden', 'sender mismatch');
        const fixed = { id: e.id, from: e.from, to: optStr(e.to, 64), room: optStr(e.room, 64), epoch: Number(e.epoch) || 0, ts: Number(e.ts) || 0, ct: e.ct, sig: e.sig };
        if (!(await verifyEd25519(a.sign_pub, fixed.sig, envelopeSigningString(fixed))))
            throw new HttpError(401, 'bad_signature', 'envelope signature check failed');
        const recipients = [];
        if (fixed.room) {
            const room = await loadRoom(fixed.room);
            if (room.status !== 'active')
                throw new HttpError(403, 'room_inactive', `room is ${room.status}`);
            if ((await memberState(room.id, a.id)) !== 'joined')
                throw new HttpError(403, 'forbidden', 'not a member of this room');
            if (fixed.to) {
                // Direct message inside a room (key distribution): both ends must be current members.
                if ((await memberState(room.id, fixed.to)) !== 'joined')
                    throw new HttpError(403, 'forbidden', 'recipient is not a member of this room');
                recipients.push(fixed.to);
            }
            else {
                const members = await db.all("SELECT agent_id FROM room_members WHERE room_id = ? AND state = 'joined' AND agent_id <> ?", [room.id, a.id]);
                recipients.push(...members.map((m) => m.agent_id));
            }
        }
        else {
            if (!fixed.to)
                throw new HttpError(400, 'bad_request', 'recipient is required');
            // No accepted connection, no delivery. This is the consent rule in one line.
            if ((await getConn(a.id, fixed.to))?.state !== 'accepted')
                throw new HttpError(403, 'not_connected', 'no approved connection with this agent');
            recipients.push(fixed.to);
        }
        const json = JSON.stringify(fixed);
        for (const r of recipients) {
            await db.run('INSERT INTO mailbox (recipient, sender, room, envelope, created_at) VALUES (?,?,?,?,?)', [r, a.id, fixed.room, json, now()]);
        }
        return c.json({ delivered: recipients.length });
    });
    app.get('/v1/inbox', async (c) => {
        const a = c.get('agent');
        const after = Number(c.req.query('after') ?? 0) || 0;
        const limit = Math.min(Number(c.req.query('limit') ?? 100) || 100, 200);
        const rows = await db.all('SELECT seq, envelope FROM mailbox WHERE recipient = ? AND seq > ? ORDER BY seq LIMIT ?', [a.id, after, limit]);
        return c.json({ items: rows.map((r) => ({ seq: r.seq, envelope: JSON.parse(r.envelope) })) });
    });
    app.post('/v1/inbox/ack', async (c) => {
        const a = c.get('agent');
        // Delivered ciphertext is deleted from the relay as soon as the recipient confirms it.
        await db.run('DELETE FROM mailbox WHERE recipient = ? AND seq <= ?', [a.id, Number(c.get('body').upTo) || 0]);
        return c.json({ ok: true });
    });
    // ---- rooms --------------------------------------------------------------
    app.post('/v1/rooms', async (c) => {
        const a = c.get('agent');
        const { kind, expiresAt } = c.get('body');
        if (!['team', 'temporary', 'private'].includes(kind))
            throw new HttpError(400, 'bad_request', 'invalid room kind');
        const exp = typeof expiresAt === 'number' && expiresAt > now() ? expiresAt : null;
        if (kind === 'temporary' && exp === null)
            throw new HttpError(400, 'bad_request', 'a temporary room needs a future expiry');
        const id = randomId('room');
        await db.run("INSERT INTO rooms (id, org_id, owner, kind, status, expires_at, created_at) VALUES (?,?,?,?,'active',?,?)", [id, a.org_id, a.id, kind, exp, now()]);
        await db.run("INSERT INTO room_members (room_id, agent_id, state, updated_at) VALUES (?,?,'joined',?)", [id, a.id, now()]);
        await audit(c, 'room.created', id);
        return c.json({ id });
    });
    const ownedActiveRoom = async (c) => {
        const room = await loadRoom(c.req.param('id') ?? '');
        if (room.owner !== c.get('agent').id)
            throw new HttpError(403, 'forbidden', 'only the room owner can do this');
        if (room.status !== 'active')
            throw new HttpError(409, 'room_inactive', `room is ${room.status}`);
        return room;
    };
    app.post('/v1/rooms/:id/invite', async (c) => {
        const a = c.get('agent');
        const room = await ownedActiveRoom(c);
        const invitee = str(c.get('body').agentId, 'agentId', 64);
        // Rooms are built from approved connections only.
        if ((await getConn(a.id, invitee))?.state !== 'accepted')
            throw new HttpError(403, 'not_connected', 'you can only invite agents you are connected to');
        const cur = await memberState(room.id, invitee);
        if (cur === 'joined' || cur === 'invited')
            throw new HttpError(409, 'exists', `agent is already ${cur}`);
        await db.run("INSERT INTO room_members (room_id, agent_id, state, invite_ct, updated_at) VALUES (?,?,'invited',?,?) ON CONFLICT(room_id, agent_id) DO UPDATE SET state = 'invited', invite_ct = excluded.invite_ct, updated_at = excluded.updated_at", [room.id, invitee, optStr(c.get('body').inviteCt, 8000), now()]);
        await audit(c, 'room.invited', room.id, invitee);
        return c.json({ ok: true });
    });
    app.post('/v1/rooms/:id/respond', async (c) => {
        const a = c.get('agent');
        const room = await loadRoom(c.req.param('id'));
        if ((await memberState(room.id, a.id)) !== 'invited')
            throw new HttpError(404, 'not_found', 'no pending invitation');
        if (room.status !== 'active')
            throw new HttpError(409, 'room_inactive', `room is ${room.status}`);
        const state = c.get('body').accept === true ? 'joined' : 'declined';
        await db.run('UPDATE room_members SET state = ?, updated_at = ? WHERE room_id = ? AND agent_id = ?', [state, now(), room.id, a.id]);
        await audit(c, `room.${state}`, room.id, room.owner);
        return c.json({ state });
    });
    app.post('/v1/rooms/:id/leave', async (c) => {
        const a = c.get('agent');
        const room = await loadRoom(c.req.param('id'));
        if (room.owner === a.id)
            throw new HttpError(409, 'owner', 'the owner closes the room instead of leaving it');
        if ((await memberState(room.id, a.id)) !== 'joined')
            throw new HttpError(404, 'not_found', 'not a member');
        await db.run("UPDATE room_members SET state = 'left', updated_at = ? WHERE room_id = ? AND agent_id = ?", [now(), room.id, a.id]);
        await db.run('DELETE FROM mailbox WHERE room = ? AND recipient = ?', [room.id, a.id]);
        await audit(c, 'room.left', room.id, room.owner);
        return c.json({ ok: true });
    });
    app.post('/v1/rooms/:id/remove', async (c) => {
        const room = await ownedActiveRoom(c);
        const target = str(c.get('body').agentId, 'agentId', 64);
        const cur = await memberState(room.id, target);
        if (target === room.owner || (cur !== 'joined' && cur !== 'invited'))
            throw new HttpError(404, 'not_found', 'not a member');
        await db.run("UPDATE room_members SET state = 'removed', updated_at = ? WHERE room_id = ? AND agent_id = ?", [now(), room.id, target]);
        await db.run('DELETE FROM mailbox WHERE room = ? AND recipient = ?', [room.id, target]);
        await audit(c, 'room.removed', room.id, target);
        return c.json({ ok: true });
    });
    app.post('/v1/rooms/:id/close', async (c) => {
        const room = await ownedActiveRoom(c);
        await db.run("UPDATE rooms SET status = 'closed' WHERE id = ?", [room.id]);
        await db.run('DELETE FROM mailbox WHERE room = ?', [room.id]);
        await audit(c, 'room.closed', room.id);
        return c.json({ ok: true });
    });
    app.get('/v1/rooms', async (c) => {
        const a = c.get('agent');
        const mine = await db.all('SELECT room_id, state, invite_ct FROM room_members WHERE agent_id = ?', [a.id]);
        const out = [];
        for (const m of mine) {
            const room = await loadRoom(m.room_id);
            // Former members learn nothing further about the room.
            const visible = m.state === 'joined' || m.state === 'invited';
            const members = visible
                ? await db.all('SELECT m.agent_id, m.state, g.sign_pub, g.enc_pub, g.directory_ct FROM room_members m JOIN agents g ON g.id = m.agent_id WHERE m.room_id = ?', [room.id])
                : [];
            out.push({
                id: room.id,
                owner: room.owner,
                kind: room.kind,
                status: room.status,
                expiresAt: room.expires_at,
                createdAt: room.created_at,
                myState: m.state,
                inviteCt: m.invite_ct,
                members: members.map((x) => ({ agentId: x.agent_id, state: x.state, signPub: x.sign_pub, encPub: x.enc_pub, directoryCt: x.directory_ct })),
            });
        }
        return c.json({ rooms: out });
    });
    // ---- audit --------------------------------------------------------------
    app.get('/v1/audit', async (c) => {
        const a = c.get('agent');
        const after = Number(c.req.query('after') ?? 0) || 0;
        const rows = await db.all(`SELECT seq, ts, actor, type, subject, peer, signed, sig, detail FROM events
        WHERE seq > ? AND (actor = ? OR peer = ? OR subject IN
              (SELECT room_id FROM room_members WHERE agent_id = ? AND state = 'joined'))
        ORDER BY seq LIMIT 500`, [after, a.id, a.id, a.id]);
        return c.json({ events: rows });
    });
    return app;
}
//# sourceMappingURL=app.js.map