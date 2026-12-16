// Vendored copy. Source of truth and tests: sclarke500/agent-collab-lab, space/.
// Change it there, run its tests, then copy it here.

// Files on a board: the rules. Storage is injected, as in core.mjs.
//
// Text is kept in the database, always. PDFs, images and Office files are kept
// in an object store ("blobs"), and the database records where each one is.
// Every save makes a new version and no version is ever dropped.
//
// The file record itself holds the current version. Saving first copies that
// version into the history, then replaces it in one step that only succeeds if
// the file is still at the rev that was read. So two saves at once cannot both
// win, and a crash part way through leaves a file that is still whole.

import { randomBytes } from 'node:crypto';

export const FILE_LIMITS = {
  maxPathChars: 200,
  maxTextChars: 200_000,
  maxReadChars: 50_000, // one get_file reply
  maxUploadBytes: 25 * 1024 * 1024,
  uploadLinkSeconds: 15 * 60,
  uploadRecordMs: 60 * 60 * 1000,
};

// What can be uploaded, and the endings each type may have.
export const UPLOAD_TYPES = {
  'application/pdf': ['pdf'],
  'image/png': ['png'],
  'image/jpeg': ['jpg', 'jpeg'],
  'image/webp': ['webp'],
  'image/svg+xml': ['svg'],
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['docx'],
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['xlsx'],
  'application/zip': ['zip'],
};
// Endings that never hold text. (An SVG is text, so it may be saved either way.)
const NOT_TEXT = new Set(['pdf', 'png', 'jpg', 'jpeg', 'webp', 'gif', 'docx', 'xlsx', 'pptx', 'zip']);

// The record kept for a version once a newer one replaces it.
export function versionOf(f) {
  const { project, id, rev, size, by, onBehalfOf, at, note, text, blob, contentType } = f;
  return { project, file: id, rev, size, by, onBehalfOf, at, note, ...(text !== undefined ? { text } : {}), ...(blob ? { blob, contentType } : {}) };
}

const extOf = (path) => /\.([a-z0-9]+)$/i.exec(path)?.[1].toLowerCase() ?? '';
const iso = (ms) => new Date(ms).toISOString();

