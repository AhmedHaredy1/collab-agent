// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ahmed Haredy. Part of Collab Agent: https://github.com/AhmedHaredy1/collab-agent
// Collaborative planning and handover.
//
// The relay knows nothing about tasks. Every plan and handover event is an end-to-end
// encrypted message; each side keeps its own copy of the state and validates every
// transition it receives against who is allowed to make it.

import { createHash } from 'node:crypto';
import { randomId } from '../shared/protocol.js';
import { CollabError, type CollabService, type Incoming } from './service.js';

export type SubtaskStatus = 'planned' | 'in_progress' | 'blocked' | 'done' | 'cancelled';

export interface Subtask {
  id: string;
  title: string;
  description: string;
  /** Agent id of the Main Agent whose team owns this subtask. */
  owner: string;
  dependsOn: string[];
  /** e.g. "S4D/100". */
  systems: string[];
  /** e.g. "CLAS ZCL_SD_PRICING". */
  objects: string[];
  deliverables: string[];
  status: SubtaskStatus;
  note: string;
}

export interface PlanBody {
  title: string;
  requirements: string;
  design: string;
  subtasks: Subtask[];
}

export type HandoverStatus = 'offered' | 'accepted' | 'rejected' | 'in_progress' | 'submitted' | 'changes_requested' | 'completed' | 'result_rejected' | 'cancelled' | 'withdrawn';

export interface Handover {
  taskId: string;
  source: string;
  destination: string;
  title: string;
  description: string;
  businessRequirements: string;
  technicalContext: string;
  /** e.g. "S4D/100 (DEV)". */
  sapSystems: string[];
  /** e.g. "PROG ZSD_PRICING_UPLOAD". */
  sapObjects: string[];
  dependencies: string[];
  constraints: string[];
  deliverables: string[];
  acceptanceCriteria: string[];
  /**
   * What the source agrees the destination may do. This is a statement shown to the
   * destination's human, not something the platform can enforce on their SAP system.
   */
  grantedPermissions: string[];
  planId: string;
  subtaskId: string;
}

const TERMINAL: HandoverStatus[] = ['rejected', 'completed', 'result_rejected', 'cancelled', 'withdrawn'];
const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);
const hashOf = (body: unknown) => createHash('sha256').update(JSON.stringify(body)).digest('hex');

export class Tasks {
  constructor(private svc: CollabService) {
    const h = svc.handlers;
    h.set('plan.propose', (m) => this.onPlanPropose(m));
    h.set('plan.agree', (m) => this.onPlanAgree(m));
    h.set('plan.reject', (m) => this.onPlanReject(m));
    h.set('plan.progress', (m) => this.onPlanProgress(m));
    h.set('handover.offer', (m) => this.onOffer(m));
    svc.afterSync.push(() => this.closeFinishedRooms());
    for (const kind of ['handover.accept', 'handover.reject', 'handover.progress', 'handover.submit', 'handover.review', 'handover.cancel', 'handover.withdraw']) {
      h.set(kind, (m) => this.onHandoverEvent(kind, m));
    }
  }

  private get store() {
    return this.svc.store;
  }

  /**
   * Rooms created with closeOnCompletion end themselves: once the room has carried at
   * least one handover or agreed plan and none of them is still open, the owner closes it.
   */
  async closeFinishedRooms(): Promise<void> {
    for (const { k } of this.store.all<{ k: string }>("SELECT k FROM kv WHERE k LIKE 'room.autoclose:%'")) {
      const room = k.slice('room.autoclose:'.length);
      const tasks = this.store.all<{ status: HandoverStatus }>('SELECT t.status FROM tasks t JOIN convs c ON c.id = t.conv WHERE c.room = ?', room);
      const plans = this.store.all<{ id: string }>('SELECT p.id FROM plans p JOIN convs c ON c.id = p.conv WHERE c.room = ?', room).map((r) => this.planRow(r.id)!);
      const plansOpen = plans.some((p) => p.status === 'proposed' || (p.status === 'agreed' && p.body.subtasks.some((s) => s.status !== 'done' && s.status !== 'cancelled')));
      const work = tasks.length + plans.filter((p) => p.status === 'agreed').length;
      if (work === 0 || plansOpen || tasks.some((t) => !TERMINAL.includes(t.status))) continue;
      try {
        await this.svc.closeRoom(room);
      } catch {
        // Already closed or expired on the relay: stop tracking it.
        this.store.run('DELETE FROM kv WHERE k = ?', k);
      }
    }
  }

