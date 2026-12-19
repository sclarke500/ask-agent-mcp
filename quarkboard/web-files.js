// The website's pages for files on a board: reading one, its versions, what
// changed, downloads, and an export of the whole board. Read-only, like the
// board page: agents change files.
//
// A file's text is written by others, so it is never trusted as HTML. Markdown
// is turned into HTML here with raw HTML switched off, links limited to http
// and https, and images shown as text.

import MarkdownIt from "markdown-it";
import { Zip, ZipDeflate, ZipPassThrough } from "fflate";
import { page, esc, QB } from "./auth.js";
import { SpaceError } from "./core.mjs";
import { textDiff } from "./index.js";

const md = new MarkdownIt({ html: false, linkify: false });
md.validateLink = (url) => /^https?:\/\//i.test(url.trim());
md.renderer.rules.image = (tokens, i) => `[image: ${esc(tokens[i].content || "no description")}]`;
const plainLink = md.renderer.rules.link_open ?? ((tokens, i, o, _e, self) => self.renderToken(tokens, i, o));
md.renderer.rules.link_open = (tokens, i, o, e, self) => {
  tokens[i].attrSet("rel", "noreferrer noopener nofollow");
  return plainLink(tokens, i, o, e, self);
};
export const renderMarkdown = (text) => md.render(text);

const isMarkdown = (path) => /\.(md|markdown)$/i.test(path);
const isImage = (type) => /^image\//.test(type ?? "");
const baseName = (path) => path.split("/").pop();
const size = (n) => (n < 1024 ? `${n} bytes` : n < 1024 * 1024 ? `${Math.round(n / 102.4) / 10} KB` : `${Math.round(n / 104857.6) / 10} MB`);
const when = (iso) => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
const attachment = (name) => `attachment; filename*=UTF-8''${encodeURIComponent(name).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16))}`;

// The Files section of the board page.
export async function filesSection({ core, me, project }) {
  const [{ files }, { files: archived }] = await Promise.all([core.listFiles(me, { project }), core.listFiles(me, { project, archived: true })]);
  const row = (f) => `<li><a href="${QB}/board/${esc(project)}/file/${esc(f.id)}">${esc(baseName(f.path))}</a>
<span class="muted"><code>${esc(f.id)}</code> · rev ${f.rev} · ${size(f.size)} · ${esc(f.updated_at.slice(0, 10))} by ${esc(f.updated_by)}</span></li>`;
  const folders = new Map();
  for (const f of files) {
    const dir = f.path.includes("/") ? f.path.slice(0, f.path.lastIndexOf("/")) : "";
    folders.set(dir, [...(folders.get(dir) ?? []), f]);
  }
  const list = [...folders].sort(([a], [b]) => (a < b ? -1 : 1)).map(([dir, fs]) => `${dir ? `<h3>${esc(dir)}/</h3>` : ""}<ul>${fs.map(row).join("")}</ul>`).join("");
  return `<h2>Files</h2>${list || `<p class="muted">No files yet. Ask one of your agents to save one.</p>`}
${archived.length ? `<details><summary>Archived (${archived.length})</summary><ul>${archived.map((f) => row({ ...f, path: f.path })).join("")}</ul></details>` : ""}
<p class="muted"><a href="${QB}/board/${esc(project)}/export">Download everything on this board</a> (a ZIP with every version of every file, the cards, the topics, the registry and the posts)</p>`;
}

