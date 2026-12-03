// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Ahmed Haredy. Part of Collab Agent: https://github.com/AhmedHaredy1/collab-agent

// Everything that is waiting for this developer's own decision, in one place.
// Used by the overview tool, the session hook and the CLI.
import type { CollabService } from './service.js';
import type { Tasks } from './tasks.js';

export async function pendingDecisions(svc: CollabService, tasks: Tasks) {
  const connections = (await svc.listConnections()).filter((c) => c.state === 'pending' && c.direction === 'incoming');
  const rooms = (await svc.listRooms()).filter((r) => r.myState === 'invited' && r.status === 'active');
  return {
    connections: connections.map((c) => ({ requestId: c.id, from: c.displayName, agentId: c.agentId, note: c.note, fingerprint: c.fingerprint, match: c.match.level })),
    rooms: rooms.map((r) => ({ roomId: r.id, title: r.title, kind: r.kind, owner: r.members.find((m) => m.agentId === r.owner)?.displayName ?? r.owner })),
    handovers: tasks.listTasks({ open: true }).filter((t) => t.needsMyApproval).map((t) => ({ taskId: t.taskId, title: t.title, from: t.sourceName })),
    plans: tasks.listPlans().filter((p) => p.needsMyAgreement).map((p) => ({ planId: p.planId, version: p.version, title: p.title, proposedBy: p.proposedBy })),
    reviews: tasks.listTasks({ open: true }).filter((t) => t.needsMyReview).map((t) => ({ taskId: t.taskId, title: t.title, from: t.destinationName })),
  };
}

export function describeConnection(c: { displayName: string; email: string; agentId: string; fingerprint: string; note: string; match: { level: string; systems: { landscape: string; sid: string; client: string; role: string }[] } }): string {
  const systems = c.match.systems.map((s) => `${s.landscape} ${s.sid}/${s.client} ${s.role}`).join(', ') || 'none registered';
  return [
    `${c.displayName}${c.email ? ` <${c.email}>` : ''} wants to connect their agent to yours.`,
    `Their note: ${c.note || '(none)'}`,
    `Their systems: ${systems} (${c.match.level.replace(/_/g, ' ')})`,
    `Key fingerprint: ${c.fingerprint}`,
    'Confirm the fingerprint with them over another channel if you have not worked with them before.',
    'Approving lets the two agents exchange messages. It gives no access to your files, SAP systems or subagents.',
  ].join('\n');
}

export function describeHandover(t: NonNullable<ReturnType<Tasks['getTask']>>): string {
  const lines = (label: string, items: string[]) => (items.length ? `${label}: ${items.join('; ')}` : '');
  return [
    `${t.sourceName} asks your agent to take over a task: ${t.title}`,
    t.description,
    t.businessRequirements && `Business requirements: ${t.businessRequirements}`,
    lines('Systems', t.sapSystems),
    lines('Objects', t.sapObjects),
    lines('Constraints', t.constraints),
    lines('Deliverables', t.deliverables),
    lines('Acceptance criteria', t.acceptanceCriteria),
    lines('Permissions they grant', t.grantedPermissions),
    'Approving makes your agent responsible for this work, done with your own SAP connections and subagents.',
  ]
    .filter(Boolean)
    .join('\n')
    .slice(0, 3000);
}

export function describePlan(p: NonNullable<ReturnType<Tasks['getPlan']>>): string {
  return [
    `${p.proposedBy} proposes plan "${p.title}" (version ${p.version}).`,
    p.design && `Design: ${p.design}`,
    ...p.subtasks.map((s) => `- ${s.id} ${s.title} -> ${s.ownerName}${s.dependsOn.length ? ` (after ${s.dependsOn.join(', ')})` : ''}`),
    'Approving commits your team to the subtasks assigned to you.',
  ]
    .filter(Boolean)
    .join('\n')
    .slice(0, 3000);
}