  // ---- plans --------------------------------------------------------------

  private normalisePlan(body: PlanBody): PlanBody {
    const subtasks: Subtask[] = (Array.isArray(body.subtasks) ? body.subtasks : []).map((s, i) => ({
      id: String(s.id || `S${i + 1}`),
      title: String(s.title ?? ''),
      description: String(s.description ?? ''),
      owner: String(s.owner ?? ''),
      dependsOn: list(s.dependsOn),
      systems: list(s.systems),
      objects: list(s.objects),
      deliverables: list(s.deliverables),
      status: 'planned',
      note: '',
    }));
    const ids = new Set(subtasks.map((s) => s.id));
    if (ids.size !== subtasks.length) throw new CollabError('Subtask ids must be unique.');
    for (const s of subtasks) {
      if (!s.title) throw new CollabError(`Subtask ${s.id} needs a title.`);
      for (const d of s.dependsOn) if (!ids.has(d)) throw new CollabError(`Subtask ${s.id} depends on unknown subtask ${d}.`);
    }
    // A dependency cycle would leave every subtask in it permanently unable to start.
    const state = new Map<string, number>();
    const visit = (id: string): void => {
      if (state.get(id) === 2) return;
      if (state.get(id) === 1) throw new CollabError(`Subtask dependencies form a cycle at ${id}.`);
      state.set(id, 1);
      for (const d of subtasks.find((s) => s.id === id)!.dependsOn) visit(d);
      state.set(id, 2);
    };
    subtasks.forEach((s) => visit(s.id));
    return { title: String(body.title ?? ''), requirements: String(body.requirements ?? ''), design: String(body.design ?? ''), subtasks };
  }

  /** Everyone who must agree before work starts: the proposer and each team that is given work. */
  private requiredAgreers(plan: PlanBody, proposedBy: string): string[] {
    return [...new Set([proposedBy, ...plan.subtasks.map((s) => s.owner).filter(Boolean)])];
  }

  private planRow(planId: string) {
    const r = this.store.get<{ id: string; conv: string; version: number; body: string; proposed_by: string; agreed_by: string; status: string; updated_at: number }>('SELECT * FROM plans WHERE id = ?', planId);
    return r ? { ...r, body: JSON.parse(r.body) as PlanBody, agreedBy: JSON.parse(r.agreed_by) as string[] } : undefined;
  }

  private savePlan(id: string, conv: string, version: number, body: PlanBody, proposedBy: string, agreedBy: string[], status: string): void {
    this.store.run(
      `INSERT INTO plans (id, conv, version, body, proposed_by, agreed_by, status, updated_at) VALUES (?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET version=excluded.version, body=excluded.body, proposed_by=excluded.proposed_by,
         agreed_by=excluded.agreed_by, status=excluded.status, updated_at=excluded.updated_at`,
      id, conv, version, JSON.stringify(body), proposedBy, JSON.stringify(agreedBy), status, Date.now(),
    );
  }

  private participants(convId: string): string[] | null {
    const conv = this.svc.conv(convId);
    if (!conv) throw new CollabError('Unknown conversation.');
    // For a room the member list lives on the relay; ownership there is checked when the owner acts.
    return conv.room ? null : [this.svc.me, conv.peer];
  }

