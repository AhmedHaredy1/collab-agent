// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ahmed Haredy. Part of Collab Agent: https://github.com/AhmedHaredy1/collab-agent
// Core logic of the local agent. The MCP server and the CLI are thin layers over this class.
//
// Consent rule: methods that accept something on the human's behalf (respondConnection,
// respondRoom, and the handover/plan methods in tasks.ts) take the decision as an argument.
// They are only ever called by the MCP layer after an elicitation dialog, or by the CLI on
// a real terminal. No MCP tool exposes the decision as a parameter the model could fill.

import {
  agentIdFor,
  enrollSigningString,
  envelopeSigningString,
  fingerprintFor,
  randomId,
  sha256Hex,
  type AuditRow,
  type ConnectionRow,
  type DirectoryEntry,
  type Envelope,
  type RequestPolicy,
  type RoomKind,
  type RoomRow,
  type Visibility,
} from '../shared/protocol.js';
import * as cx from './crypto.js';
import { DEFAULT_SHARE_POLICY, homeDir, loadConfig, loadSecrets, saveConfig, saveSecrets, type Config, type Secrets } from './profile.js';
import { RelayClient, type FetchLike } from './relay-client.js';
import { Store } from './store.js';

export type Mode = 'consultation' | 'delegation';
export type Target = { peer: string } | { room: string };

export interface SystemInfo {
  id: string;
  kind: string;
  landscape: string;
  sid: string;
  name: string;
  client: string;
  role: string;
  installationNo: string;
  release: string;
  /** Local name of the MCP server that reaches this system. Never published. */
  mcpServer: string;
  /** Private notes. Never published. */
  notes: string;
}

export interface Directory {
  displayName: string;
  email: string;
  systems: Omit<SystemInfo, 'mcpServer' | 'notes' | 'id'>[];
  capabilities: string[];
}

export type MatchLevel = 'same_client' | 'same_system_different_client' | 'same_landscape_different_system' | 'different_landscape';

export interface Payload {
  v: 1;
  kind: string;
  conv: string;
  topic: string;
  mode: Mode;
  body: any;
  ts: number;
}

export interface Incoming {
  payload: Payload;
  sender: string;
  room: string;
}

export interface Attachment {
  name: string;
  content: string;
}

export class SharePolicyError extends Error {
  constructor(public violations: string[]) {
    super(`Blocked by your share policy: ${violations.join('; ')}`);
  }
}

export class CollabError extends Error {}

/** The envelope is valid so far but cannot be read yet (its room key has not arrived). */
class RetryLater extends Error {}

const HELD_TTL_MS = 7 * 24 * 3600 * 1000;