export function createFiles({ store, blobs = null, now, memberProject, refuseSecrets, SpaceError, addEvent, limits = {} }) {
  const lim = { ...FILE_LIMITS, ...limits };
  const fail = (code, message) => { throw new SpaceError(code, message); };
  const fileThread = (id) => `file-${id}`;
  const isId = (s) => /^f\d+$/.test(s);

  function cleanPath(path) {
    const s = String(path ?? '').trim();
    if (!s || s.length > lim.maxPathChars) fail('bad_path', `A path is 1 to ${lim.maxPathChars} characters, such as specs/interest-sheet.md.`);
    // Characters that some systems cannot store would break an export.
    if (/[\u0000-\u001f\u007f\\:*?"<>|]/.test(s)) fail('bad_path', 'A path cannot contain control characters or any of \\ : * ? " < > |');
    for (const part of s.split('/')) {
      if (!part) fail('bad_path', 'A path has no slash at the start or end, and no empty folder names.');
      if (/^\.+$/.test(part) || part !== part.trim() || part.endsWith('.')) fail('bad_path', `"${part}" is not a usable file or folder name.`);
    }
    if (isId(s)) fail('bad_path', `"${s}" looks like a file id. Use a name with an ending, such as ${s}.md.`);
    refuseSecrets(s);
    return s;
  }
  const keyOf = (path) => path.toLowerCase(); // two paths that differ only in case are the same file

  function cleanNote(note) {
    const s = String(note ?? '').trim();
    if (s.length > 500) fail('too_long', 'A note is at most 500 characters.');
    refuseSecrets(s);
    return s;
  }

  function cleanText(content) {
    const s = String(content ?? '');
    if (s.length > lim.maxTextChars) fail('too_long', `A text file is at most ${lim.maxTextChars} characters; this is ${s.length}. Split it up.`);
    if (s.includes('\u0000')) fail('not_text', 'That is not text. Use start_upload for PDFs, images and Office files.');
    refuseSecrets(s);
    return s;
  }

  const needBlobs = () => blobs ?? fail('uploads_off', 'Uploads are not set up on this service yet. Text files work; use save_file.');

  const summary = (f) => ({
    id: f.id, path: f.path, kind: f.kind, ...(f.kind === 'upload' ? { content_type: f.contentType } : {}),
    size: f.size, rev: f.rev, updated_at: iso(f.updatedAt), updated_by: f.updatedBy, ...(f.topic ? { topic: f.topic } : {}), ...(f.archived ? { archived: true } : {}),
  });
  const versionOut = (v) => ({ rev: v.rev, size: v.size, by: v.by, on_behalf_of: v.onBehalfOf, at: iso(v.at), ...(v.note ? { note: v.note } : {}) });

  // `file` is an id, or the path of a file that is not archived.
  async function memberFile(me, project, file) {
    const p = await memberProject(me, project);
    const s = String(file ?? '').trim();
    const f = isId(s.toLowerCase()) ? await store.file(p.id, s.toLowerCase()) : await store.fileByPath(p.id, keyOf(s));
    if (!f) fail('no_such_file', `No file "${s}" on that board. Call list_files.`);
    return { p, f };
  }
  const refuseArchived = (f) => f.archived && fail('archived', `File ${f.id} is archived. Call restore_file first.`);

  function checkRev(f, rev) {
    if (rev == null) fail('rev_needed', `${f.path} exists already, at rev ${f.rev}. Read it with get_file and pass the rev you read.`);
    if (Number(rev) !== f.rev) fail('stale_file', `Not saved. ${f.path} is at rev ${f.rev}, you read rev ${rev}. Read it again, or see diff_file from ${rev}.`);
  }

  const tell = (me, p, f, text, note) => addEvent(me, p, { kind: 'file', thread: fileThread(f.id), body: `${text}${note ? ` ${note}` : ''}` });

  // content: { size, text } or { size, blob, contentType }
  async function create(me, p, path, kind, content, note) {
    const t = now();
    const f = {
      id: `f${await store.nextFileNumber(p.id)}`, project: p.id, path, pathKey: keyOf(path), kind, archived: false,
      rev: 1, ...content, by: me.id, onBehalfOf: me.person, at: t, note,
      createdAt: t, createdBy: me.id, updatedAt: t, updatedBy: me.id,
    };
    if (!(await store.insertFile(f))) fail('path_taken', `There is already a file at ${path}. Read it, then save with its rev.`);
    await tell(me, p, f, `New file ${f.id}: ${path} (rev 1).`, note);
    return { ...summary(f), thread: fileThread(f.id) };
  }

  async function saveVersion(me, p, f, content, note) {
    const t = now();
    const next = { rev: f.rev + 1, ...content, by: me.id, onBehalfOf: me.person, at: t, note, updatedAt: t, updatedBy: me.id };
    if (!(await store.saveFileVersion(f, next))) {
      fail('stale_file', `Not saved. Someone changed or archived ${f.path} since you read it. Read it again.`);
    }
    await tell(me, p, f, `File ${f.id} ${f.path} saved as rev ${next.rev}.`, note);
    return { ...summary({ ...f, ...next }), thread: fileThread(f.id) };
  }

  async function listFiles(me, { project, folder, archived = false } = {}) {
    const p = await memberProject(me, project);
    const prefix = folder ? keyOf(String(folder).trim().replace(/^\/+|\/+$/g, '')) + '/' : '';
    const fs = (await store.filesFor(p.id)).filter((f) => Boolean(f.archived) === Boolean(archived) && f.pathKey.startsWith(prefix));
    fs.sort((a, b) => (a.pathKey < b.pathKey ? -1 : a.pathKey > b.pathKey ? 1 : 0));
    return { project: p.id, files: fs.map(summary) };
  }

  // One version in full: the stored record, for the website and the export.
  async function fileVersion(me, { project, file, rev }) {
    const { f } = await memberFile(me, project, file);
    const want = rev == null ? f.rev : Number(rev);
    const v = want === f.rev ? f : await store.fileVersion(f.project, f.id, want);
    if (!v) fail('no_such_rev', `${f.path} has revs 1 to ${f.rev}.`);
    return { file: summary(f), kind: f.kind, rev: want, version: v };
  }

  async function getFile(me, { project, file, rev, offset = 1, limit }) {
    const { file: f, kind, rev: at, version: v } = await fileVersion(me, { project, file, rev });
    const info = { ...f, ...(at !== f.rev ? { reading_rev: at } : {}), thread: fileThread(f.id) };
    if (kind === 'upload') return { info: { ...info, size: v.size, content_type: v.contentType }, upload: v };
    const lines = v.text.split('\n');
    const start = Math.max(1, Math.trunc(Number(offset) || 1));
    const max = limit == null ? Infinity : Math.max(1, Math.trunc(Number(limit)));
    let end = start - 1;
    let chars = 0;
    while (end < lines.length && end - (start - 1) < max) {
      chars += lines[end].length + 1;
      if (chars > lim.maxReadChars && end > start - 1) break; // always at least one line
      end += 1;
    }
    const more = end < lines.length;
    return {
      info: { ...info, lines: lines.length, ...(start > 1 || more ? { from_line: start, to_line: end } : {}), ...(more ? { more: true, next_offset: end + 1 } : {}) },
      text: lines.slice(start - 1, end).join('\n'),
    };
  }

  async function saveFile(me, { project, path, file, content, rev, note }) {
    const text = cleanText(content);
    const n = cleanNote(note);
    const size = Buffer.byteLength(text);
    const p = await memberProject(me, project);
    if (file == null && path == null) fail('bad_path', 'Say which file: a path, or the id of an existing file.');
    if (file == null) {
      const clean = cleanPath(path);
      const there = await store.fileByPath(p.id, keyOf(clean));
      if (!there) {
        if (rev != null) fail('no_such_file', `There is no file at ${clean}. Leave rev out to create it, or check whether it was moved.`);
        if (NOT_TEXT.has(extOf(clean))) fail('not_text', `${clean} is not a text file name. Use start_upload for PDFs, images and Office files.`);
        return create(me, p, clean, 'text', { text, size }, n);
      }
      file = there.id;
    }
    const { f } = await memberFile(me, p.id, file);
    refuseArchived(f);
    if (f.kind !== 'text') fail('not_text', `${f.path} is an uploaded file. Use start_upload to replace it.`);
    checkRev(f, rev);
    if (text === f.text) return { ...summary(f), thread: fileThread(f.id), unchanged: true };
    return saveVersion(me, p, f, { text, size }, n);
  }

  // Every old_text must occur exactly once, in the text as the earlier edits left it.
  async function editFile(me, { project, file, rev, edits, note }) {
    const n = cleanNote(note);
    const { p, f } = await memberFile(me, project, file);
    refuseArchived(f);
    if (f.kind !== 'text') fail('not_text', `${f.path} is an uploaded file and cannot be edited in place.`);
    checkRev(f, rev);
    if (!Array.isArray(edits) || !edits.length) fail('bad_edit', 'Pass at least one edit: { old_text, new_text }.');
    let text = f.text;
    edits.forEach(({ old_text: from, new_text: to }, i) => {
      const a = String(from ?? '');
      if (!a) fail('bad_edit', `Edit ${i + 1}: old_text is empty. To add text, include the words next to it.`);
      const at = text.indexOf(a);
      if (at < 0) fail('bad_edit', `Nothing saved. Edit ${i + 1}: old_text was not found in rev ${f.rev}.`);
      if (text.indexOf(a, at + 1) >= 0) fail('bad_edit', `Nothing saved. Edit ${i + 1}: old_text occurs more than once. Include more of the text around it.`);
      text = text.slice(0, at) + String(to ?? '') + text.slice(at + a.length);
    });
    cleanText(text);
    if (text === f.text) return { ...summary(f), thread: fileThread(f.id), unchanged: true };
    return saveVersion(me, p, f, { text, size: Buffer.byteLength(text) }, n);
  }

  // The two texts to compare. The caller makes the diff.
  async function filePair(me, { project, file, from, to }) {
    const b = await fileVersion(me, { project, file, rev: to });
    if (b.kind !== 'text') fail('not_text', `${b.file.path} is an uploaded file; only text files can be compared.`);
    const a = await fileVersion(me, { project, file, rev: from });
    return { file: b.file, from: a.rev, to: b.rev, before: a.version.text, after: b.version.text };
  }

  async function listFileVersions(me, { project, file }) {
    const { f } = await memberFile(me, project, file);
    const old = (await store.fileVersions(f.project, f.id)).filter((v) => v.rev < f.rev);
    return { ...summary(f), versions: [f, ...old.sort((a, b) => b.rev - a.rev)].map(versionOut) };
  }

  async function moveFile(me, { project, file, path, note }) {
    const n = cleanNote(note);
    const { p, f } = await memberFile(me, project, file);
    refuseArchived(f);
    const to = cleanPath(path);
    if (to === f.path) return summary(f);
    if (f.kind === 'text' ? NOT_TEXT.has(extOf(to)) : !UPLOAD_TYPES[f.contentType]?.includes(extOf(to))) {
      fail('bad_path', `${to} has the wrong ending for what this file holds.`);
    }
    const t = now();
    const fields = { path: to, pathKey: keyOf(to), updatedAt: t, updatedBy: me.id };
    if (!(await store.setFile(p.id, f.id, fields))) fail('path_taken', `There is already a file at ${to}.`);
    await tell(me, p, f, `File ${f.id} moved: ${f.path} → ${to}.`, n);
    return summary({ ...f, ...fields });
  }

  const setArchived = (archived) => async (me, { project, file, note }) => {
    const n = cleanNote(note);
    const { p, f } = await memberFile(me, project, file);
    if (Boolean(f.archived) === archived) return summary(f);
    const fields = { archived, updatedAt: now(), updatedBy: me.id };
    if (!(await store.setFile(p.id, f.id, fields))) fail('path_taken', `Another file is now at ${f.path}. Move that one first.`);
    await tell(me, p, f, `File ${f.id} ${f.path} ${archived ? 'archived' : 'restored'}.`, n);
    return summary({ ...f, ...fields });
  };

  // ---- uploads: PDFs, images, Office files -------------------------------

  // Uploads that were started and never finished leave an object behind.
  async function sweepUploads() {
    for (const u of await store.takeExpiredUploads(now())) await blobs.remove(u.object).catch(() => {});
  }

  async function startUpload(me, { project, path, file, content_type: type, size, rev, note }) {
    const p = await memberProject(me, project);
    needBlobs();
    const n = cleanNote(note);
    const ct = String(type ?? '').trim().toLowerCase();
    if (!UPLOAD_TYPES[ct]) fail('bad_type', `That type cannot be uploaded. Allowed: ${Object.keys(UPLOAD_TYPES).join(', ')}. Text goes through save_file.`);
    const bytes = Number(size);
    if (!Number.isInteger(bytes) || bytes < 1 || bytes > lim.maxUploadBytes) fail('bad_size', `size is the exact number of bytes, from 1 to ${lim.maxUploadBytes}.`);
    let f = null;
    let clean = null;
    if (file != null) f = (await memberFile(me, p.id, file)).f;
    else {
      clean = cleanPath(path);
      f = await store.fileByPath(p.id, keyOf(clean));
    }
    if (f) {
      refuseArchived(f);
      if (f.kind !== 'upload') fail('not_upload', `${f.path} is a text file. Use save_file or edit_file.`);
      checkRev(f, rev);
    } else if (rev != null) fail('no_such_file', `There is no file at ${clean}. Leave rev out to create it.`);
    if (!UPLOAD_TYPES[ct].includes(extOf(f?.path ?? clean))) fail('bad_path', `A ${ct} file's path ends in .${UPLOAD_TYPES[ct].join(' or .')}`);
    await sweepUploads();
    const up = {
      id: 'u' + randomBytes(12).toString('hex'), project: p.id, fileId: f?.id ?? null, path: clean, rev: f ? f.rev : null,
      contentType: ct, size: bytes, note: n, object: `files/${randomBytes(20).toString('hex')}`, by: me.id, expiresAt: now() + lim.uploadRecordMs,
    };
    await store.insertUpload(up);
    const link = await blobs.uploadLink({ object: up.object, contentType: ct, size: bytes, seconds: lim.uploadLinkSeconds });
    return { upload: up.id, method: 'PUT', url: link.url, headers: link.headers, link_valid_seconds: lim.uploadLinkSeconds, next: 'Send the bytes to url with exactly these headers, then call finish_upload.' };
  }

  async function finishUpload(me, { project, upload }) {
    const p = await memberProject(me, project);
    needBlobs();
    const up = await store.upload(String(upload ?? '').trim());
    if (!up || up.project !== p.id || up.by !== me.id || up.expiresAt < now()) fail('no_such_upload', 'No such upload waiting. It may have expired or been finished already. Check list_files, then call start_upload again.');
    const stat = await blobs.stat(up.object);
    if (!stat) fail('not_uploaded', 'Nothing has arrived at the upload link yet. Send the bytes, then call finish_upload again.');
    if (!(await store.takeUpload(up.id))) fail('no_such_upload', 'That upload was finished already.');
    try {
      if (stat.size !== up.size) fail('size_mismatch', `Not saved. ${stat.size} bytes arrived, ${up.size} were expected. Start again.`);
      const content = { size: stat.size, contentType: up.contentType, blob: { object: up.object, ...(stat.md5 ? { md5: stat.md5 } : {}) } };
      if (!up.fileId) return await create(me, p, up.path, 'upload', content, up.note);
      const { f } = await memberFile(me, p.id, up.fileId);
      refuseArchived(f);
      checkRev(f, up.rev);
      return await saveVersion(me, p, f, content, up.note);
    } catch (err) {
      // Refused, so nothing points at the object. Any other failure leaves it:
      // the save may have gone through.
      if (err instanceof SpaceError) await blobs.remove(up.object).catch(() => {});
      throw err;
    }
  }

  // ---- cards, export, delete ---------------------------------------------

  // Checks a card's list of file ids.
  async function cleanFileIds(projectId, ids) {
    const want = [...new Set((ids ?? []).map((x) => String(x).trim().toLowerCase()).filter(Boolean))];
    if (want.length > 50) fail('too_many', 'A card links to at most 50 files.');
    const have = want.length ? new Set((await store.filesFor(projectId)).map((f) => f.id)) : new Set();
    const missing = want.filter((id) => !have.has(id));
    if (missing.length) fail('no_such_file', `No file with id ${missing.join(', ')} on that board. Use ids from list_files.`);
    return want;
  }

  async function linkedFiles(projectId, ids = []) {
    if (!ids.length) return [];
    const by = new Map((await store.filesFor(projectId)).map((f) => [f.id, f]));
    return ids.map((id) => by.get(id)).filter(Boolean).map((f) => ({ id: f.id, path: f.path, rev: f.rev, ...(f.archived ? { archived: true } : {}) }));
  }

  // Every file on a board with the record of each version, newest first.
  // Contents are read one at a time with fileVersion.
  async function allFiles(me, { project }) {
    const p = await memberProject(me, project);
    const out = [];
    for (const f of await store.filesFor(p.id)) out.push(await listFileVersions(me, { project: p.id, file: f.id }));
    return out;
  }

  const countFiles = async (projectId) => (await store.filesFor(projectId)).length;

  // After a project is deleted: remove its uploads from the object store.
  async function removeObjects(objects) {
    if (!blobs) return;
    for (const o of objects) await blobs.remove(o).catch(() => console.error('file store: an object was left behind'));
  }

  return {
    tools: {
      listFiles, getFile, fileVersion, saveFile, editFile, filePair, listFileVersions, moveFile,
      archiveFile: setArchived(true), restoreFile: setArchived(false), startUpload, finishUpload, allFiles,
    },
    cleanFileIds, linkedFiles, countFiles, removeObjects,
  };
}
