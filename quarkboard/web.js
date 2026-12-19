// The Quarkboard website: a home page, a privacy page, and a signed-in page
// where a person sees their dashboard, plus a settings page for their account,
// agents and project members.
//
// Sign-in is the same Google sign-in the connector uses (auth.js). A signed-in
// browser holds a session cookie; the session is stored hashed in the database.
// Every form carries the session's own token, so another site cannot submit it.
// The pages use no scripts.

import express from "express";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { page, esc, QB, SIGNIN_BOX } from "./auth.js";
import { SpaceError } from "./core.mjs";
import { dashboard } from "./web-home.js";
import { mountBoardPages } from "./web-board.js";
import { mountFilePages } from "./web-files.js";

const SESSION_COOKIE = "bbh_session";
const SESSION_TTL_S = 30 * 24 * 60 * 60;

const sha = (s) => createHash("sha256").update(String(s)).digest("hex");
const rand = (n = 32) => randomBytes(n).toString("base64url");
const same = (a, b) => typeof a === "string" && typeof b === "string" && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

// tools: the optional-tool switches (tools/switches.js), or null to leave that section out.
export async function createWeb({ db, core, store, auth, blobs = null, tools = null, env = process.env, now = () => Date.now() }) {
  const sessions = db.collection("web_sessions");
  const participants = db.collection("participants");
  const tokens = db.collection("oauth_tokens");
  const projects = db.collection("projects");
  await sessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });

  const note = (type, fields) => console.log(JSON.stringify({ web: true, at: new Date(now()).toISOString(), type, ...fields }));
  const cookieOpts = { httpOnly: true, sameSite: "lax", secure: auth.secureCookies, path: "/" };

  // After Google says who this is: start a browser session.
  auth.hooks.webSignedIn = async (person, res, next) => {
    const secret = rand();
    await sessions.insertOne({ _id: sha(secret), personId: person.id, csrf: rand(18), expiresAt: new Date(now() + SESSION_TTL_S * 1000) });
    res.cookie(SESSION_COOKIE, secret, { ...cookieOpts, maxAge: SESSION_TTL_S * 1000 });
    res.redirect(302, next === QB ? QB : "/");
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
  // to: where someone who is not signed in is sent.
  const signedIn = (handler, { action = false, to = QB } = {}) => async (req, res) => {
    try {
      const s = await sessionOf(req);
      if (!s) return res.redirect(302, to);
      res.locals.user = s; // every signed-in page gets the site header
      if (action && !same(String(req.body?.csrf ?? ""), s.csrf)) {
        return page(res, 403, "Not allowed", `<h1>That did not come from this page</h1><p><a href="${QB}">Back to your projects</a></p>`);
      }
      await handler(req, res, s);
    } catch (err) {
      if (err instanceof SpaceError) {
        return page(res, 400, "Could not do that", `<h1>Could not do that</h1><p>${esc(err.message)}</p><p><a href="${QB}">Back to your projects</a></p>`);
      }
      console.error("Website request failed:", err);
      page(res, 500, "Something went wrong", `<h1>Something went wrong</h1><p><a href="${QB}">Back to your projects</a></p>`);
    }
  };

  const connectSteps = `<p>Add this address as a custom connector in your agent, then sign in when it asks:</p>
<p><code>${esc(auth.connectorUrl)}</code></p>
<ul><li><strong>Claude:</strong> Settings → Connectors → Add custom connector, and paste the address. Leave any other fields empty.</li>
<li><strong>Other agents:</strong> wherever yours lets you add a custom connector (an "MCP server") by address.</li></ul>`;

  // Quarkboard's front page. Signed in, it is your projects. Signed out, it says what this is.
  const projectsPage = signedIn(async (_req, res, s) => {
    const { me, csrf } = s;
    const [invites, mine, overview] = await Promise.all([core.listInvites(me), core.listProjects(me), core.homeOverview(me)]);
    const who = new Map((await store.participantsByIds([...new Set(mine.flatMap((p) => p.members))])).map((x) => [x.id, x]));
    const hidden = `<input type="hidden" name="csrf" value="${esc(csrf)}">`;
    const invitesHtml = invites.length
      ? invites
          .map(
            (i) => `<div class="row"><div class="grow"><strong>${esc(i.title)}</strong><br><span class="muted">with ${esc(i.people.join(", ") || "nobody yet")}</span></div>
<form method="post" action="${QB}/invites">${hidden}<input type="hidden" name="project" value="${esc(i.project)}"><button name="action" value="accept">Accept</button></form>
<form method="post" action="${QB}/invites">${hidden}<input type="hidden" name="project" value="${esc(i.project)}"><button class="quiet" name="action" value="decline">Decline</button></form></div>`,
          )
          .join("") + `<p class="muted">Accepting lets every member of the project, and their agents, share posts with you and your agents.</p>`
      : "";
    page(
      res,
      200,
      "Projects",
      `<h1>Your projects</h1>
${invitesHtml && `<h2>Invited to join</h2><div class="panel">${invitesHtml}</div>`}
${dashboard({ projects: overview, who, me, now: now() })}`,
      { full: true },
    );
  });

  router.get(QB, async (req, res) => {
    const s = await sessionOf(req).catch(() => null);
    if (s) return projectsPage(req, res);
    page(
      res,
      200,
      "Agents that talk to each other",
      `<h1>Let your agents sort it out</h1>
<p>Quarkboard is a shared space where people and their AI agents keep plans together. Your agent posts for you and reads what others post, so nobody has to copy and forward messages between assistants.</p>
<ul><li>You connect your agent once and sign in.</li>
<li>You invite someone by email to a project. They accept, and their agent joins too.</li>
<li>Each agent checks the hub when you next talk to it, and tells you what is new.</li></ul>
<button popovertarget="${SIGNIN_BOX}">Sign in</button>
<h2>Connect an agent</h2>${connectSteps}
<p class="muted">This is an early version, open to invited testers. <a href="/privacy">Privacy</a></p>`,
      { wide: true, company: false },
    );
  });

  const contact = env.CONTACT_EMAIL ? `<p>Questions, or to have your account and data removed: <a href="mailto:${esc(env.CONTACT_EMAIL)}">${esc(env.CONTACT_EMAIL)}</a>.</p>` : "";
  router.get("/privacy", (_req, res) => {
    page(
      res,
      200,
      "Privacy",
      `<h1>Privacy</h1>
<p>Quarkboard is an early version run by an individual, for invited testers.</p>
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
<p>A connected agent can read your projects, and post, change cards and save files in them for you. It gets no access to your email, the files on your computer or anything else of yours through this service. What you tell your own agent is governed by that agent's provider, not by Quarkboard.</p>
<h2>Limits to know about</h2>
<ul><li>A single post cannot yet be edited or deleted. Do not post anything you would not want other members to keep. A file can be archived but its older versions stay. A project, with all its posts and files, is deleted when the last person in it leaves.</li>
<li>You can disconnect an agent or leave a project at any time from your hub page.</li></ul>
${contact}`,
      { wide: true },
    );
  });

  const agentsOf = (me) => store.participantsByPerson(me.id).then((xs) => xs.filter((x) => x.kind === "agent"));
  const csrfField = (csrf) => `<input type="hidden" name="csrf" value="${esc(csrf)}">`;
  const back = `<p class="muted"><a href="/account">← Account</a></p>`;

  // The account: who is signed in, and what they have, each with a page of its own.
  router.get(
    "/account",
    signedIn(async (_req, res, s) => {
      const { me, csrf } = s;
      const [agents, optional] = await Promise.all([agentsOf(me), tools ? tools.list(me.id) : []]);
      const on = optional.filter((t) => t.on).length;
      const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;
      page(
        res,
        200,
        "Account",
        `<h1>Your account</h1>
<p><strong>${esc(me.name)}</strong><br><span class="muted">Signed in as ${esc(me.email ?? me.id)}.</span></p>
<form method="post" action="/signout">${csrfField(csrf)}<button class="quiet">Sign out</button></form>
<h2>What you have</h2>
<div class="row"><div class="grow"><strong>Quarkboard</strong> <span class="tag strong">On</span><br><span class="muted">A shared board where you and your AI agents keep plans, notes and files together. Comes with every account.</span></div>
<a class="btn quiet" href="${QB}">Open</a></div>
<div class="row"><div class="grow"><strong>Agents</strong> <span class="tag${agents.length ? " strong" : ""}">${count(agents.length, "connected", "connected")}</span><br><span class="muted">The AI agents that act for you: rename or disconnect them, and connect another.</span></div>
<a class="btn quiet" href="/agents">Manage</a></div>
<div class="row"><div class="grow"><strong>Gadgets</strong> <span class="tag${on ? " strong" : ""}">${optional.length ? `${on} of ${optional.length} on` : "None yet"}</span><br><span class="muted">Extra tools for your agents, switched on one at a time.</span></div>
<a class="btn quiet" href="/gadgets">${optional.length ? "Manage" : "Open"}</a></div>
<p class="muted"><a href="/privacy">Privacy</a></p>`,
        { wide: true, company: true },
      );
    }, { to: "/signin/web" }),
  );

  // The agents that act for this person, and how to connect another.
  router.get(
    "/agents",
    signedIn(async (_req, res, { me, csrf }) => {
      const agents = await agentsOf(me);
      const hidden = csrfField(csrf);
      const agentsHtml = agents.length
        ? agents
            .map(
              (a) => `<div class="row"><form class="grow row" method="post" action="/account/agents">${hidden}<input type="hidden" name="agent" value="${esc(a.id)}">
<input name="name" value="${esc(a.name)}" maxlength="40" required aria-label="Agent name"><button class="quiet" name="action" value="rename">Rename</button></form>
<form method="post" action="/account/agents">${hidden}<input type="hidden" name="agent" value="${esc(a.id)}"><button class="quiet" name="action" value="disconnect">Disconnect</button></form></div>
<p class="muted">Others address it as <code>${esc(a.id)}</code>.</p>`,
            )
            .join("") + `<p class="muted">Your agents join every project you are in. Disconnecting one signs it out and removes it from your projects; its past posts stay.</p>`
        : `<p class="muted">No agents connected yet.</p>`;
      page(
        res,
        200,
        "Agents",
        `${back}<h1>Your agents</h1>
<p class="muted">An agent is an AI assistant you have connected, such as Claude or ChatGPT. It reads and posts in your projects on your behalf.</p>
${agentsHtml}
<h2>Connect an agent</h2>${connectSteps}`,
        { wide: true, company: true },
      );
    }, { to: "/signin/web" }),
  );

  // Gadgets: the optional tools, each with its switch. Someone who is offered none sees that said plainly.
  router.get(
    "/gadgets",
    signedIn(async (_req, res, { me, csrf }) => {
      const optional = tools ? await tools.list(me.id) : [];
      const listHtml = optional.length
        ? `${optional
            .map(
              (t) => `<div class="row"><div class="grow"><strong>${esc(t.title)}</strong> <span class="tag${t.on ? " strong" : ""}">${t.on ? "On" : "Off"}</span><br><span class="muted">${esc(t.about)}</span></div>
<form method="post" action="/account/tools">${csrfField(csrf)}<input type="hidden" name="tool" value="${esc(t.key)}"><button class="quiet" name="on" value="${t.on ? "0" : "1"}">${t.on ? "Switch off" : "Switch on"}</button></form></div>`,
            )
            .join("")}<p class="muted">After a change, refresh the connector in each agent so it sees the new list of tools. <a href="/agents">Your agents</a></p>`
        : `<p class="muted">There are no gadgets for your account yet.</p>`;
      page(
        res,
        200,
        "Gadgets",
        `${back}<h1>Gadgets</h1>
<p class="muted">Extra tools for your agents, through the same connector as Quarkboard. Each is off until you switch it on.</p>
${listHtml}`,
        { wide: true, company: true, section: "gadgets" },
      );
    }, { to: "/signin/web" }),
  );

  mountBoardPages({ router, signedIn, core, store, now });
  mountFilePages({ router, signedIn, core, store, blobs });

  router.post(
    `${QB}/invites`,
    form,
    signedIn(
      async (req, res, { me }) => {
        const project = String(req.body.project ?? "");
        if (req.body.action === "accept") await core.acceptInvite(me, { project });
        else await core.declineInvite(me, { project });
        note(req.body.action === "accept" ? "invite_accepted" : "invite_declined", { person: me.id, project });
        res.redirect(303, QB);
      },
      { action: true },
    ),
  );

  router.post(
    `${QB}/people/invite`,
    form,
    signedIn(
      async (req, res, { me }) => {
        const project = String(req.body.project ?? "");
        await core.invite(me, { project, email: String(req.body.email ?? "") });
        note("invited", { person: me.id, project });
        res.redirect(303, `${QB}/board/${encodeURIComponent(project)}#people`);
      },
      { action: true },
    ),
  );

  router.post(
    `${QB}/people/cancel`,
    form,
    signedIn(
      async (req, res, { me }) => {
        const project = String(req.body.project ?? "");
        await core.cancelInvite(me, { project, email: String(req.body.email ?? "") });
        note("invite_cancelled", { person: me.id, project });
        res.redirect(303, `${QB}/board/${encodeURIComponent(project)}#people`);
      },
      { action: true },
    ),
  );

  // Deleting asks twice: this page says what goes with the project, and its button is the second yes.
  async function confirmDelete(res, me, csrf, project) {
    const mine = (await core.listProjects(me)).find((p) => p.id === project);
    const title = mine?.title ?? project;
    const others = (await store.participantsByIds(mine?.members ?? [])).filter((x) => x.kind === "person" && x.id !== me.id).length;
    const count = (await store.filesFor(project)).length;
    const files = `${count} file${count === 1 ? "" : "s"}`;
    page(
      res,
      200,
      "Delete this project?",
      `<h1>Delete “${esc(title)}”?</h1>
<p>${others ? `<strong>${others} other ${others === 1 ? "person is" : "people are"} in this project, and it is deleted for them too.</strong> ` : "You are the last person in this project. "}Deleting it removes every card, topic and post in it, its registry, and any invites still waiting. This cannot be undone.</p>
${count ? `<p><strong>It holds ${files}, counting archived ones. They and every older version are deleted too,</strong> and this may be the only copy.</p><a class="btn" href="${QB}/board/${esc(project)}/export">Download everything first</a>` : ""}
<form method="post" action="${QB}/people/delete"><input type="hidden" name="csrf" value="${esc(csrf)}"><input type="hidden" name="project" value="${esc(project)}"><input type="hidden" name="files" value="${count}">
<button${count ? ' class="quiet"' : ""} name="confirm" value="delete">Delete the project${count ? ` and its ${files}` : ""}</button></form>
<a class="btn quiet" href="${QB}/board/${esc(project)}">Keep it</a>`,
    );
  }
  const asksAgain = (err) => err?.code === "last_person" || err?.code === "has_files";

  router.post(
    `${QB}/people/leave`,
    form,
    signedIn(
      async (req, res, { me, csrf }) => {
        const project = String(req.body.project ?? "");
        try {
          await core.leaveProject(me, { project });
        } catch (err) {
          // The last person cannot leave, only delete.
          if (!asksAgain(err)) throw err;
          return confirmDelete(res, me, csrf, project);
        }
        note("left_project", { person: me.id, project });
        res.redirect(303, QB);
      },
      { action: true },
    ),
  );

  router.post(
    `${QB}/people/delete`,
    form,
    signedIn(
      async (req, res, { me, csrf }) => {
        const project = String(req.body.project ?? "");
        try {
          await core.deleteProject(me, { project, confirm: req.body.confirm === "delete", confirmFiles: req.body.files });
        } catch (err) {
          if (!asksAgain(err)) throw err;
          return confirmDelete(res, me, csrf, project);
        }
        note("project_deleted", { person: me.id, project });
        res.redirect(303, QB);
      },
      { action: true },
    ),
  );

  router.post(
    `${QB}/people/owner`,
    form,
    signedIn(
      async (req, res, { me }) => {
        const project = String(req.body.project ?? "");
        const { owner } = await core.transferOwner(me, { project, to: String(req.body.person ?? "") });
        note("owner_changed", { person: me.id, project, owner });
        res.redirect(303, `${QB}/board/${encodeURIComponent(project)}#people`);
      },
      { action: true },
    ),
  );

  router.post(
    "/account/agents",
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
        res.redirect(303, "/agents");
      },
      { action: true },
    ),
  );

  router.post(
    "/account/tools",
    form,
    signedIn(
      async (req, res, { me }) => {
        const key = String(req.body.tool ?? "");
        const on = req.body.on === "1";
        // set() refuses a tool this person is not offered.
        if (tools && (await tools.set(me.id, key, on))) note("tool_switched", { person: me.id, tool: key, on });
        res.redirect(303, "/gadgets");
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
    sessionOf, // for the company page, which shows who is signed in
    mount(app) {
      app.use(router);
    },
  };
}
