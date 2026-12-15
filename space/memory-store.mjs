// Vendored copy. Source of truth and tests: sclarke500/agent-collab-lab, space/.
// Change it there, run its tests, then copy it here.

// In-memory store for tests and local runs. Same interface as mongo-store.mjs.

import { isFor } from './core.mjs';

export function createMemoryStore({ participants = [] } = {}) {
  const people = new Map(participants.map((p) => [p.id, { ...p }]));
  const projects = new Map();
  const events = [];
  const cursors = new Map();
  const copy = (x) => (x ? structuredClone(x) : x);

  return {
    async participantByTokenHash(hash) {
      return copy([...people.values()].find((p) => p.tokenHash === hash) ?? null);
    },
    async participantsByIds(ids) {
      return ids.map((id) => people.get(id)).filter(Boolean).map(copy);
    },
    async upsertParticipant(p) {
      people.set(p.id, { ...p });
    },
    async insertProject(p) {
      projects.set(p.id, copy(p));
    },
    async project(id) {
      return copy(projects.get(id) ?? null);
    },
    async projectsFor(participantId) {
      return [...projects.values()].filter((p) => p.members.includes(participantId)).map(copy);
    },
    async nextSeq(projectId) {
      const p = projects.get(projectId);
      p.seq += 1;
      return p.seq;
    },
    async insertEvent(ev) {
      events.push(copy(ev));
    },
    async eventsAfter(projectId, seq, limit) {
      return events
        .filter((e) => e.project === projectId && e.seq > seq)
        .sort((a, b) => a.seq - b.seq)
        .slice(0, limit)
        .map(copy);
    },
    async threadEventsSince(projectId, thread, sinceMs) {
      return events
        .filter((e) => e.project === projectId && e.thread === thread && e.at >= sinceMs)
        .sort((a, b) => a.seq - b.seq)
        .map(copy);
    },
    async latestSeqFor(projectId, participantId) {
      const seqs = events.filter((e) => e.project === projectId && isFor(e, participantId)).map((e) => e.seq);
      return seqs.length ? Math.max(...seqs) : null;
    },
    async countFor(projectId, participantId, afterSeq) {
      return events.filter((e) => e.project === projectId && e.seq > afterSeq && isFor(e, participantId)).length;
    },
    async getCursor(participantId, projectId) {
      return cursors.get(`${participantId}|${projectId}`) ?? null;
    },
    async setCursorForward(participantId, projectId, seq) {
      const key = `${participantId}|${projectId}`;
      const next = Math.max(cursors.get(key) ?? 0, seq);
      cursors.set(key, next);
      return next;
    },
  };
}