  async proposePlan(convId: string, body: PlanBody, planId?: string, humanOverride = false) {
    const plan = this.normalisePlan(body);
    const allowed = this.participants(convId);
    for (const s of plan.subtasks) {
      if (allowed && s.owner && !allowed.includes(s.owner)) throw new CollabError(`Subtask ${s.id} is assigned to an agent that is not part of this conversation.`);
    }
    const prev = planId ? this.planRow(planId) : undefined;
    if (planId && !prev) throw new CollabError('Unknown plan.');
    if (prev && prev.conv !== convId) throw new CollabError('That plan belongs to a different conversation.');
    const id = planId ?? randomId('plan');
    const version = (prev?.version ?? 0) + 1;
    await this.svc.sendPayload(convId, 'plan.propose', { planId: id, version, plan, hash: hashOf(plan) }, humanOverride);
    const required = this.requiredAgreers(plan, this.svc.me);
    this.savePlan(id, convId, version, plan, this.svc.me, [this.svc.me], required.length === 1 ? 'agreed' : 'proposed');
    return this.getPlan(id)!;
  }

  /** Human decision only: agreeing commits this developer's team to its subtasks. */
  async agreePlan(planId: string, version: number): Promise<void> {
    const p = this.planRow(planId);
    if (!p || p.status !== 'proposed') throw new CollabError('No open proposal for that plan.');
    if (p.version !== version) throw new CollabError(`The plan is now at version ${p.version}; review that version first.`);
    await this.svc.sendPayload(p.conv, 'plan.agree', { planId, version, hash: hashOf(p.body) });
    this.recordAgreement(planId, this.svc.me);
    this.store.audit('plan.agreed', { planId, version });
  }

  async rejectPlan(planId: string, reason: string): Promise<void> {
    const p = this.planRow(planId);
    if (!p || p.status !== 'proposed') throw new CollabError('No open proposal for that plan.');
    await this.svc.sendPayload(p.conv, 'plan.reject', { planId, version: p.version, reason });
    this.store.run("UPDATE plans SET status = 'rejected', updated_at = ? WHERE id = ?", Date.now(), planId);
  }

  private recordAgreement(planId: string, who: string): void {
    const p = this.planRow(planId)!;
    const agreed = [...new Set([...p.agreedBy, who])];
    const done = this.requiredAgreers(p.body, p.proposed_by).every((a) => agreed.includes(a));
    this.savePlan(p.id, p.conv, p.version, p.body, p.proposed_by, agreed, done ? 'agreed' : 'proposed');
  }

  async updateSubtask(planId: string, subtaskId: string, status: SubtaskStatus, note = '', humanOverride = false): Promise<void> {
    const p = this.planRow(planId);
    if (!p) throw new CollabError('Unknown plan.');
    this.applyProgress(p, subtaskId, status, note, this.svc.me);
    await this.svc.sendPayload(p.conv, 'plan.progress', { planId, version: p.version, subtaskId, status, note }, humanOverride);
    this.savePlan(p.id, p.conv, p.version, p.body, p.proposed_by, p.agreedBy, p.status);
    await this.closeFinishedRooms();
  }

  /** Shared by the sender and the receiver so both enforce the same rules. */
  private applyProgress(p: NonNullable<ReturnType<Tasks['planRow']>>, subtaskId: string, status: SubtaskStatus, note: string, actor: string): void {
    if (p.status !== 'agreed') throw new CollabError('Work can only start on a plan that every team has agreed.');
    const s = p.body.subtasks.find((x) => x.id === subtaskId);
    if (!s) throw new CollabError('Unknown subtask.');
    if (s.owner !== actor) throw new CollabError('Only the owning team can update a subtask.');
    if (!['planned', 'in_progress', 'blocked', 'done', 'cancelled'].includes(status)) throw new CollabError('Invalid status.');
    if (status === 'in_progress' || status === 'done') {
      const open = s.dependsOn.filter((d) => p.body.subtasks.find((x) => x.id === d)?.status !== 'done');
      if (open.length) throw new CollabError(`Subtask ${s.id} is waiting on ${open.join(', ')}. Mark it blocked instead.`);
    }
    s.status = status;
    s.note = String(note).slice(0, 2000);
  }