export function mountFilePages({ router, signedIn, core, store, blobs = null }) {
  router.get(
    `${QB}/board/:id/file/:file`,
    signedIn(async (req, res, { me }) => {
      const at = { project: req.params.id, file: req.params.file };
      const rev = req.query.rev === undefined ? undefined : Number(req.query.rev);
      const { file, kind, rev: shown, version } = await core.fileVersion(me, { ...at, rev });
      const { versions } = await core.listFileVersions(me, at);
      const base = `${QB}/board/${esc(req.params.id)}/file/${esc(file.id)}`;

      let body;
      if (kind === "text") {
        body = isMarkdown(file.path) ? `<div class="doc">${renderMarkdown(version.text)}</div>` : `<pre class="doc">${esc(version.text)}</pre>`;
      } else if (!blobs) {
        body = `<p>This file is in the file store, which is switched off at the moment.</p>`;
      } else if (isImage(version.contentType)) {
        const src = await blobs.downloadLink({ object: version.blob.object, filename: baseName(file.path), contentType: version.contentType });
        body = `<p><img src="${esc(src)}" alt="${esc(baseName(file.path))}" style="max-width:100%"></p>`;
      } else {
        body = `<p class="muted">This kind of file is not shown here. Download it to open it.</p>`;
      }

      const history = versions
        .map(
          (v) => `<li>${v.rev === shown ? `<strong>rev ${v.rev}</strong> (shown)` : `<a href="${base}?rev=${v.rev}">rev ${v.rev}</a>`}
<span class="muted">${esc(when(v.at))} by ${esc(v.by)} · ${size(v.size)}</span>${kind === "text" && v.rev > 1 ? ` · <a href="${base}/changes?rev=${v.rev}">what changed</a>` : ""}${v.note ? `<br>${esc(v.note)}` : ""}</li>`,
        )
        .join("");

      page(
        res,
        200,
        baseName(file.path),
        `<p class="muted"><a href="${QB}/board/${esc(req.params.id)}">← Board</a></p><h1>${esc(file.path)}</h1>
<p class="muted"><code>${esc(file.id)}</code> · rev ${shown}${shown !== file.rev ? ` of ${file.rev}, an older version (<a href="${base}">see the current one</a>)` : ""} · ${size(version.size)}${file.archived ? " · archived" : ""} · <a href="${base}/download?rev=${shown}">Download</a></p>
${body}<h2>Versions</h2><ul>${history}</ul><p class="muted">Discussion thread: <code>file-${esc(file.id)}</code></p>`,
        { wide: true, imagesFrom: blobs?.origin },
      );
    }),
  );

  router.get(
    `${QB}/board/:id/file/:file/changes`,
    signedIn(async (req, res, { me }) => {
      const to = Number(req.query.rev);
      const d = await core.filePair(me, { project: req.params.id, file: req.params.file, from: to - 1, to });
      const lines = textDiff(d.before, d.after, d.from, d.to)
        .split("\n")
        .map((l) => (/^\+(?!\+\+ rev)/.test(l) ? `<ins>${esc(l)}</ins>` : /^-(?!-- rev)/.test(l) ? `<del>${esc(l)}</del>` : esc(l)))
        .join("\n");
      const base = `${QB}/board/${esc(req.params.id)}/file/${esc(d.file.id)}`;
      page(
        res,
        200,
        `Changes to ${baseName(d.file.path)}`,
        `<p class="muted"><a href="${base}?rev=${d.to}">← ${esc(d.file.path)}</a></p><h1>What changed in rev ${d.to}</h1><pre class="doc diff">${lines}</pre>`,
        { wide: true },
      );
    }),
  );

  router.get(
    `${QB}/board/:id/file/:file/download`,
    signedIn(async (req, res, { me }) => {
      const rev = req.query.rev === undefined ? undefined : Number(req.query.rev);
      const { file, kind, version } = await core.fileVersion(me, { project: req.params.id, file: req.params.file, rev });
      const name = baseName(file.path);
      if (kind === "upload") {
        if (!blobs) throw new SpaceError("uploads_off", "The file store is switched off at the moment.");
        return res.set("cache-control", "no-store").redirect(302, await blobs.downloadLink({ object: version.blob.object, filename: name, contentType: version.contentType }));
      }
      res
        .set({ "content-type": "text/plain; charset=utf-8", "content-disposition": attachment(name), "cache-control": "no-store", "x-content-type-options": "nosniff" })
        .send(version.text);
    }),
  );

  // Everything on the board in one ZIP, sent as it is made, one file at a time.
  router.get(
    `${QB}/board/:id/export`,
    signedIn(async (req, res, { me }) => {
      const { project, cards } = await core.listCards(me, { project: req.params.id, include_replaced: true }); // also checks membership
      const files = await core.allFiles(me, { project });
      if (!blobs && files.some((f) => f.kind === "upload")) throw new SpaceError("uploads_off", "This board has uploaded files and the file store is switched off, so the export would be incomplete.");
      const title = (await core.listProjects(me)).find((p) => p.id === project)?.title ?? project;
      const posts = [];
      for (let from = 0; ; from = posts.at(-1).seq) {
        const some = await store.eventsAfter(project, from, 500);
        if (!some.length) break;
        posts.push(...some);
      }

      // Where each version goes. Ids keep old versions apart from each other.
      const plan = files.map((f) => ({
        ...f,
        versions: f.versions.map((v) => ({
          ...v,
          in_zip: v.rev === f.rev ? `${f.archived ? `archived/${f.id}` : "files"}/${f.path}` : `versions/${f.id}/rev-${v.rev}-${baseName(f.path)}`,
        })),
      }));
      const board = { project, title, exported_at: new Date().toISOString(), cards: await Promise.all(cards.map((c) => core.getCard(me, { project, card: c.id }))), topics: await store.topicsFor(project), registry: (await core.listRegistry(me, { project })).entries, files: plan, posts };

      res.set({ "content-type": "application/zip", "content-disposition": attachment(`${title.replace(/[^\p{L}\p{N} ._-]+/gu, "-")}.zip`), "cache-control": "no-store" });
      let gone = false;
      res.on("close", () => (gone = true));
      const zip = new Zip((err, chunk, last) => {
        if (err) return res.destroy(err);
        res.write(chunk);
        if (last) res.end();
      });
      // Waits when the browser reads slower than we write, so nothing piles up in memory.
      const drained = () => (res.writableNeedDrain && !gone ? new Promise((r) => (res.once("drain", r), res.once("close", r))) : null);
      const add = (entry) => (zip.add(entry), entry);
      try {
        add(new ZipDeflate("board.json")).push(Buffer.from(JSON.stringify(board, null, 2)), true);
        for (const f of plan) {
          for (const v of f.versions) {
            if (gone) return;
            const { version } = await core.fileVersion(me, { project, file: f.id, rev: v.rev });
            if (f.kind === "text") add(new ZipDeflate(v.in_zip)).push(Buffer.from(version.text), true);
            else {
              const from = await blobs.read(version.blob.object);
              const entry = add(new ZipPassThrough(v.in_zip));
              for await (const part of from.body) {
                entry.push(new Uint8Array(part));
                await drained();
              }
              entry.push(new Uint8Array(0), true);
            }
            await drained();
          }
        }
        zip.end();
      } catch (err) {
        // Too late for an error page. Breaking off makes the browser report a
        // failed download, rather than leaving a ZIP with files missing.
        console.error("export failed:", err?.message);
        res.destroy();
      }
    }),
  );
}
