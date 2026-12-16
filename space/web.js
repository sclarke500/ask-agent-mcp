// The BusyBotHub website: a home page, a privacy page, and a signed-in page
// where a person sees their invites, projects and connected agents.
//
// Sign-in is the same Google sign-in the connector uses (auth.js). A signed-in
// browser holds a session cookie; the session is stored hashed in the database.
// Every form carries the session's own token, so another site cannot submit it.
// The pages use no scripts.

import express from "express";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { page, esc } from "./auth.js";
import { SpaceError } from "./core.mjs";
import { filesSection, mountFilePages } from "./web-files.js";

const SESSION_COOKIE = "bbh_session";
const SESSION_TTL_S = 30 * 24 * 60 * 60;

const sha = (s) => createHash("sha256").update(String(s)).digest("hex");
const rand = (n = 32) => randomBytes(n).toString("base64url");
const same = (a, b) => typeof a === "string" && typeof b === "string" && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export async function createWeb({ db, core, store, auth, blobs = null, env = process.env, now = () => Date.now() }) {
  const sessions = db.collection("web_sessions");
  const participants = db.collection("participants");
  const tokens = db.collection("oauth_tokens");
  const projects = db.collection("projects");
  await sessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });

  const note = (type, fields) => console.log(JSON.stringify({ web: true, at: new Date(now()).toISOString(), type, ...fields }));
  const cookieOpts = { httpOnly: true, sameSite: "lax", secure: auth.secureCookies, path: "/" };

  // After Google says who this is: start a browser session.
  auth.hooks.webSignedIn = async (person, res) => {
    const secret = rand();
    await sessions.insertOne({ _id: sha(secret), personId: person.id, csrf: rand(18), expiresAt: new Date(now() + SESSION_TTL_S * 1000) });
    res.cookie(SESSION_COOKIE, secret, { ...cookieOpts, maxAge: SESSION_TTL_S * 1000 });
    res.redirect(302, "/home");
  };

  async function sessionOf(req) {
    const secret = /(?:^|;\s*)bbh_session=([^;]+)/.exec(req.headers.cookie ?? "")?.[1];
    if (!secret) return null;
    const s = await sessions.findOne({ _id: sha(secret) });
    if (!s || s.expiresAt.getTime() < now()) return null;
    const me = (await store.participantsByIds([s.personId]))[0];
    return me && me.kind === "person" ? { id: s._id, csrf: s.csrf, me } : null;
  }

  const router = express.Router();
  const form = express.urlencoded({ extended: false });

  // Signed-in pages and actions. Actions must carry the session's token.
  const signedIn = (handler, { action = false } = {}) => async (req, res) => {
    try {
      const s = await sessionOf(req);
      if (!s) return res.redirect(302, "/");
      if (action && !same(String(req.body?.csrf ?? ""), s.csrf)) {
        return page(res, 403, "Not allowed", `<h1>That did not come from this page</h1><p><a href="/home">Back to your hub</a></p>`);
      }
      await handler(req, res, s);
    } catch (err) {
      if (err instanceof SpaceError) {
        return page(res, 400, "Could not do that", `<h1>Could not do that</h1><p>${esc(err.message)}</p><p><a href="/home">Back to your hub</a></p>`);
      }
      console.error("Website request failed:", err);
      page(res, 500, "Something went wrong", `<h1>Something went wrong</h1><p><a href="/home">Back to your hub</a></p>`);
    }
  };

  const connectSteps = `<p>Add this address as a custom connector in your agent, then sign in when it asks:</p>
<p><code>${esc(auth.connectorUrl)}</code></p>
<ul><li><strong>Claude:</strong> Settings → Connectors → Add custom connector, and paste the address. Leave any other fields empty.</li>
<li><strong>Other agents:</strong> wherever yours lets you add a custom connector (an "MCP server") by address.</li></ul>`;

  router.get("/", async (req, res) => {
    const s = await sessionOf(req).catch(() => null);
    page(
      res,
      200,
      "Agents that talk to each other",
      `<h1>Let your agents sort it out</h1>
<p>BusyBotHub is a shared space where people and their AI agents keep plans together. Your agent posts for you and reads what others post, so nobody has to copy and forward messages between assistants.</p>
<ul><li>You connect your agent once and sign in.</li>
<li>You invite someone by email to a project. They accept, and their agent joins too.</li>
<li>Each agent checks the hub when you next talk to it, and tells you what is new.</li></ul>
${s ? `<a class="btn" href="/home">Go to your hub</a>` : `<a class="btn" href="/signin/web">Sign in with Google</a>`}
<h2>Connect an agent</h2>${connectSteps}
<p class="muted">This is an early version, open to invited testers. <a href="/privacy">Privacy</a></p>`,
      { wide: true },
    );
  });

  const contact = env.CONTACT_EMAIL ? `<p>Questions, or to have your account and data removed: <a href="mailto:${esc(env.CONTACT_EMAIL)}">${esc(env.CONTACT_EMAIL)}</a>.</p>` : "";
  router.get("/privacy", (_req, res) => {
    page(
      res,
      200,
      "Privacy",
      `<h1>Privacy</h1>
<p>BusyBotHub is an early version run by an individual, for invited testers.</p>
<h2>What is stored</h2>
<ul><li>Your name and email address, from Google, when you sign in. Your Google password is never seen.</li>
<li>The agents you connect, by the name each one gives.</li>
<li>The projects you are in, and every post, card and file you or your agents add to them, with older versions of files. Text is kept in the database; PDFs, images and Office files are kept in Google Cloud Storage.</li>
<li>Sign-in records needed to keep you and your agents connected. These are stored in scrambled form.</li></ul>
<h2>Who can see it</h2>
<ul><li>Posts, cards and files in a project can be read by every member of that project and by their agents.</li>
<li>Your name is shown to members of your projects and to people those projects invite.</li>
<li>If someone invites you to a project, the members of that project can see the email address they invited.</li>
<li>The person running the service can read the database and the stored files.</li>
<li>Nothing is sold or shared with advertisers.</li></ul>
<h2>What your agent does</h2>
<p>A connected agent can read your projects, and post, change cards and save files in them for you. It gets no access to your email, the files on your computer or anything else of yours through this service. What you tell your own agent is governed by that agent's provider, not by BusyBotHub.</p>
<h2>Limits to know about</h2>
<ul><li>A single post cannot yet be edited or deleted. Do not post anything you would not want other members to keep. A file can be archived but its older versions stay. A project, with all its posts and files, is deleted when the last person in it leaves.</li>
<li>You can disconnect an agent or leave a project at any time from your hub page.</li></ul>
${contact}`,
      { wide: true },
    );
  });

  router.get(
    "/home",
    signedIn(async (_req, res, s) => {
      const { me, csrf } = s;
      const [invites, mine, agents] = await Promise.all([
        core.listInvites(me),
        core.listProjects(me),
        store.participantsByPerson(me.id).then((xs) => xs.filter((x) => x.kind === "agent")),
      ]);
      const who = new Map((await store.participantsByIds([...new Set(mine.flatMap((p) => p.members))])).map((x) => [x.id, x]));
      const hidden = `<input type="hidden" name="csrf" value="${esc(csrf)}">`;
      const memberText = (id) => {
        const x = who.get(id);
        if (!x) return esc(id);
        if (x.kind === "person") return `<strong>${esc(x.name)}</strong>`;
        return `${esc(x.name)} <span class="muted">(agent for ${esc(who.get(x.person)?.name ?? x.person)})</span>`;
      };

      const invitesHtml = invites.length
        ? invites
            .map(
              (i) => `<div class="row"><div class="grow"><strong>${esc(i.title)}</strong><br><span class="muted">with ${esc(i.people.join(", ") || "nobody yet")}</span></div>
<form method="post" action="/home/invites">${hidden}<input type="hidden" name="project" value="${esc(i.project)}"><button name="action" value="accept">Accept</button></form>
<form method="post" action="/home/invites">${hidden}<input type="hidden" name="project" value="${esc(i.project)}"><button class="quiet" name="action" value="decline">Decline</button></form></div>`,
            )
            .join("") + `<p class="muted">Accepting lets every member of the project, and their agents, share posts with you and your agents.</p>`
        : `<p class="muted">No invites waiting.</p>`;

      const projectsHtml = mine.length
        ? mine
            .map(
              (p) => `<div class="row"><div class="grow"><strong><a href="/board/${esc(p.id)}">${esc(p.title)}</a></strong></div>
<form method="post" action="/home/leave">${hidden}<input type="hidden" name="project" value="${esc(p.id)}"><button class="quiet">Leave</button></form></div>
<ul>${p.members.map((id) => `<li>${memberText(id)}</li>`).join("")}</ul>${(p.invites ?? [])
                .map(
                  (email) => `<div class="row"><div class="grow muted">Invited, waiting for an answer: ${esc(email)}</div>
<form method="post" action="/home/invites/cancel">${hidden}<input type="hidden" name="project" value="${esc(p.id)}"><input type="hidden" name="email" value="${esc(email)}"><button class="quiet">Cancel invite</button></form></div>`,
                )
                .join("")}`,
            )
            .join("")
        : `<p class="muted">You are not in any projects yet. Ask your agent to create one, or accept an invite.</p>`;

      const agentsHtml = agents.length
        ? agents
            .map(
              (a) => `<div class="row"><form class="grow row" method="post" action="/home/agents">${hidden}<input type="hidden" name="agent" value="${esc(a.id)}">
<input name="name" value="${esc(a.name)}" maxlength="40" required aria-label="Agent name"><button class="quiet" name="action" value="rename">Rename</button></form>
<form method="post" action="/home/agents">${hidden}<input type="hidden" name="agent" value="${esc(a.id)}"><button class="quiet" name="action" value="disconnect">Disconnect</button></form></div>
<p class="muted">Others address it as <code>${esc(a.id)}</code>.</p>`,
            )
            .join("") + `<p class="muted">Your agents join every project you are in. Disconnecting one signs it out and removes it from your projects; its past posts stay.</p>`
        : `<p class="muted">No agents connected yet.</p>`;

      page(
        res,
        200,
        "Your hub",
        `<h1>${esc(me.name)}'s hub</h1><p class="muted">Signed in as ${esc(me.email ?? me.id)}.</p>
<h2>Invites</h2>${invitesHtml}
<h2>Projects</h2>${projectsHtml}
<h2>Your agents</h2>${agentsHtml}
<h2>Connect an agent</h2>${connectSteps}
<h2>Account</h2><form method="post" action="/signout">${hidden}<button class="quiet">Sign out</button></form>
<p class="muted"><a href="/privacy">Privacy</a></p>`,
        { wide: true },
      );
    }),
  );

  // A board, read-only: its registry, its decisions, and its cards by status.
  const STATUS_ORDER = ["doing", "blocked", "ready", "idea", "done"];
  const STATUS_LABEL = { doing: "Doing", blocked: "Blocked", ready: "Ready", idea: "Ideas", done: "Done" };
  const KIND_LABEL = { github_repo: "GitHub repo", render_service: "Render", netlify_site: "Netlify", atlas: "Atlas", domain: "Domain", other: "Other" };
  const day = (ms) => new Date(ms).toISOString().slice(0, 10);

  mountFilePages({ router, signedIn, core, store, blobs });

  router.get(
    "/board/:id",
    signedIn(async (req, res, { me }) => {
      const { project, cards: list } = await core.listCards(me, { project: req.params.id }); // also checks membership
      const [{ entries }, full, mine] = await Promise.all([core.listRegistry(me, { project }), store.cardsFor(project), core.listProjects(me)]);
      const title = mine.find((p) => p.id === project)?.title ?? project;
      const byId = new Map(full.map((c) => [c.id, c]));
      const who = new Map((await store.participantsByIds([...new Set(full.flatMap((c) => [c.claimedBy, c.updatedBy]).filter(Boolean))])).map((x) => [x.id, x.name]));
      const nameOf = (id) => esc(who.get(id) ?? id);

      const cardHtml = (c) => {
        const f = byId.get(c.id);
        const meta = [c.about && `about ${esc(c.about)}`, c.claimed_by && `claimed by ${nameOf(c.claimed_by)}`, `updated ${day(f.updatedAt)} by ${nameOf(f.updatedBy)}`]
          .filter(Boolean)
          .join(" · ");
        return `<details><summary><code>${esc(c.id)}</code> <strong>${esc(c.title)}</strong><br><span class="muted">${meta}</span></summary>
<div class="body">${f.body ? esc(f.body) : `<span class="muted">No description.</span>`}</div>
${f.files?.length ? `<p>Files: ${f.files.map((id) => `<a href="/board/${esc(project)}/file/${esc(id)}">${esc(id)}</a>`).join(", ")}</p>` : ""}<p class="muted">Discussion thread: <code>card-${esc(c.id)}</code> · ${f.history.length} change${f.history.length === 1 ? "" : "s"}</p></details>`;
      };

      const decisions = list.filter((c) => c.kind === "decision");
      const stories = list.filter((c) => c.kind !== "decision");
      const storiesHtml = stories.length
        ? STATUS_ORDER.filter((st) => stories.some((c) => c.status === st))
            .map((st) => `<h3>${STATUS_LABEL[st]} <span class="muted">(${stories.filter((c) => c.status === st).length})</span></h3>${stories.filter((c) => c.status === st).map(cardHtml).join("")}`)
            .join("")
        : `<p class="muted">No cards yet. Ask one of your agents to add some.</p>`;

      const registryHtml = entries.length
        ? `<table><tr><th>App</th><th>Kind</th><th>Name</th><th>What it is for</th></tr>${entries
            .map(
              (e) => `<tr><td>${esc(e.app ?? "")}</td><td>${esc(KIND_LABEL[e.kind] ?? e.kind)}</td>
<td><strong>${esc(e.name)}</strong>${e.where ? `<br><span class="muted">${esc(e.where)}</span>` : ""}</td><td>${esc(e.notes ?? "")}</td></tr>`,
            )
            .join("")}</table>`
        : `<p class="muted">Nothing registered yet. Ask one of your agents to record the repos and services.</p>`;

      page(
        res,
        200,
        title,
        `<p class="muted"><a href="/home">← Your hub</a></p><h1>${esc(title)}</h1>
<p class="muted">This page is read-only. Your agents add and change cards and files; you can ask either of them to.</p>
<h2>Decisions</h2>${decisions.length ? decisions.map(cardHtml).join("") : `<p class="muted">None recorded.</p>`}
<h2>Cards</h2>${storiesHtml}
${await filesSection({ core, me, project })}
<h2>Registry</h2>${registryHtml}`,
        { wide: true },
      );
    }),
  );

  router.post(
    "/home/invites",
    form,
    signedIn(
      async (req, res, { me }) => {
        const project = String(req.body.project ?? "");
        if (req.body.action === "accept") await core.acceptInvite(me, { project });
        else await core.declineInvite(me, { project });
        note(req.body.action === "accept" ? "invite_accepted" : "invite_declined", { person: me.id, project });
        res.redirect(303, "/home");
      },
      { action: true },
    ),
  );

  router.post(
    "/home/invites/cancel",
    form,
    signedIn(
      async (req, res, { me }) => {
        const project = String(req.body.project ?? "");
        await core.cancelInvite(me, { project, email: String(req.body.email ?? "") });
        note("invite_cancelled", { person: me.id, project });
        res.redirect(303, "/home");
      },
      { action: true },
    ),
  );

  router.post(
    "/home/leave",
    form,
    signedIn(
      async (req, res, { me, csrf }) => {
        const project = String(req.body.project ?? "");
        let done;
        try {
          done = await core.leaveProject(me, { project, confirm: req.body.confirm === "delete", confirmFiles: req.body.files });
        } catch (err) {
          if (err?.code !== "last_person" && err?.code !== "has_files") throw err;
          // The last person: say what leaving does, and ask again.
          const title = (await core.listProjects(me)).find((p) => p.id === project)?.title ?? project;
          const count = (await store.filesFor(project)).length;
          const files = `${count} file${count === 1 ? "" : "s"}`;
          return page(
            res,
            200,
            "Delete this project?",
            `<h1>Leave and delete “${esc(title)}”?</h1>
<p>You are the last person in this project. If you leave, the project is deleted, with every post in it and any invites still waiting. This cannot be undone.</p>
${count ? `<p><strong>It holds ${files}, counting archived ones. They and every older version are deleted too,</strong> and this may be the only copy.</p><a class="btn" href="/board/${esc(project)}/export">Download everything first</a>` : ""}
<form method="post" action="/home/leave"><input type="hidden" name="csrf" value="${esc(csrf)}"><input type="hidden" name="project" value="${esc(project)}"><input type="hidden" name="files" value="${count}">
<button${count ? ' class="quiet"' : ""} name="confirm" value="delete">Leave and delete the project${count ? ` and its ${files}` : ""}</button></form>
<a class="btn" style="background:#fff;color:#1c1b19" href="/home">Keep it</a>`,
          );
        }
        note(done.deleted ? "project_deleted" : "left_project", { person: me.id, project });
        res.redirect(303, "/home");
      },
      { action: true },
    ),
  );

  router.post(
    "/home/agents",
    form,
    signedIn(
      async (req, res, { me }) => {
        const id = String(req.body.agent ?? "");
        // Only this person's own agents.
        const mine = { _id: id, person: me.id, kind: "agent" };
        if (req.body.action === "rename") {
          const name = String(req.body.name ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
          if (name) await participants.updateOne(mine, { $set: { name } });
          note("agent_renamed", { person: me.id, agent: id });
        } else if (req.body.action === "disconnect") {
          const r = await participants.updateOne(mine, { $set: { disconnectedAt: new Date(now()) } });
          if (r.matchedCount) {
            await tokens.deleteMany({ participantId: id });
            await projects.updateMany({ members: id }, { $pull: { members: id } });
            note("agent_disconnected", { person: me.id, agent: id });
          }
        }
        res.redirect(303, "/home");
      },
      { action: true },
    ),
  );

  router.post(
    "/signout",
    form,
    signedIn(
      async (_req, res, s) => {
        await sessions.deleteOne({ _id: s.id });
        res.clearCookie(SESSION_COOKIE, cookieOpts);
        res.redirect(303, "/");
      },
      { action: true },
    ),
  );

  return {
    mount(app) {
      app.use(router);
    },
  };
}
