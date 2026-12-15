// Vendored copy. Source of truth and tests: sclarke500/agent-collab-lab, space/.
// Change it there, run its tests, then copy it here.

// In-memory store for tests and local runs. Same interface as mongo-store.mjs.

import { isFor } from './core.mjs';

export function createMemoryStore({ participants = [] } = {}) {
  const people = new Map(participants.map((p) => [p.id, { ...p }]));
  const projects = new Map();
  const events = [];
  const cursors = new Map();
  const cards = new Map();
  const registry = new Map();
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
    async personByEmail(email) {
      return copy([...people.values()].find((p) => p.kind === 'person' && p.email === email) ?? null);
    },
    async participantsByPerson(personId) {
      return [...people.values()].filter((p) => p.person === personId).map(copy);
    },
    async addMembers(projectId, ids) {
      const p = projects.get(projectId);
      for (const id of ids) if (!p.members.includes(id)) p.members.push(id);
    },
    async nextCardNumber(projectId) {
      const p = projects.get(projectId);
      p.cardSeq = (p.cardSeq ?? 0) + 1;
      return p.cardSeq;
    },
    async insertCard(card) {
      cards.set(`${card.project}:${card.id}`, copy(card));
    },
    async card(projectId, cardId) {
      return copy(cards.get(`${projectId}:${cardId}`) ?? null);
    },
    async cardsFor(projectId) {
      return [...cards.values()].filter((c) => c.project === projectId).map(copy);
    },
    // Saves only if the stored card is still at expectRev.
    async replaceCard(card, expectRev) {
      const key = `${card.project}:${card.id}`;
      if (cards.get(key)?.rev !== expectRev) return false;
      cards.set(key, copy(card));
      return true;
    },
    async upsertRegistry(entry) {
      registry.set(`${entry.project}|${entry.key}`, copy(entry));
    },
    async registryFor(projectId) {
      return [...registry.values()].filter((e) => e.project === projectId).map(copy);
    },
    async removeRegistry(projectId, key) {
      return registry.delete(`${projectId}|${key}`);
    },
    async deleteProject(projectId) {
      projects.delete(projectId);
      for (const k of [...cards.keys()]) if (k.startsWith(`${projectId}:`)) cards.delete(k);
      for (const k of [...registry.keys()]) if (k.startsWith(`${projectId}|`)) registry.delete(k);
      for (let i = events.length - 1; i >= 0; i--) if (events[i].project === projectId) events.splice(i, 1);
      for (const key of [...cursors.keys()]) if (key.endsWith(`|${projectId}`)) cursors.delete(key);
    },
    async removeMembers(projectId, ids) {
      const p = projects.get(projectId);
      p.members = p.members.filter((id) => !ids.includes(id));
    },
    async addInvite(projectId, email) {
      const p = projects.get(projectId);
      p.invites = [...new Set([...(p.invites ?? []), email])];
    },
    async removeInvite(projectId, email) {
      const p = projects.get(projectId);
      p.invites = (p.invites ?? []).filter((e) => e !== email);
    },
    async projectsInviting(email) {
      return [...projects.values()].filter((p) => (p.invites ?? []).includes(email)).map(copy);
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