  private onPlanPropose({ payload, sender }: Incoming): void {
    const { planId, version, plan, hash } = payload.body ?? {};
    const body = this.normalisePlan(plan);
    if (hashOf(body) !== hash) throw new Error('plan hash mismatch');
    const prev = this.planRow(String(planId));
    if (prev && (prev.conv !== payload.conv || Number(version) <= prev.version)) throw new Error('stale or foreign plan version');
    this.savePlan(String(planId), payload.conv, Number(version), body, sender, [sender], this.requiredAgreers(body, sender).length === 1 ? 'agreed' : 'proposed');
  }

  private onPlanAgree({ payload, sender }: Incoming): void {
    const p = this.planRow(String(payload.body?.planId));
    if (!p || p.conv !== payload.conv) throw new Error('unknown plan');
    // The hash ties the agreement to the exact text the other side saw.
    if (p.version !== Number(payload.body.version) || hashOf(p.body) !== payload.body.hash) throw new Error('agreement refers to a different plan version');
    this.recordAgreement(p.id, sender);
  }

  private onPlanReject({ payload }: Incoming): void {
    const p = this.planRow(String(payload.body?.planId));
    if (!p || p.conv !== payload.conv || p.version !== Number(payload.body.version)) throw new Error('unknown plan');
    if (p.status === 'proposed') this.store.run("UPDATE plans SET status = 'rejected', updated_at = ? WHERE id = ?", Date.now(), p.id);
  }

  private onPlanProgress({ payload, sender }: Incoming): void {
    const p = this.planRow(String(payload.body?.planId));
    if (!p || p.conv !== payload.conv || p.version !== Number(payload.body.version)) throw new Error('unknown plan');
    this.applyProgress(p, String(payload.body.subtaskId), payload.body.status, String(payload.body.note ?? ''), sender);
    this.savePlan(p.id, p.conv, p.version, p.body, p.proposed_by, p.agreedBy, p.status);
  }

  getPlan(planId: string) {
    const p = this.planRow(planId);
    if (!p) return undefined;
    const required = this.requiredAgreers(p.body, p.proposed_by);
    return {
      planId: p.id,
      conv: p.conv,
      version: p.version,
      status: p.status,
      proposedBy: this.svc.peerName(p.proposed_by),
      waitingFor: required.filter((a) => !p.agreedBy.includes(a)).map((a) => this.svc.peerName(a)),
      needsMyAgreement: p.status === 'proposed' && required.includes(this.svc.me) && !p.agreedBy.includes(this.svc.me),
      ...p.body,
      subtasks: p.body.subtasks.map((s) => ({ ...s, ownerName: s.owner ? this.svc.peerName(s.owner) : '(unassigned)', mine: s.owner === this.svc.me })),
    };
  }

  listPlans() {
    return this.store.all<{ id: string }>('SELECT id FROM plans ORDER BY updated_at DESC').map((r) => this.getPlan(r.id)!);
  }

  // ---- handovers ----------------------------------------------------------

  private taskRow(taskId: string) {
    const r = this.store.get<{ id: string; conv: string; source: string; dest: string; title: string; body: string; status: HandoverStatus; progress: string; result: string; updated_at: number }>('SELECT * FROM tasks WHERE id = ?', taskId);
    return r ? { ...r, body: JSON.parse(r.body) as Handover, progressLog: JSON.parse(r.progress) as { ts: number; by: string; kind: string; note: string; percent?: number }[] } : undefined;
  }

  private saveTask(h: Handover, conv: string, status: HandoverStatus, progress: unknown[], result: string): void {
    this.store.run(
      `INSERT INTO tasks (id, conv, plan_id, source, dest, title, body, status, progress, result, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET status=excluded.status, progress=excluded.progress, result=excluded.result, updated_at=excluded.updated_at`,
      h.taskId, conv, h.planId, h.source, h.destination, h.title, JSON.stringify(h), status, JSON.stringify(progress), result, Date.now(),
    );
  }

