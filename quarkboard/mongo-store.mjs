// Vendored copy. Source of truth and tests: sclarke500/agent-collab-lab, space/.
// Change it there, run its tests, then copy it here.

// MongoDB (Atlas) store. Takes a connected `db` handle from the mongodb driver,
// so this file needs no packages. Same interface as memory-store.mjs.
//
// Collections: participants, projects, events (append-only), cursors, cards,
// registry, topics, files (each with its current version), file_versions (earlier
// versions), uploads (started, not finished).

import { versionOf } from './files.mjs';

const isDuplicate = (err) => err?.code === 11000;

export async function createMongoStore(db) {
  const participants = db.collection('participants');
  const projects = db.collection('projects');
  const events = db.collection('events');
  const cursors = db.collection('cursors');
  const cards = db.collection('cards');
  const registry = db.collection('registry');
  const topics = db.collection('topics');
  const files = db.collection('files');
  const fileVersions = db.collection('file_versions');
  const uploads = db.collection('uploads');

  await participants.createIndex({ tokenHash: 1 }, { unique: true, sparse: true });
  await projects.createIndex({ members: 1 });
  await projects.createIndex({ invites: 1 });
  await participants.createIndex({ person: 1 });
  await participants.createIndex({ email: 1 }, { sparse: true });
  await events.createIndex({ project: 1, seq: 1 }, { unique: true });
  await events.createIndex({ project: 1, thread: 1, at: 1 });
  await cursors.createIndex({ project: 1 });
  await cards.createIndex({ project: 1 });
  await cards.createIndex({ fromBoard: 1 }, { sparse: true });
  await topics.createIndex({ project: 1 });
  await registry.createIndex({ project: 1 });
  await files.createIndex({ project: 1 });
  // One file per path on a board, not counting archived ones.
  await files.createIndex({ project: 1, pathKey: 1 }, { unique: true, partialFilterExpression: { archived: false } });
  await fileVersions.createIndex({ project: 1, file: 1, rev: 1 }, { unique: true });
  await uploads.createIndex({ expiresAt: 1 });
  await uploads.createIndex({ project: 1 });

  const person = (d) =>
    d ? { id: d._id, person: d.person, kind: d.kind, name: d.name, email: d.email, tokenHash: d.tokenHash } : null;
  const project = (d) => (d ? { id: d._id, title: d.title, members: d.members, seq: d.seq, invites: d.invites ?? [], owner: d.owner ?? null, createdBy: d.createdBy ?? null } : null);
  const bare = (d) => {
    if (!d) return null;
    const { _id, ...rest } = d;
    return rest;
  };
  const event = ({ _id, ...rest }) => ({ id: _id, ...rest });
  // Addressed to them, or addressed to nobody and written by someone else.
  const forFilter = (id) => ({ $or: [{ to: id }, { to: { $size: 0 }, author: { $ne: id } }] });

  return {
    async participantByTokenHash(hash) {
      return person(await participants.findOne({ tokenHash: hash }));
    },
    async participantsByIds(ids) {
      return (await participants.find({ _id: { $in: ids } }).toArray()).map(person);
    },
    async upsertParticipant({ id, ...rest }) {
      await participants.updateOne({ _id: id }, { $set: rest }, { upsert: true });
    },
    async personByEmail(email) {
      return person(await participants.findOne({ kind: 'person', email }));
    },
    async participantsByPerson(personId) {
      // An agent the person has disconnected is no longer part of their circle.
      return (await participants.find({ person: personId, disconnectedAt: { $exists: false } }).toArray()).map(person);
    },
    async addMembers(projectId, ids) {
      await projects.updateOne({ _id: projectId }, { $addToSet: { members: { $each: ids } } });
    },
    async nextCardNumber(projectId) {
      const r = await projects.findOneAndUpdate({ _id: projectId }, { $inc: { cardSeq: 1 } }, { returnDocument: 'after' });
      const doc = r && typeof r.cardSeq === 'number' ? r : r?.value;
      return doc.cardSeq;
    },
    async insertCard(card) {
      await cards.insertOne({ _id: `${card.project}:${card.id}`, ...card });
    },
    async card(projectId, cardId) {
      const d = await cards.findOne({ _id: `${projectId}:${cardId}` });
      if (!d) return null;
      const { _id, ...card } = d;
      return card;
    },
    async cardsFor(projectId) {
      return (await cards.find({ project: projectId }).toArray()).map(({ _id, ...card }) => card);
    },
    // Saves only if the stored card is still at expectRev.
    async replaceCard(card, expectRev) {
      const { topic, news, seen, ...rest } = card; // set on their own, below
      const r = await cards.updateOne({ _id: `${card.project}:${card.id}`, rev: expectRev }, { $set: rest });
      return r.matchedCount === 1;
    },
    // These do not touch rev, and a card being saved does not undo them.
    async patchCard(projectId, cardId, fields) {
      await cards.updateOne({ _id: `${projectId}:${cardId}` }, { $set: fields });
    },
    // The newest event in a request that a board should see, and the newest it has handled.
    async cardNews(projectId, cardId, boardId, seq) {
      await cards.updateOne({ _id: `${projectId}:${cardId}` }, { $max: { [`news.${boardId}`]: seq } });
    },
    async cardSeen(projectId, cardId, boardId, seq) {
      await cards.updateOne({ _id: `${projectId}:${cardId}` }, { $max: { [`seen.${boardId}`]: seq } });
    },
    // Requests sent to or from any of these boards.
    async requestsFor(projectIds) {
      return (await cards.find({ kind: 'request', $or: [{ project: { $in: projectIds } }, { fromBoard: { $in: projectIds } }] }).toArray()).map(bare);
    },
    async topic(projectId, key) {
      return bare(await topics.findOne({ _id: `${projectId}|${key}` }));
    },
    async topicsFor(projectId) {
      return (await topics.find({ project: projectId }).toArray()).map(bare);
    },
    async upsertTopic(projectId, key, fields, ifNew) {
      await topics.updateOne({ _id: `${projectId}|${key}` }, { $set: { project: projectId, key, ...fields }, $setOnInsert: ifNew }, { upsert: true });
    },
    // A thread is in one topic at most. An empty key takes it out.
    async setThreadTopic(projectId, thread, key) {
      await topics.updateMany({ project: projectId, threads: thread, key: { $ne: key } }, { $pull: { threads: thread } });
      if (key) await topics.updateOne({ _id: `${projectId}|${key}` }, { $addToSet: { threads: thread } });
    },
    async patchRegistry(projectId, key, fields) {
      await registry.updateOne({ _id: `${projectId}|${key}` }, { $set: fields });
    },
    async upsertRegistry(entry) {
      await registry.replaceOne({ _id: `${entry.project}|${entry.key}` }, entry, { upsert: true });
    },
    async registryFor(projectId) {
      return (await registry.find({ project: projectId }).toArray()).map(({ _id, ...e }) => e);
    },
    async removeRegistry(projectId, key) {
      return (await registry.deleteOne({ _id: `${projectId}|${key}` })).deletedCount === 1;
    },
    async nextFileNumber(projectId) {
      const r = await projects.findOneAndUpdate({ _id: projectId }, { $inc: { fileSeq: 1 } }, { returnDocument: 'after' });
      const doc = r && typeof r.fileSeq === 'number' ? r : r?.value;
      return doc.fileSeq;
    },
    // False if another file that is not archived has that path.
    async insertFile(f) {
      try {
        await files.insertOne({ _id: `${f.project}:${f.id}`, ...f });
        return true;
      } catch (err) {
        if (isDuplicate(err)) return false;
        throw err;
      }
    },
    async file(projectId, id) {
      return bare(await files.findOne({ _id: `${projectId}:${id}` }));
    },
    async fileByPath(projectId, pathKey) {
      return bare(await files.findOne({ project: projectId, pathKey, archived: false }));
    },
    // Every file on a board, without contents.
    async filesFor(projectId) {
      return (await files.find({ project: projectId }).project({ text: 0 }).toArray()).map(bare);
    },
    // Keeps the version that was read, then replaces it if it is still current.
    // A version never changes once written, so writing it twice is harmless.
    async saveFileVersion(read, next) {
      const v = versionOf(read);
      await fileVersions.updateOne({ _id: `${read.project}:${read.id}:${read.rev}` }, { $setOnInsert: v }, { upsert: true }).catch((err) => {
        if (!isDuplicate(err)) throw err; // two savers wrote the same version at once
      });
      const r = await files.updateOne({ _id: `${read.project}:${read.id}`, rev: read.rev, archived: false }, { $set: next });
      return r.matchedCount === 1;
    },
    // Changes a file's path or archived flag. False if the path is taken.
    async setFile(projectId, id, fields) {
      try {
        await files.updateOne({ _id: `${projectId}:${id}` }, { $set: fields });
        return true;
      } catch (err) {
        if (isDuplicate(err)) return false;
        throw err;
      }
    },
    async fileVersion(projectId, id, rev) {
      return bare(await fileVersions.findOne({ _id: `${projectId}:${id}:${rev}` }));
    },
    async fileVersions(projectId, id) {
      return (await fileVersions.find({ project: projectId, file: id }).project({ text: 0 }).toArray()).map(bare);
    },
    async insertUpload(u) {
      await uploads.insertOne({ _id: u.id, ...u });
    },
    async upload(id) {
      return bare(await uploads.findOne({ _id: id }));
    },
    async takeUpload(id) {
      return (await uploads.deleteOne({ _id: id })).deletedCount === 1;
    },
    async takeExpiredUploads(nowMs) {
      const out = [];
      for (const u of await uploads.find({ expiresAt: { $lt: nowMs } }).limit(50).toArray()) {
        if ((await uploads.deleteOne({ _id: u._id })).deletedCount === 1) out.push(bare(u));
      }
      return out;
    },
    // The stored objects a board points at, so they can be removed with it.
    async objectsFor(projectId) {
      const [a, b, c] = await Promise.all([
        files.distinct('blob.object', { project: projectId }),
        fileVersions.distinct('blob.object', { project: projectId }),
        uploads.distinct('object', { project: projectId }),
      ]);
      return [...new Set([...a, ...b, ...c])];
    },
    async deleteProject(projectId) {
      await projects.deleteOne({ _id: projectId });
      await cards.deleteMany({ project: projectId });
      await registry.deleteMany({ project: projectId });
      await topics.deleteMany({ project: projectId });
      await files.deleteMany({ project: projectId });
      await fileVersions.deleteMany({ project: projectId });
      await uploads.deleteMany({ project: projectId });
      await events.deleteMany({ project: projectId });
      // Older cursors carry the project only in their id ("<participant>|<project>").
      const tail = new RegExp(`\\|${projectId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
      await cursors.deleteMany({ $or: [{ project: projectId }, { _id: tail }] });
    },
    async removeMembers(projectId, ids) {
      await projects.updateOne({ _id: projectId }, { $pull: { members: { $in: ids } } });
    },
    async setOwner(projectId, personId) {
      await projects.updateOne({ _id: projectId }, { $set: { owner: personId } });
    },
    async addInvite(projectId, email) {
      await projects.updateOne({ _id: projectId }, { $addToSet: { invites: email } });
    },
    async removeInvite(projectId, email) {
      await projects.updateOne({ _id: projectId }, { $pull: { invites: email } });
    },
    async projectsInviting(email) {
      return (await projects.find({ invites: email }).toArray()).map(project);
    },
    async insertProject({ id, ...rest }) {
      await projects.insertOne({ _id: id, ...rest });
    },
    async project(id) {
      return project(await projects.findOne({ _id: id }));
    },
    async projectsFor(participantId) {
      return (await projects.find({ members: participantId }).toArray()).map(project);
    },
    async nextSeq(projectId) {
      const r = await projects.findOneAndUpdate({ _id: projectId }, { $inc: { seq: 1 } }, { returnDocument: 'after' });
      const doc = r && typeof r.seq === 'number' ? r : r?.value; // driver v6 returns the document, v5 wraps it
      return doc.seq;
    },
    async insertEvent({ id, ...rest }) {
      await events.insertOne({ _id: id, ...rest });
    },
    async eventsAfter(projectId, seq, limit) {
      return (await events.find({ project: projectId, seq: { $gt: seq } }).sort({ seq: 1 }).limit(limit).toArray()).map(event);
    },
    async threadEventsSince(projectId, thread, sinceMs) {
      return (await events.find({ project: projectId, thread, at: { $gte: sinceMs } }).sort({ seq: 1 }).toArray()).map(event);
    },
    async threadNames(projectId) {
      return events.distinct('thread', { project: projectId });
    },
    async latestSeqFor(projectId, participantId) {
      const [d] = await events
        .find({ project: projectId, ...forFilter(participantId) })
        .sort({ seq: -1 })
        .limit(1)
        .project({ seq: 1 })
        .toArray();
      return d ? d.seq : null;
    },
    async countFor(projectId, participantId, afterSeq) {
      return events.countDocuments({ project: projectId, seq: { $gt: afterSeq }, ...forFilter(participantId) });
    },
    async getCursor(participantId, projectId) {
      const d = await cursors.findOne({ _id: `${participantId}|${projectId}` });
      return d ? d.seq : null;
    },
    async setCursorForward(participantId, projectId, seq) {
      const _id = `${participantId}|${projectId}`;
      await cursors.updateOne({ _id }, { $max: { seq }, $set: { project: projectId } }, { upsert: true });
      return (await cursors.findOne({ _id })).seq;
    },
  };
}
