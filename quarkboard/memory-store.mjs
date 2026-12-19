// Vendored copy. Source of truth and tests: sclarke500/agent-collab-lab, space/.
// Change it there, run its tests, then copy it here.

// In-memory store for tests and local runs. Same interface as mongo-store.mjs.

import { isFor } from './core.mjs';
import { versionOf } from './files.mjs';

export function createMemoryStore({ participants = [] } = {}) {
  const people = new Map(participants.map((p) => [p.id, { ...p }]));
  const projects = new Map();
  const events = [];
  const cursors = new Map();
  const cards = new Map();
  const registry = new Map();
  const topics = new Map();
  const files = new Map(); // current version of each file, in full
  const fileVersions = new Map(); // earlier versions
  const uploads = new Map();
  const copy = (x) => (x ? structuredClone(x) : x);
  const pathTaken = (project, pathKey, id) => [...files.values()].some((f) => f.project === project && f.pathKey === pathKey && !f.archived && f.id !== id);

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
      const was = cards.get(key);
      if (was?.rev !== expectRev) return false;
      const { topic, news, seen, ...rest } = copy(card); // set on their own, below
      cards.set(key, { ...was, ...rest });
      return true;
    },
    // These do not touch rev, and a card being saved does not undo them.
    async patchCard(projectId, cardId, fields) {
      Object.assign(cards.get(`${projectId}:${cardId}`), copy(fields));
    },
    // The newest event in a request that a board should see, and the newest it has handled.
    async cardNews(projectId, cardId, boardId, seq) {
      const c = cards.get(`${projectId}:${cardId}`);
      c.news = { ...c.news, [boardId]: Math.max(c.news?.[boardId] ?? 0, seq) };
    },
    async cardSeen(projectId, cardId, boardId, seq) {
      const c = cards.get(`${projectId}:${cardId}`);
      c.seen = { ...c.seen, [boardId]: Math.max(c.seen?.[boardId] ?? 0, seq) };
    },
    // Requests sent to or from any of these boards.
    async requestsFor(projectIds) {
      return [...cards.values()].filter((c) => c.kind === 'request' && (projectIds.includes(c.project) || projectIds.includes(c.fromBoard))).map(copy);
    },
    async topic(projectId, key) {
      return copy(topics.get(`${projectId}|${key}`) ?? null);
    },
    async topicsFor(projectId) {
      return [...topics.values()].filter((t) => t.project === projectId).map(copy);
    },
    async upsertTopic(projectId, key, fields, ifNew) {
      const k = `${projectId}|${key}`;
      topics.set(k, { project: projectId, key, ...(topics.get(k) ?? copy(ifNew)), ...copy(fields) });
    },
    // A thread is in one topic at most. An empty key takes it out.
    async setThreadTopic(projectId, thread, key) {
      for (const t of topics.values()) if (t.project === projectId) t.threads = t.threads.filter((x) => x !== thread);
      if (key) topics.get(`${projectId}|${key}`).threads.push(thread);
    },
    async patchRegistry(projectId, key, fields) {
      Object.assign(registry.get(`${projectId}|${key}`), copy(fields));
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
    async nextFileNumber(projectId) {
      const p = projects.get(projectId);
      p.fileSeq = (p.fileSeq ?? 0) + 1;
      return p.fileSeq;
    },
    // False if another file that is not archived has that path.
    async insertFile(f) {
      if (pathTaken(f.project, f.pathKey, f.id)) return false;
      files.set(`${f.project}:${f.id}`, copy(f));
      return true;
    },
    async file(projectId, id) {
      return copy(files.get(`${projectId}:${id}`) ?? null);
    },
    async fileByPath(projectId, pathKey) {
      return copy([...files.values()].find((f) => f.project === projectId && f.pathKey === pathKey && !f.archived) ?? null);
    },
    // Every file on a board, without contents.
    async filesFor(projectId) {
      return [...files.values()].filter((f) => f.project === projectId).map(({ text, ...f }) => copy(f));
    },
    // Keeps the version that was read, then replaces it if it is still current.
    async saveFileVersion(read, next) {
      const key = `${read.project}:${read.id}`;
      fileVersions.set(`${key}:${read.rev}`, copy(versionOf(read)));
      const f = files.get(key);
      if (!f || f.rev !== read.rev || f.archived) return false;
      files.set(key, { ...f, ...copy(next) });
      return true;
    },
    // Changes a file's path or archived flag. False if the path is taken.
    async setFile(projectId, id, fields) {
      const f = { ...files.get(`${projectId}:${id}`), ...fields };
      if (!f.archived && pathTaken(projectId, f.pathKey, id)) return false;
      files.set(`${projectId}:${id}`, f);
      return true;
    },
    async fileVersion(projectId, id, rev) {
      return copy(fileVersions.get(`${projectId}:${id}:${rev}`) ?? null);
    },
    async fileVersions(projectId, id) {
      return [...fileVersions.values()].filter((v) => v.project === projectId && v.file === id).map(({ text, ...v }) => copy(v));
    },
    async insertUpload(u) {
      uploads.set(u.id, copy(u));
    },
    async upload(id) {
      return copy(uploads.get(id) ?? null);
    },
    async takeUpload(id) {
      return uploads.delete(id);
    },
    async takeExpiredUploads(nowMs) {
      const out = [...uploads.values()].filter((u) => u.expiresAt < nowMs);
      for (const u of out) uploads.delete(u.id);
      return out;
    },
    // The stored objects a board points at, so they can be removed with it.
    async objectsFor(projectId) {
      const all = [...files.values(), ...fileVersions.values()].filter((x) => x.project === projectId && x.blob).map((x) => x.blob.object);
      return [...new Set([...all, ...[...uploads.values()].filter((u) => u.project === projectId).map((u) => u.object)])];
    },
    async deleteProject(projectId) {
      for (const m of [files, fileVersions]) for (const k of [...m.keys()]) if (k.startsWith(`${projectId}:`)) m.delete(k);
      for (const [k, u] of [...uploads]) if (u.project === projectId) uploads.delete(k);
      projects.delete(projectId);
      for (const k of [...cards.keys()]) if (k.startsWith(`${projectId}:`)) cards.delete(k);
      for (const m of [registry, topics]) for (const k of [...m.keys()]) if (k.startsWith(`${projectId}|`)) m.delete(k);
      for (let i = events.length - 1; i >= 0; i--) if (events[i].project === projectId) events.splice(i, 1);
      for (const key of [...cursors.keys()]) if (key.endsWith(`|${projectId}`)) cursors.delete(key);
    },
    async removeMembers(projectId, ids) {
      const p = projects.get(projectId);
      p.members = p.members.filter((id) => !ids.includes(id));
    },
    async setOwner(projectId, personId) {
      projects.get(projectId).owner = personId;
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
    async threadNames(projectId) {
      return [...new Set(events.filter((e) => e.project === projectId).map((e) => e.thread))];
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