  private normaliseHandover(h: Partial<Handover>, source: string, destination: string, taskId: string): Handover {
    if (!h.title || !h.description) throw new CollabError('A handover needs a title and a description.');
    return {
      taskId,
      source,
      destination,
      title: String(h.title),
      description: String(h.description),
      businessRequirements: String(h.businessRequirements ?? ''),
      technicalContext: String(h.technicalContext ?? ''),
      sapSystems: list(h.sapSystems),
      sapObjects: list(h.sapObjects),
      dependencies: list(h.dependencies),
      constraints: list(h.constraints),
      deliverables: list(h.deliverables),
      acceptanceCriteria: list(h.acceptanceCriteria),
      grantedPermissions: list(h.grantedPermissions),
      planId: String(h.planId ?? ''),
      subtaskId: String(h.subtaskId ?? ''),
    };
  }

  async offerHandover(convId: string, fields: Partial<Handover> & { destination?: string }, humanOverride = false) {
    const conv = this.svc.conv(convId);
    if (!conv) throw new CollabError('Unknown conversation.');
    // Consultation conversations can never carry work orders; delegation is opted into per conversation.
    if (conv.mode !== 'delegation') throw new CollabError('This conversation is in consultation mode. Start a delegation conversation to hand work over.');
    const destination = conv.room ? String(fields.destination ?? '') : conv.peer;
    if (!destination || destination === this.svc.me) throw new CollabError('A handover needs a destination agent.');
    const h = this.normaliseHandover(fields, this.svc.me, destination, randomId('task'));
    await this.svc.sendPayload(convId, 'handover.offer', h, humanOverride);
    this.saveTask(h, convId, 'offered', [], '');
    this.store.audit('handover.offered', { taskId: h.taskId, destination });
    return this.getTask(h.taskId)!;
  }

  private onOffer({ payload, sender, room }: Incoming): void {
    if (!room && payload.body?.destination !== this.svc.me) throw new Error('handover is addressed to someone else');
    if (payload.mode !== 'delegation' || this.svc.conv(payload.conv)?.mode !== 'delegation') throw new Error('handover offered outside a delegation conversation');
    const b = payload.body ?? {};
    if (b.source !== sender) throw new Error('handover source does not match the sender');
    if (this.taskRow(String(b.taskId))) throw new Error('duplicate task id');
    const h = this.normaliseHandover(b, sender, String(b.destination), String(b.taskId));
    this.saveTask(h, payload.conv, 'offered', [], '');
  }

  private async event(taskId: string, kind: string, body: Record<string, unknown>, humanOverride = false): Promise<void> {
    const t = this.taskRow(taskId);
    if (!t) throw new CollabError('Unknown task.');
    this.transition(t, kind, { ...body, taskId }, this.svc.me);
    await this.svc.sendPayload(t.conv, kind, { ...body, taskId }, humanOverride);
    this.saveTask(t.body, t.conv, t.status, t.progressLog, t.result);
    this.store.audit(kind, { taskId });
    await this.closeFinishedRooms();
  }

  private onHandoverEvent(kind: string, { payload, sender }: Incoming): void {
    const t = this.taskRow(String(payload.body?.taskId));
    if (!t || t.conv !== payload.conv) throw new Error('unknown task');
    this.transition(t, kind, payload.body, sender);
    this.saveTask(t.body, t.conv, t.status, t.progressLog, t.result);
  }