const SECRET_PATTERNS: [string, RegExp][] = [
  ['private key block', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['credential assignment', /\b(password|passwd|pwd|secret|api[_-]?key|access[_-]?token)\b\s*[:=]\s*['"]?[^\s'"]{6,}/i],
  ['bearer token', /\bBearer\s+[A-Za-z0-9._~+/-]{20,}/],
  ['JWT', /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./],
  ['API token', /\b(sk-[A-Za-z0-9-]{20,}|ghp_[A-Za-z0-9]{30,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/],
];

const LEVEL_RANK: Record<MatchLevel, number> = {
  same_client: 3,
  same_system_different_client: 2,
  same_landscape_different_system: 1,
  different_landscape: 0,
};
const norm = (s: string) => s.trim().toUpperCase();

// ---- one-time setup -------------------------------------------------------

/** Issues a new invite for an existing organisation; the previous code can no longer enrol anyone. */
export async function rotateInvite(relayUrl: string, orgToken: string, oldInvite: string, fetchImpl?: FetchLike): Promise<string> {
  const [orgId, , orgKey] = oldInvite.trim().split('.');
  if (!orgId || !orgKey) throw new CollabError('The invite code is not valid.');
  const enrolToken = cx.randomToken();
  await RelayClient.open(relayUrl, `/v1/orgs/${orgId}/rotate-invite`, { enrolHash: await sha256Hex(enrolToken) }, { 'x-org-token': orgToken }, fetchImpl);
  return `${orgId}.${enrolToken}.${orgKey}`;
}

/** Removes a developer from the organisation on the relay (offboarding). */
export async function removeAgent(relayUrl: string, orgToken: string, orgId: string, agentId: string, fetchImpl?: FetchLike): Promise<void> {
  await RelayClient.open(relayUrl, `/v1/orgs/${orgId}/remove-agent`, { agentId }, { 'x-org-token': orgToken }, fetchImpl);
}

/** Creates an organisation. The invite carries the organisation key, which the relay never sees. */
export async function createOrg(relayUrl: string, orgToken: string, name: string, fetchImpl?: FetchLike): Promise<{ orgId: string; invite: string }> {
  const enrolToken = cx.randomToken();
  const orgKey = cx.randomKey();
  const { orgId } = await RelayClient.open<{ orgId: string }>(relayUrl, '/v1/orgs', { name, enrolHash: await sha256Hex(enrolToken) }, { 'x-org-token': orgToken }, fetchImpl);
  return { orgId, invite: `${orgId}.${enrolToken}.${orgKey}` };
}

export async function enroll(opts: { relayUrl: string; invite: string; displayName: string; email?: string; home?: string; fetchImpl?: FetchLike }): Promise<Config> {
  const [orgId, enrolToken, orgKey] = opts.invite.trim().split('.');
  if (!orgId || !enrolToken || !orgKey) throw new CollabError('The invite code is not valid.');
  const home = opts.home ?? homeDir();
  const identity = cx.generateIdentity();
  const dir: Directory = { displayName: opts.displayName, email: opts.email ?? '', systems: [], capabilities: [] };
  const { agentId } = await RelayClient.open<{ agentId: string }>(
    opts.relayUrl,
    '/v1/enroll',
    {
      orgId,
      enrolToken,
      signPub: identity.signPub,
      encPub: identity.encPub,
      directoryCt: cx.secretEncrypt(JSON.stringify(dir), orgKey),
      pop: cx.sign(enrollSigningString(orgId, identity.signPub, identity.encPub), identity.signSec),
    },
    {},
    opts.fetchImpl,
  );
  if (agentId !== (await agentIdFor(identity.signPub))) throw new CollabError('The relay returned an unexpected agent id.');
  const cfg: Config = {
    relayUrl: opts.relayUrl,
    orgId,
    orgName: '',
    agentId,
    displayName: opts.displayName,
    email: opts.email ?? '',
    signPub: identity.signPub,
    encPub: identity.encPub,
    pollSeconds: 20,
    sharePolicy: DEFAULT_SHARE_POLICY,
  };
  // Secrets first: a config without keys is recoverable, keys without a config are not findable.
  await saveSecrets(agentId, { identity, orgKey }, home);
  saveConfig(cfg, home);
  return cfg;
}

// ---- the service ----------------------------------------------------------

export class CollabService {
  /** Extra payload handlers (tasks.ts registers the task and handover kinds here). */
  readonly handlers = new Map<string, (msg: Incoming) => void>();
  /** Work to do once incoming events are applied (tasks.ts closes finished rooms here). */
  readonly afterSync: (() => Promise<void>)[] = [];

  constructor(
    public cfg: Config,
    private secrets: Secrets,
    public store: Store,
    public relay: RelayClient,
    private home: string,
  ) {}

  static async open(home = homeDir(), fetchImpl?: FetchLike): Promise<CollabService> {
    const cfg = loadConfig(home);
    const secrets = await loadSecrets(cfg.agentId, home);
    return new CollabService(cfg, secrets, new Store(home), new RelayClient(cfg.relayUrl, cfg.agentId, secrets.identity.signSec, fetchImpl), home);
  }

  get me(): string {
    return this.cfg.agentId;
  }

  fingerprint(): Promise<string> {
    return fingerprintFor(this.cfg.signPub, this.cfg.encPub);
  }

  // ---- systems, capabilities, directory -----------------------------------

  listSystems(): SystemInfo[] {
    return this.store
      .all<any>('SELECT * FROM systems ORDER BY landscape, sid, client')
      .map((r) => ({ id: r.id, kind: r.kind, landscape: r.landscape, sid: r.sid, name: r.name, client: r.client, role: r.role, installationNo: r.installation_no, release: r.release, mcpServer: r.mcp_server, notes: r.notes }));
  }

  async registerSystem(s: Partial<SystemInfo> & { landscape: string; sid: string }): Promise<SystemInfo> {
    const id = `${norm(s.landscape)}/${norm(s.sid)}/${(s.client ?? '').trim()}`;
    this.store.run(
      `INSERT INTO systems (id, kind, landscape, sid, name, client, role, installation_no, release, mcp_server, notes) VALUES (?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET kind=excluded.kind, name=excluded.name, role=excluded.role, installation_no=excluded.installation_no,
         release=excluded.release, mcp_server=excluded.mcp_server, notes=excluded.notes`,
      id, s.kind ?? 'sap', s.landscape.trim(), norm(s.sid), s.name ?? '', (s.client ?? '').trim(), norm(s.role ?? ''), s.installationNo ?? '', s.release ?? '', s.mcpServer ?? '', s.notes ?? '',
    );
    await this.publishDirectory();
    return this.listSystems().find((x) => x.id === id)!;
  }

  async unregisterSystem(id: string): Promise<boolean> {
    const before = this.listSystems().length;
    this.store.run('DELETE FROM systems WHERE id = ?', id);
    await this.publishDirectory();
    return this.listSystems().length < before;
  }

  listCapabilities(): string[] {
    return this.store.all<{ tag: string }>('SELECT tag FROM capabilities ORDER BY tag').map((r) => r.tag);
  }

  async setCapabilities(tags: string[]): Promise<string[]> {
    this.store.run('DELETE FROM capabilities');
    for (const t of new Set(tags.map((x) => x.trim().toLowerCase()).filter(Boolean))) this.store.run('INSERT INTO capabilities (tag) VALUES (?)', t);
    await this.publishDirectory();
    return this.listCapabilities();
  }

  /** Publishes what others may see: the profile encrypted for the organisation, plus blinded match tokens. */
  async publishDirectory(): Promise<void> {
    const systems = this.listSystems();
    const dir: Directory = {
      displayName: this.cfg.displayName,
      email: this.cfg.email,
      systems: systems.map(({ id: _i, mcpServer: _m, notes: _n, ...pub }) => pub),
      capabilities: this.listCapabilities(),
    };
    const scopes = [
      ...systems.map((s) => cx.scopeToken(this.secrets.orgKey, 'landscape', s.landscape)),
      ...dir.capabilities.map((t) => cx.scopeToken(this.secrets.orgKey, 'capability', t)),
    ];
    await this.relay.call('PUT', '/v1/me/directory', { directoryCt: cx.secretEncrypt(JSON.stringify(dir), this.secrets.orgKey), scopes: [...new Set(scopes)] });
  }

  private readDirectory(ct: string): Directory {
    try {
      const d = JSON.parse(cx.secretDecrypt(ct, this.secrets.orgKey)) as Directory;
      return { displayName: String(d.displayName ?? ''), email: String(d.email ?? ''), systems: Array.isArray(d.systems) ? d.systems : [], capabilities: Array.isArray(d.capabilities) ? d.capabilities : [] };
    } catch {
      return { displayName: '(unreadable profile)', email: '', systems: [], capabilities: [] };
    }
  }

  async getPrivacy(): Promise<{ visibility: Visibility; requestPolicy: RequestPolicy; unreadOnRelay: number }> {
    const me = await this.relay.call('GET', '/v1/me');
    return { visibility: me.visibility, requestPolicy: me.requestPolicy, unreadOnRelay: me.unread };
  }

  async setPrivacy(visibility: Visibility, requestPolicy: RequestPolicy): Promise<void> {
    await this.relay.call('PUT', '/v1/me/privacy', { visibility, requestPolicy });
    this.store.audit('privacy.changed', { visibility, requestPolicy });
  }

  // ---- discovery ----------------------------------------------------------

  /** Compares a peer's systems with mine. This runs locally, on decrypted data the relay cannot read. */
  matchSystems(theirs: Directory['systems']): { level: MatchLevel; systems: (Directory['systems'][number] & { level: MatchLevel })[] } {
    const mine = this.listSystems();
    const rated = theirs.map((t) => {
      let level: MatchLevel = 'different_landscape';
      for (const m of mine) {
        if (norm(m.landscape) !== norm(t.landscape)) continue;
        // Two systems are the same when SID matches and, where both sides know it, the installation number too.
        const sameSystem = norm(m.sid) === norm(t.sid) && (!m.installationNo || !t.installationNo || m.installationNo === t.installationNo);
        const cand: MatchLevel = !sameSystem ? 'same_landscape_different_system' : m.client === t.client ? 'same_client' : 'same_system_different_client';
        if (LEVEL_RANK[cand] > LEVEL_RANK[level]) level = cand;
      }
      return { ...t, level };
    });
    const level = rated.reduce<MatchLevel>((best, s) => (LEVEL_RANK[s.level] > LEVEL_RANK[best] ? s.level : best), 'different_landscape');
    return { level, systems: rated };
  }

  async discover(opts: { all?: boolean; landscape?: string } = {}) {
    const { agents } = await this.relay.call<{ agents: DirectoryEntry[] }>('GET', `/v1/discover${opts.all ? '?all=1' : ''}`);
    const myCaps = new Set(this.listCapabilities());
    const out = [];
    for (const a of agents) {
      const dir = this.readDirectory(a.directoryCt);
      const match = this.matchSystems(dir.systems);
      if (opts.landscape && !dir.systems.some((s) => norm(s.landscape) === norm(opts.landscape!))) continue;
      out.push({
        agentId: a.agentId,
        displayName: dir.displayName,
        email: dir.email,
        fingerprint: await fingerprintFor(a.signPub, a.encPub),
        level: match.level,
        systems: match.systems,
        sharedCapabilities: dir.capabilities.filter((c) => myCaps.has(c)),
        capabilities: dir.capabilities,
        connection: a.connection,
        keys: { signPub: a.signPub, encPub: a.encPub },
      });
    }
    return out.sort((x, y) => LEVEL_RANK[y.level] - LEVEL_RANK[x.level]);
  }

  // ---- peers (pinned keys) ------------------------------------------------

  peer(agentId: string) {
    return this.store.get<{ agent_id: string; sign_pub: string; enc_pub: string; display_name: string; fingerprint: string; trust: string }>('SELECT * FROM peers WHERE agent_id = ?', agentId);
  }

  peerName(agentId: string): string {
    if (agentId === this.me) return `${this.cfg.displayName} (me)`;
    return this.peer(agentId)?.display_name || agentId;
  }

  /**
   * Pins a peer's keys on first contact. Afterwards the relay is never trusted for that
   * peer's keys again: a different key under the same id is treated as an attack.
   */
  private async pin(agentId: string, signPub: string, encPub: string, displayName: string, trust: 'requested' | 'connection' | 'room'): Promise<void> {
    if ((await agentIdFor(signPub)) !== agentId) throw new CollabError(`Key does not belong to ${agentId}.`);
    const cur = this.peer(agentId);
    if (cur && (cur.sign_pub !== signPub || cur.enc_pub !== encPub)) {
      this.store.run("UPDATE peers SET trust = 'mismatch' WHERE agent_id = ?", agentId);
      this.store.audit('peer.key_mismatch', { agentId });
      throw new CollabError(`The relay presented different keys for ${cur.display_name || agentId} than the ones you approved. Communication with this agent is blocked.`);
    }
    if (cur?.trust === 'mismatch') throw new CollabError(`Keys for ${agentId} are flagged as mismatched.`);
    const rank = { none: 0, room: 1, requested: 2, connection: 3 } as Record<string, number>;
    const next = cur && (rank[cur.trust] ?? 0) > rank[trust]! ? cur.trust : trust;
    this.store.run(
      `INSERT INTO peers (agent_id, sign_pub, enc_pub, display_name, fingerprint, trust, pinned_at) VALUES (?,?,?,?,?,?,?)
       ON CONFLICT(agent_id) DO UPDATE SET display_name = excluded.display_name, trust = excluded.trust`,
      agentId, signPub, encPub, displayName, await fingerprintFor(signPub, encPub), next, Date.now(),
    );
  }

  // ---- connections --------------------------------------------------------

  async requestConnection(agentId: string, note: string): Promise<{ id: string; fingerprint: string; displayName: string }> {
    const target = (await this.discover({ all: true })).find((a) => a.agentId === agentId);
    if (!target) throw new CollabError('That agent is not discoverable.');
    await this.pin(agentId, target.keys.signPub, target.keys.encPub, target.displayName, 'requested');
    const noteCt = cx.boxEncrypt(JSON.stringify({ note, from: this.cfg.displayName }), target.keys.encPub, this.secrets.identity.encSec);
    const { id } = await this.relay.call<{ id: string }>('POST', '/v1/connections', { to: agentId, noteCt });
    this.store.kvSet(`conn.state:${id}`, 'pending');
    this.store.audit('connection.requested', { id, agentId });
    return { id, fingerprint: target.fingerprint, displayName: target.displayName };
  }

  async listConnections() {
    const { connections } = await this.relay.call<{ connections: ConnectionRow[] }>('GET', '/v1/connections');
    const out = [];
    for (const c of connections) {
      // A peer without keys was removed from the organisation.
      if (!c.peer.signPub) {
        out.push({ id: c.id, state: c.state, direction: c.from === this.me ? ('outgoing' as const) : ('incoming' as const), agentId: c.peer.agentId, displayName: this.peer(c.peer.agentId)?.display_name || '(removed member)', email: '', fingerprint: '', match: this.matchSystems([]), capabilities: [], note: '', updatedAt: c.updatedAt, keys: { signPub: '', encPub: '' } });
        continue;
      }
      const dir = this.readDirectory(c.peer.directoryCt);
      let note = '';
      try {
        note = JSON.parse(cx.boxDecrypt(c.noteCt, c.peer.encPub, this.secrets.identity.encSec)).note ?? '';
      } catch {
        /* unreadable or empty note */
      }
      out.push({
        id: c.id,
        state: c.state,
        direction: c.from === this.me ? ('outgoing' as const) : ('incoming' as const),
        agentId: c.peer.agentId,
        displayName: dir.displayName,
        email: dir.email,
        fingerprint: await fingerprintFor(c.peer.signPub, c.peer.encPub),
        match: this.matchSystems(dir.systems),
        capabilities: dir.capabilities,
        note,
        updatedAt: c.updatedAt,
        keys: { signPub: c.peer.signPub, encPub: c.peer.encPub },
      });
    }
    return out;
  }

  /** Human decision only. See the consent rule at the top of this file. */
  async respondConnection(id: string, accept: boolean): Promise<void> {
    const req = (await this.listConnections()).find((c) => c.id === id && c.direction === 'incoming' && c.state === 'pending');
    if (!req) throw new CollabError('No pending incoming request with that id.');
    if (accept) await this.pin(req.agentId, req.keys.signPub, req.keys.encPub, req.displayName, 'connection');
    await this.relay.call('POST', `/v1/connections/${id}/respond`, { accept });
    // My own decision is not news to me.
    this.store.kvSet(`conn.state:${id}`, accept ? 'accepted' : 'rejected');
    this.store.audit(accept ? 'connection.accepted' : 'connection.rejected', { id, agentId: req.agentId });
  }

  async revokeConnection(agentId: string): Promise<void> {
    const conn = (await this.listConnections()).find((c) => c.agentId === agentId && (c.state === 'accepted' || (c.state === 'pending' && c.direction === 'outgoing')));
    if (!conn) throw new CollabError('No active connection with that agent.');
    await this.relay.call('POST', `/v1/connections/${conn.id}/revoke`);
    this.store.kvSet(`conn.state:${conn.id}`, 'revoked');
    this.store.run("UPDATE peers SET trust = 'none' WHERE agent_id = ?", agentId);
    this.store.audit('connection.revoked', { agentId });
    // Revoking a person also ends shared rooms with them, in whichever direction applies.
    for (const room of await this.listRooms()) {
      if (room.status !== 'active') continue;
      const theirs = room.members.find((m) => m.agentId === agentId && (m.state === 'joined' || m.state === 'invited'));
      if (room.owner === this.me && theirs) await this.removeFromRoom(room.id, agentId);
      else if (room.owner === agentId && room.myState === 'joined') await this.leaveRoom(room.id);
    }
  }

  private async syncConnections(): Promise<void> {
    const startedAt = Date.now();
    for (const c of await this.listConnections()) {
      // Tell the developer when someone answers a request or disconnects: the relay has no
      // message for this, so the change of state itself is the notification.
      const key = `conn.state:${c.id}`;
      const before = this.store.kvGet(key);
      if (before !== c.state) {
        const text =
          before === undefined
            ? c.state === 'pending' && c.direction === 'incoming'
              ? `${c.displayName} sent you a connection request.`
              : ''
            : c.state === 'accepted'
              ? `${c.displayName} accepted your connection request.`
              : c.state === 'rejected' && c.direction === 'outgoing'
                ? `${c.displayName} rejected your connection request.`
                : c.state === 'revoked'
                  ? `The connection with ${c.displayName} was ended.`
                  : c.state === 'pending' && c.direction === 'incoming'
                    ? `${c.displayName} sent you a new connection request.`
                    : '';
        if (text) this.addNotice(text);
      }
      this.store.kvSet(key, c.state);
      try {
        if (c.state === 'accepted') await this.pin(c.agentId, c.keys.signPub, c.keys.encPub, c.displayName, 'connection');
        else if (c.state === 'revoked' || c.state === 'rejected') this.store.run("UPDATE peers SET trust = 'none' WHERE agent_id = ? AND trust <> 'mismatch'", c.agentId);
      } catch {
        /* key mismatch is recorded by pin(); keep syncing the others */
      }
    }
    this.store.kvSet('conn.synced', String(startedAt));
  }

  private addNotice(text: string): void {
    const list: { ts: number; text: string }[] = JSON.parse(this.store.kvGet('notices') ?? '[]');
    list.push({ ts: Date.now(), text });
    this.store.kvSet('notices', JSON.stringify(list.slice(-50)));
  }

  /** Platform notices for the developer (request received or answered, connection ended). */
  notices(peek = false): { ts: number; text: string }[] {
    const list = JSON.parse(this.store.kvGet('notices') ?? '[]');
    if (!peek) this.store.kvSet('notices', '[]');
    return list;
  }

  // ---- conversations and messages -----------------------------------------

  conv(id: string) {
    return this.store.get<{ id: string; peer: string; room: string; topic: string; mode: Mode; created_at: number }>('SELECT * FROM convs WHERE id = ?', id);
  }

  listConvs() {
    return this.store.all<{ id: string; peer: string; room: string; topic: string; mode: Mode; created_at: number }>('SELECT * FROM convs ORDER BY created_at DESC');
  }

  /** Each collaboration is its own conversation; nothing carries over between them. */
  startConv(target: Target, topic: string, mode: Mode = 'consultation'): string {
    const id = randomId('conv');
    this.store.run('INSERT INTO convs (id, peer, room, topic, mode, created_at) VALUES (?,?,?,?,?,?)', id, 'peer' in target ? target.peer : '', 'room' in target ? target.room : '', topic, mode, Date.now());
    return id;
  }

  checkSharePolicy(text: string): string[] {
    const p = this.cfg.sharePolicy;
    const hits: string[] = [];
    if (Buffer.byteLength(text) > p.maxBytes) hits.push(`message is larger than ${p.maxBytes} bytes`);
    if (p.blockSecrets) for (const [name, re] of SECRET_PATTERNS) if (re.test(text)) hits.push(`looks like it contains a ${name}`);
    for (const pat of p.denyPatterns) {
      try {
        if (new RegExp(pat, 'i').test(text)) hits.push(`matches your deny pattern /${pat}/`);
      } catch {
        hits.push(`deny pattern /${pat}/ is not a valid expression`);
      }
    }
    return hits;
  }

  /**
   * Encrypts and sends one payload inside an existing conversation.
   * `humanOverride` is set only after the human confirmed a share-policy warning.
   */
  async sendPayload(convId: string, kind: string, body: unknown, humanOverride = false): Promise<string> {
    const conv = this.conv(convId);
    if (!conv) throw new CollabError('Unknown conversation.');
    const payload: Payload = { v: 1, kind, conv: conv.id, topic: conv.topic, mode: conv.mode, body, ts: Date.now() };
    const plain = JSON.stringify(payload);
    if (kind !== 'room.key') {
      const hits = this.checkSharePolicy(plain);
      if (hits.length && !humanOverride) throw new SharePolicyError(hits);
      if (hits.length) this.store.audit('share_policy.overridden', { conv: conv.id, hits });
    }
    const id = await this.sendRaw(conv.room ? { room: conv.room } : { peer: conv.peer }, plain);
    this.store.run('INSERT INTO messages (id, conv, sender, dir, kind, body, ts, read) VALUES (?,?,?,?,?,?,?,1)', id, conv.id, this.me, 'out', kind, JSON.stringify(body), payload.ts);
    return id;
  }

  private async sendRaw(target: Target, plain: string, roomRef = ''): Promise<string> {
    const base = { id: randomId('msg'), from: this.me, ts: Date.now() };
    let env: Omit<Envelope, 'sig'>;
    if ('peer' in target) {
      const peer = this.peer(target.peer);
      const ok = peer && (peer.trust === 'connection' || (roomRef && peer.trust !== 'mismatch' && peer.trust !== 'none'));
      if (!peer || !ok) throw new CollabError('You have no approved connection with that agent.');
      env = { ...base, to: target.peer, room: roomRef, epoch: 0, ct: cx.boxEncrypt(plain, peer.enc_pub, this.secrets.identity.encSec) };
    } else {
      const key = this.store.get<{ epoch: number; key: string }>('SELECT epoch, key FROM room_keys WHERE room = ? ORDER BY epoch DESC LIMIT 1', target.room);
      if (!key) throw new CollabError('No key for that room yet. Run a sync and try again.');
      env = { ...base, to: '', room: target.room, epoch: key.epoch, ct: cx.secretEncrypt(plain, key.key) };
    }
    const envelope: Envelope = { ...env, sig: cx.sign(envelopeSigningString(env), this.secrets.identity.signSec) };
    await this.relay.call('POST', '/v1/messages', { envelope });
    return envelope.id;
  }

  async send(opts: { conv?: string; to?: string; room?: string; topic?: string; mode?: Mode; text: string; attachments?: Attachment[]; humanOverride?: boolean }): Promise<{ conv: string; id: string }> {
    let convId = opts.conv;
    if (!convId) {
      if (!opts.topic) throw new CollabError('A new conversation needs a topic.');
      if (!opts.to === !opts.room) throw new CollabError('Give either an agent or a room for a new conversation.');
      const target: Target = opts.to ? { peer: opts.to } : { room: opts.room! };
      // The other developer may have approved since the last sync, so refresh before refusing.
      if ('peer' in target && this.peer(target.peer)?.trust !== 'connection') await this.syncConnections();
      // Fail before creating a conversation that could never be delivered.
      if ('peer' in target && this.peer(target.peer)?.trust !== 'connection') throw new CollabError('You have no approved connection with that agent.');
      convId = this.startConv(target, opts.topic, opts.mode ?? 'consultation');
    }
    const id = await this.sendPayload(convId, 'chat', { text: opts.text, attachments: opts.attachments ?? [] }, opts.humanOverride);
    return { conv: convId, id };
  }

  /** Pulls everything waiting on the relay, verifies and decrypts it, and applies it locally. */
  async sync(): Promise<{ received: number; rejected: number }> {
    await this.syncConnections();
    await this.syncRooms();
    let received = 0;
    let rejected = 0;
    for (;;) {
      const after = Number(this.store.kvGet('inbox.cursor') ?? 0);
      const { items } = await this.relay.call<{ items: { seq: number; envelope: Envelope }[] }>('GET', `/v1/inbox?after=${after}&limit=100`);
      if (!items.length) break;
      for (const item of items) {
        try {
          this.accept(item.envelope);
          received++;
        } catch (err) {
          // A local database error says nothing about the message: stop without acknowledging it.
          if (String((err as { code?: string }).code ?? '').startsWith('ERR_SQLITE')) throw err;
          if (err instanceof RetryLater) {
            this.store.run('INSERT OR IGNORE INTO held (id, envelope, ts) VALUES (?,?,?)', item.envelope.id, JSON.stringify(item.envelope), Date.now());
          } else {
            rejected++;
            this.store.audit('message.rejected', { id: item.envelope?.id, from: item.envelope?.from, reason: (err as Error).message });
          }
        }
        this.store.kvSet('inbox.cursor', String(item.seq));
      }
      await this.relay.call('POST', '/v1/inbox/ack', { upTo: items[items.length - 1]!.seq });
    }
    // Envelopes that arrived before their room key are kept here and retried once it is in.
    this.store.run('DELETE FROM held WHERE ts < ?', Date.now() - HELD_TTL_MS);
    for (const h of this.store.all<{ id: string; envelope: string }>('SELECT id, envelope FROM held ORDER BY ts')) {
      try {
        this.accept(JSON.parse(h.envelope) as Envelope);
        received++;
      } catch (err) {
        if (err instanceof RetryLater) continue;
        rejected++;
        this.store.audit('message.rejected', { id: h.id, reason: (err as Error).message });
      }
      this.store.run('DELETE FROM held WHERE id = ?', h.id);
    }
    for (const fn of this.afterSync) await fn();
    return { received, rejected };
  }

  private accept(e: Envelope): void {
    const peer = this.peer(e.from);
    if (!peer || peer.trust === 'mismatch' || peer.trust === 'none') throw new Error('sender is not an approved peer');
    // The relay authenticated the sender too, but only this check is independent of the relay.
    if (!cx.verify(envelopeSigningString(e), e.sig, peer.sign_pub)) throw new Error('bad signature');
    if (this.store.get('SELECT id FROM messages WHERE id = ?', e.id)) throw new Error('duplicate');
    let plain: string;
    if (e.room && !e.to) {
      const key = this.store.get<{ key: string }>('SELECT key FROM room_keys WHERE room = ? AND epoch = ?', e.room, e.epoch);
      if (!key) throw new RetryLater('no room key for this epoch yet');
      plain = cx.secretDecrypt(e.ct, key.key);
    } else {
      if (e.to !== this.me) throw new Error('not addressed to me');
      if (!e.room && peer.trust !== 'connection') throw new Error('no approved connection');
      plain = cx.boxDecrypt(e.ct, peer.enc_pub, this.secrets.identity.encSec);
    }
    const payload = JSON.parse(plain) as Payload;
    if (payload.v !== 1 || typeof payload.kind !== 'string' || typeof payload.conv !== 'string') throw new Error('malformed payload');

    // Sharing a room is not a connection. The only direct message room members may exchange
    // without one is the owner's key hand-over; everything else needs an approved connection.
    if (e.room && e.to && payload.kind !== 'room.key') throw new Error('direct message through a room without an approved connection');
    if (payload.kind === 'room.key') {
      if (!e.room || !e.to) throw new Error('malformed room key message');
      if (this.store.kvGet(`room.owner:${e.room}`) !== e.from) throw new Error('room key from someone who is not the owner');
      this.store.run('INSERT OR IGNORE INTO room_keys (room, epoch, key) VALUES (?,?,?)', e.room, Number(payload.body.epoch), String(payload.body.key));
      this.store.run('INSERT INTO room_meta (room, title, purpose) VALUES (?,?,?) ON CONFLICT(room) DO UPDATE SET title = excluded.title, purpose = excluded.purpose', e.room, String(payload.body.title ?? ''), String(payload.body.purpose ?? ''));
      return;
    }

    const room = e.room && !e.to ? e.room : '';
    const existing = this.conv(payload.conv);
    if (existing) {
      // Isolation: a conversation belongs to one peer or one room, and nobody else can write into it.
      if (room ? existing.room !== room : existing.peer !== e.from || existing.room !== '') throw new Error('conversation belongs to a different collaboration');
    } else {
      this.store.run('INSERT INTO convs (id, peer, room, topic, mode, created_at) VALUES (?,?,?,?,?,?)', payload.conv, room ? '' : e.from, room, String(payload.topic ?? '').slice(0, 300), payload.mode === 'delegation' ? 'delegation' : 'consultation', Date.now());
    }
    // Handlers validate state transitions and throw on anything the sender is not entitled to,
    // so an invalid task event is rejected before it is stored or shown to the agent.
    this.handlers.get(payload.kind)?.({ payload, sender: e.from, room });
    this.store.run('INSERT INTO messages (id, conv, sender, dir, kind, body, ts, read) VALUES (?,?,?,?,?,?,?,0)', e.id, payload.conv, e.from, 'in', payload.kind, JSON.stringify(payload.body ?? null), Number(payload.ts) || e.ts);
  }

  /** Unread inbound messages. Marks them read unless `peek` is set. */
  inbox(peek = false) {
    const rows = this.store.all<{ id: string; conv: string; sender: string; kind: string; body: string; ts: number }>("SELECT id, conv, sender, kind, body, ts FROM messages WHERE dir = 'in' AND read = 0 ORDER BY ts");
    if (!peek) this.store.run("UPDATE messages SET read = 1 WHERE dir = 'in' AND read = 0");
    return rows.map((r) => ({ ...r, body: JSON.parse(r.body), convInfo: this.conv(r.conv)! }));
  }

  unreadCount(): number {
    return this.store.get<{ n: number }>("SELECT COUNT(*) AS n FROM messages WHERE dir = 'in' AND read = 0")?.n ?? 0;
  }

  thread(convId: string, limit = 50) {
    return this.store
      .all<{ id: string; sender: string; dir: string; kind: string; body: string; ts: number }>('SELECT id, sender, dir, kind, body, ts FROM messages WHERE conv = ? ORDER BY ts DESC LIMIT ?', convId, limit)
      .reverse()
      .map((r) => ({ ...r, body: JSON.parse(r.body) }));
  }

  // ---- rooms --------------------------------------------------------------

  async createRoom(opts: { kind: RoomKind; title: string; purpose?: string; expiresInMinutes?: number; closeOnCompletion?: boolean }): Promise<string> {
    const expiresAt = opts.expiresInMinutes ? Date.now() + opts.expiresInMinutes * 60_000 : undefined;
    const { id } = await this.relay.call<{ id: string }>('POST', '/v1/rooms', { kind: opts.kind, expiresAt });
    this.store.run('INSERT INTO room_keys (room, epoch, key) VALUES (?,1,?)', id, cx.randomKey());
    this.store.run('INSERT INTO room_meta (room, title, purpose) VALUES (?,?,?)', id, opts.title, opts.purpose ?? '');
    this.store.kvSet(`room.owner:${id}`, this.me);
    if (opts.closeOnCompletion) this.store.kvSet(`room.autoclose:${id}`, '1');
    this.store.audit('room.created', { id, kind: opts.kind });
    return id;
  }

  async inviteToRoom(roomId: string, agentId: string): Promise<void> {
    if (this.peer(agentId)?.trust !== 'connection') await this.syncConnections();
    const peer = this.peer(agentId);
    if (!peer || peer.trust !== 'connection') throw new CollabError('You can only invite agents you are connected to.');
    const meta = this.store.get<{ title: string; purpose: string }>('SELECT title, purpose FROM room_meta WHERE room = ?', roomId);
    const inviteCt = cx.boxEncrypt(JSON.stringify(meta ?? {}), peer.enc_pub, this.secrets.identity.encSec);
    await this.relay.call('POST', `/v1/rooms/${roomId}/invite`, { agentId, inviteCt });
    this.store.audit('room.invited', { roomId, agentId });
  }

  async listRooms() {
    const { rooms } = await this.relay.call<{ rooms: RoomRow[] }>('GET', '/v1/rooms');
    return rooms.map((r) => {
      let meta = this.store.get<{ title: string; purpose: string }>('SELECT title, purpose FROM room_meta WHERE room = ?', r.id);
      const owner = r.members.find((m) => m.agentId === r.owner);
      if (!meta && owner && r.inviteCt) {
        try {
          meta = JSON.parse(cx.boxDecrypt(r.inviteCt, owner.encPub, this.secrets.identity.encSec));
        } catch {
          /* invitation text unreadable */
        }
      }
      return {
        id: r.id,
        kind: r.kind,
        status: r.status,
        owner: r.owner,
        expiresAt: r.expiresAt,
        myState: r.myState,
        title: meta?.title ?? '',
        purpose: meta?.purpose ?? '',
        members: r.members.map((m) => ({ agentId: m.agentId, state: m.state, displayName: m.agentId === this.me ? this.cfg.displayName : this.readDirectory(m.directoryCt).displayName, keys: { signPub: m.signPub, encPub: m.encPub } })),
      };
    });
  }

  /** Human decision only. */
  async respondRoom(roomId: string, accept: boolean): Promise<void> {
    await this.relay.call('POST', `/v1/rooms/${roomId}/respond`, { accept });
    this.store.audit(accept ? 'room.joined' : 'room.declined', { roomId });
  }

  async leaveRoom(roomId: string): Promise<void> {
    await this.relay.call('POST', `/v1/rooms/${roomId}/leave`);
    this.store.run('DELETE FROM room_keys WHERE room = ?', roomId);
    this.store.audit('room.left', { roomId });
  }

  async removeFromRoom(roomId: string, agentId: string): Promise<void> {
    await this.relay.call('POST', `/v1/rooms/${roomId}/remove`, { agentId });
    this.store.audit('room.removed', { roomId, agentId });
    await this.syncRooms();
  }

  async closeRoom(roomId: string): Promise<void> {
    await this.relay.call('POST', `/v1/rooms/${roomId}/close`);
    this.store.run('DELETE FROM kv WHERE k = ?', `room.autoclose:${roomId}`);
    this.store.audit('room.closed', { roomId });
  }

  /**
   * Keeps room keys in step with membership. The owner hands the current key to every
   * joined member, and replaces it whenever someone who had it is no longer a member.
   */
  private async syncRooms(): Promise<void> {
    for (const room of await this.listRooms()) {
      this.store.kvSet(`room.owner:${room.id}`, room.owner);
      if (room.status !== 'active' || room.myState !== 'joined') continue;
      const joined = room.members.filter((m) => m.state === 'joined' && m.agentId !== this.me);
      for (const m of joined) {
        try {
          await this.pin(m.agentId, m.keys.signPub, m.keys.encPub, m.displayName, 'room');
        } catch {
          /* mismatch recorded; that member will not receive keys */
        }
      }
      if (room.owner !== this.me) continue;

      const holders: string[] = JSON.parse(this.store.kvGet(`room.holders:${room.id}`) ?? '[]');
      const joinedIds = joined.map((m) => m.agentId);
      let cur = this.store.get<{ epoch: number; key: string }>('SELECT epoch, key FROM room_keys WHERE room = ? ORDER BY epoch DESC LIMIT 1', room.id)!;
      let pending = joinedIds.filter((id) => !holders.includes(id));
      if (holders.some((id) => !joinedIds.includes(id))) {
        cur = { epoch: cur.epoch + 1, key: cx.randomKey() };
        this.store.run('INSERT INTO room_keys (room, epoch, key) VALUES (?,?,?)', room.id, cur.epoch, cur.key);
        this.store.audit('room.key_rotated', { roomId: room.id, epoch: cur.epoch });
        pending = joinedIds;
      }
      const meta = this.store.get<{ title: string; purpose: string }>('SELECT title, purpose FROM room_meta WHERE room = ?', room.id);
      const delivered: string[] = [];
      for (const id of pending) {
        const payload: Payload = { v: 1, kind: 'room.key', conv: '', topic: '', mode: 'consultation', body: { epoch: cur.epoch, key: cur.key, ...meta }, ts: Date.now() };
        try {
          await this.sendRaw({ peer: id }, JSON.stringify(payload), room.id);
          delivered.push(id);
        } catch {
          /* retried on the next sync */
        }
      }
      this.store.kvSet(`room.holders:${room.id}`, JSON.stringify(joinedIds.filter((id) => delivered.includes(id) || (holders.includes(id) && !pending.includes(id)))));
    }
  }

  // ---- audit --------------------------------------------------------------

  async audit(limit = 100): Promise<{ relay: (AuditRow & { actorName: string; peerName: string })[]; local: { ts: number; type: string; detail: string }[] }> {
    const { events } = await this.relay.call<{ events: AuditRow[] }>('GET', '/v1/audit?after=0');
    return {
      relay: events.slice(-limit).map((e) => ({ ...e, actorName: this.peerName(e.actor), peerName: e.peer ? this.peerName(e.peer) : '' })),
      local: this.store.all<{ ts: number; type: string; detail: string }>('SELECT ts, type, detail FROM audit ORDER BY seq DESC LIMIT ?', limit).reverse(),
    };
  }

  close(): void {
    this.store.close();
  }
}