  /** The one state machine, applied identically to my own actions and to events from peers. */
  private transition(t: NonNullable<ReturnType<Tasks['taskRow']>>, kind: string, body: any, actor: string): void {
    const isSource = actor === t.source;
    const isDest = actor === t.dest;
    const need = (ok: boolean, why: string) => {
      if (!ok) throw new CollabError(why);
    };
    const log = (note: string, percent?: number) => t.progressLog.push({ ts: Date.now(), by: actor, kind, note: String(note ?? '').slice(0, 4000), percent });
    need(!TERMINAL.includes(t.status), `This task is already ${t.status}.`);
    switch (kind) {
      case 'handover.accept':
        need(isDest && t.status === 'offered', 'Only the destination can accept an open offer.');
        t.status = 'accepted';
        log(body.note);
        break;
      case 'handover.reject':
        need(isDest && t.status === 'offered', 'Only the destination can reject an open offer.');
        t.status = 'rejected';
        log(body.reason);
        break;
      case 'handover.progress':
        need(isDest && ['accepted', 'in_progress', 'changes_requested'].includes(t.status), 'Only the destination can report progress on an accepted task.');
        t.status = 'in_progress';
        log(body.note, typeof body.percent === 'number' ? Math.max(0, Math.min(100, body.percent)) : undefined);
        break;
      case 'handover.submit':
        need(isDest && ['accepted', 'in_progress', 'changes_requested'].includes(t.status), 'Only the destination can submit an accepted task.');
        t.status = 'submitted';
        t.result = JSON.stringify({ summary: String(body.summary ?? ''), artifacts: Array.isArray(body.artifacts) ? body.artifacts : [] });
        log('submitted for review', 100);
        break;
      case 'handover.review':
        need(isSource && t.status === 'submitted', 'Only the source can review a submitted task.');
        need(['accept', 'changes', 'reject'].includes(body.verdict), 'Verdict must be accept, changes or reject.');
        t.status = body.verdict === 'accept' ? 'completed' : body.verdict === 'changes' ? 'changes_requested' : 'result_rejected';
        log(`${body.verdict}: ${body.comments ?? ''}`);
        break;
      case 'handover.cancel':
        need(isSource, 'Only the source can cancel a task.');
        t.status = 'cancelled';
        log(body.reason);
        break;
      case 'handover.withdraw':
        need(isDest && t.status !== 'offered', 'Only the destination can hand an accepted task back.');
        t.status = 'withdrawn';
        log(body.reason);
        break;
      default:
        throw new CollabError('Unknown task event.');
    }
  }

  /** Human decision only: accepting makes this developer's team responsible for the work. */
  respondHandover(taskId: string, accept: boolean, note = '') {
    return this.event(taskId, accept ? 'handover.accept' : 'handover.reject', accept ? { note } : { reason: note });
  }
  reportProgress(taskId: string, note: string, percent?: number, humanOverride = false) {
    return this.event(taskId, 'handover.progress', { note, percent }, humanOverride);
  }
  submitResult(taskId: string, summary: string, artifacts: { name: string; content: string }[] = [], humanOverride = false) {
    return this.event(taskId, 'handover.submit', { summary, artifacts }, humanOverride);
  }
  review(taskId: string, verdict: 'accept' | 'changes' | 'reject', comments: string, humanOverride = false) {
    return this.event(taskId, 'handover.review', { verdict, comments }, humanOverride);
  }
  cancel(taskId: string, reason: string) {
    const t = this.taskRow(taskId);
    if (!t) throw new CollabError('Unknown task.');
    return this.event(taskId, t.source === this.svc.me ? 'handover.cancel' : 'handover.withdraw', { reason });
  }

  getTask(taskId: string) {
    const t = this.taskRow(taskId);
    if (!t) return undefined;
    const role = t.source === this.svc.me ? 'delegated_by_me' : t.dest === this.svc.me ? 'received_by_me' : 'observer';
    return {
      ...t.body,
      conv: t.conv,
      status: t.status,
      role,
      sourceName: this.svc.peerName(t.source),
      destinationName: this.svc.peerName(t.dest),
      responsible: ['offered', 'rejected', 'cancelled', 'withdrawn'].includes(t.status) ? this.svc.peerName(t.source) : this.svc.peerName(t.dest),
      needsMyApproval: t.status === 'offered' && t.dest === this.svc.me,
      needsMyReview: t.status === 'submitted' && t.source === this.svc.me,
      progress: t.progressLog.map((p) => ({ ...p, by: this.svc.peerName(p.by) })),
      result: t.result ? JSON.parse(t.result) : null,
      updatedAt: t.updated_at,
    };
  }

  listTasks(filter: { role?: 'delegated' | 'received' | 'all'; open?: boolean } = {}) {
    return this.store
      .all<{ id: string }>('SELECT id FROM tasks ORDER BY updated_at DESC')
      .map((r) => this.getTask(r.id)!)
      .filter((t) => (filter.role === 'delegated' ? t.role === 'delegated_by_me' : filter.role === 'received' ? t.role === 'received_by_me' : true))
      .filter((t) => (filter.open ? !TERMINAL.includes(t.status) : true));
  }
}
