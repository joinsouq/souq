// /api/admin/*: the Deal Desk behind joinsouq.com/admin. Team only.
//
//   GET   me                 who's signed in (or what the sign-in page needs)
//   POST  session            trade a Google sign-in for a session cookie
//   POST  logout
//   GET   deals              every deal
//   POST  deals              add a deal
//   GET   deals/:id          one deal with its history
//   PATCH deals/:id          change a deal
//   POST  deals/:id/upload-page  set up their Drive folder, Asana card and upload link, whichever are missing
//                            (body { send: true } also emails the founder the link, once)
//   POST  deals/:id/notes    add a note
//   POST  deals/:id/draft    Claude drafts a follow-up email (shown, never sent)
//   GET   gmail/start        begin connecting the signed-in person's Gmail
//   GET   gmail/callback     Google sends them back here
//   POST  gmail/disconnect   forget the connection and that mailbox's threads
//   POST  gmail/sync         check my mailbox now
//   POST  gmail/draft        save a reply in my Gmail drafts (never sends)
//   GET   inbox              my email threads waiting for a decision (private to me)
//   POST  threads/:id/deal   add a thread as a new deal, or link it to an existing one
//   POST  threads/:id/ignore not a deal
//   POST  threads/:id/mute   never show me this sender again
//   POST  threads/:id/done   the outstanding item on a linked email is handled (body: { mailbox })
//   GET   brief              what needs someone today, from what Claude read in the emails
//   GET   capital            every capital request, the totals, and capital deals with no request yet
//   POST  capital            log a request (body: { deal_id, title, amount, kind, purpose, sheet_url, notes })
//   PATCH capital/:id        edit it, or move it: requested > diligence > approved > sent, or declined
//   GET   capital/:id/emails the client's own emails, for the request panel
//   POST  capital/skip       set aside a money ask spotted in email (body: { mailbox, thread_id })
//   GET   capital/portfolio  every funded company with its totals and health; capital/portfolio/:dealId its fundings
//   PATCH capital/company/:dealId  a company's health, note, sector and access checklist
//   GET   capital/export     the whole portfolio as a spreadsheet (CSV), one row per funding
//   POST  capital/funding    record money already sent, in one step (body: { company or deal_id, sent_on, amount, structure, ... })
//   POST  capital/company    add a company to the portfolio (body: { company, sector, health })
//   GET   capital/companies  every company on the desk by name, for the picker
//   DELETE capital/:id       take out a request or funding added by mistake
//   POST  chat/sources       what Claude can see for one client: Drive files, Asana card, emails (body: { deal_id })
//   POST  chat               ask Claude about one client, or across all (body: { deal_id | null, messages, keep })
//   POST  import-asana       bring the desk in line with Asana's Customer Pipeline: add
//                            missing cards, and follow each card's column, waiting-on,
//                            assignee and due date
//
// Everything except me/session/logout needs a signed-in team member
// (ADMIN_EMAILS). Deals live in the souq-deals database (the DB binding).

import { bindEnv } from "../../_lib/env.js";
import { adminList, isAdmin, verifyGoogleToken, newSession, readSession, cookieFrom, sessionCookie } from "../../_lib/adminAuth.js";
import { listDeals, getDeal, createDeal, updateDeal, addNote, logEvent, syncCard, cleanInput, draftPrompt, parseDraft, DealError, type Db } from "../../_lib/deals.js";
import { listPipelineCards, askClaude, askClaudeChat, getTask, taskComments, saveDoc, siteOrigin } from "../../_lib/services.js";
import { enqueue } from "../../_lib/jobs.js";
import { mirrorToAsana, mirrorContact, requestDocs, setUpDeal, capitalMoved, type SetupContext, checkMail, checkCalls, callsOn, addCallNotes, filesFor, folderCandidates, suggestFor } from "../../_lib/deskwork.js";
import { listOpenFollowups, listDealFollowups, doneFollowup } from "../../_lib/calls.js";
import { docSlotsFor } from "../../../artifacts/souq-capital/src/intake/forms.js";
import { TeamworkError, addComment, editComment, deleteComment, pinComment, mentionsFor, dealTodos, addTodo, updateTodo, deleteTodo, todosFor, activityCounts } from "../../_lib/teamwork.js";
import { CapitalError, approverList, canDecide, createRequest, updateRequest, listRequests, listDealRequests, capitalTotals, requestLines, listMoneyAsks, settleMoneyAsk, clientEmails, portfolio, companyFundings, updateHealth, portfolioCsv, recordFunding, addCompany, deleteRequest, companyNames, type CapitalRequest } from "../../_lib/capital.js";
import { filesToBlocks, loadSkill, type Block } from "../../_lib/underwrite.js";
import { ChatError, cleanMessages, driveRef, readable, folderGuess, pickPrompt, parsePick, parseSkill, isSkill, withSkill, SKILLS, filesToOpen, clientPack, allClientsPack, chatSystem, type DocFile, type SkillName } from "../../_lib/chat.js";
import {
  MailError, type MailConfig, authUrl, signState, readState, exchangeCode, accessToken, profileEmail, revoke, unseal,
  getMailbox, listMailboxes, saveMailbox, deleteMailbox, listInbox, listDealThreads, inboxCount, linkThread, ignoreThread, saveGuess,
  syncMailbox, guessPrompt, parseGuesses, saveDraft, ownsThread, unjudged, muteSender, inboxPlace, dealThreadsToRead, saveReading, clearOwe, fetchTexts, readPrompt, parseReadings, buildBrief, listRecentDealThreads,
} from "../../_lib/mail.js";

type Env = { DB?: Db; GOOGLE_CLIENT_ID?: string; GOOGLE_CLIENT_SECRET?: string; ADMIN_EMAILS?: string; INTAKE_SECRET?: string; ASANA_TOKEN?: string; [k: string]: unknown };

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });

export const onRequest: PagesFunction<Env> = async ({ request, env, params, waitUntil }) => {
  bindEnv(env);
  const route = ([] as string[]).concat(params.route || []);
  const [head, id, tail] = route;
  const method = request.method;
  const url = new URL(request.url);

  // Changes must come from our own pages, as JSON.
  if (method !== "GET") {
    const origin = request.headers.get("origin");
    if (!origin || new URL(origin).host !== url.host) return json(403, { error: "This request didn't come from the Deal Desk." });
    if (!/^application\/json/i.test(request.headers.get("content-type") || "")) return json(415, { error: "Send JSON." });
  }

  const secret = env.INTAKE_SECRET || "";
  // For giving a deal its Drive folder, Asana card and upload link (see setUpDeal).
  const ctx: SetupContext = { origin: siteOrigin(request.headers), enqueue: (job) => enqueue(env, waitUntil, job) };
  const team = adminList(env.ADMIN_EMAILS);
  const missing = [!env.GOOGLE_CLIENT_ID && "GOOGLE_CLIENT_ID", !team.length && "ADMIN_EMAILS", !secret && "INTAKE_SECRET", !env.DB && "the souq-deals database (DB)"].filter(Boolean);

  // Email: needs the Google client's secret as well as its ID (see DEPLOY.md, "Email").
  const mail: MailConfig | null = env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && secret ? { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET, secret } : null;
  const teamDomains = [...new Set(team.map((e) => e.split("@")[1]))];
  const mailReturn = `${url.origin}/api/admin/gmail/callback`;
  const backToDesk = (result: string) => new Response(null, { status: 302, headers: { location: `/admin?mail=${result}`, "cache-control": "no-store" } });

  try {
    const body = method === "GET" ? {} : ((await request.json().catch(() => ({}))) as Record<string, unknown>);

    // Google sends the person back here. This arrives from google.com, so the
    // browser leaves our session cookie out; the signed "state" says who it is.
    if (head === "gmail" && id === "callback" && method === "GET") {
      const who = await readState(secret, url.searchParams.get("state"));
      if (!who || !isAdmin(who, env.ADMIN_EMAILS) || !mail || !env.DB) return backToDesk("failed");
      const code = url.searchParams.get("code");
      if (!code) return backToDesk("cancelled");
      try {
        const tokens = await exchangeCode(fetch, mail, code, mailReturn);
        // They must connect the mailbox they're signed in to the desk with, not another one.
        if ((await profileEmail(fetch, tokens.accessToken)) !== who) {
          await revoke(fetch, tokens.refreshToken);
          return backToDesk("wrong-account");
        }
        await saveMailbox(env.DB, mail, who, tokens.refreshToken);
        return backToDesk("connected");
      } catch (e) {
        console.error("gmail connect failed", who, e);
        return backToDesk("failed");
      }
    }

    // ---- Sign-in ---------------------------------------------------------
    const session = await readSession(cookieFrom(request.headers.get("cookie")), secret);
    const me = session && isAdmin(session, env.ADMIN_EMAILS) ? session : null;

    if (head === "me" && method === "GET") {
      if (missing.length) return json(503, { error: "The Deal Desk isn't set up yet.", missing });
      if (!me) return json(401, { clientId: env.GOOGLE_CLIENT_ID });
      return json(200, { email: me, team, mail: await mailStatus(env.DB, me, Boolean(mail)), calls: callsOn() });
    }
    if (head === "session" && method === "POST") {
      if (missing.length) return json(503, { error: "The Deal Desk isn't set up yet.", missing });
      const user = await verifyGoogleToken(String(body.credential || ""), env.GOOGLE_CLIENT_ID!);
      if (!user) return json(401, { error: "Google sign-in didn't go through. Try again." });
      if (!isAdmin(user.email, env.ADMIN_EMAILS)) {
        console.warn("deal desk: sign-in refused", user.email);
        return json(403, { error: `${user.email} doesn't have access to the Deal Desk. Sign in with your Souq email.` });
      }
      // The same answer "me" gives, so the desk knows about Gmail and calls straight after signing in, not only after a reload.
      return json(200, { email: user.email, team, mail: await mailStatus(env.DB, user.email, Boolean(mail)), calls: callsOn() }, { "set-cookie": sessionCookie(await newSession(user.email, secret)) });
    }
    if (head === "logout" && method === "POST") return json(200, { ok: true }, { "set-cookie": sessionCookie("") });

    if (!me) return json(401, { error: "Sign in first." });
    const db = env.DB;
    if (!db) return json(503, { error: "The Deal Desk isn't set up yet.", missing });

    // ---- Deals -------------------------------------------------------------
    if (head === "deals" && !id) {
      if (method === "GET") {
        // Each deal with how many comments and open to-dos it has, for the Board's cards.
        const [deals, counts] = await Promise.all([listDeals(db), activityCounts(db).catch(() => ({} as Record<string, object>))]);
        return json(200, { deals: deals.map((d) => ({ ...d, ...(counts[d.id] || {}) })) });
      }
      if (method === "POST") {
        const deal = await createDeal(db, cleanInput(body, team), me);
        // A funding deal is a capital request: it starts in the Capital stream, the same as one from the website.
        if (deal.kind === "capital" && !["live", "passed", "rejected"].includes(deal.stage)) {
          await createRequest(db, { deal_id: deal.id, kind: "application", amount: deal.amount, title: deal.ask || "Funding application" }, me).catch((e) => console.error("capital request add failed", e));
        }
        // The same start a website application gets: Drive folder, Asana card, upload link. The deal is already saved, so
        // if Drive or Asana is down it still stands, and the deal shows a button to try again.
        if (!["live", "passed", "rejected"].includes(deal.stage)) return json(201, await setUpDeal(db, deal.id, me, ctx));
        return json(201, { deal });
      }
    }
    if (head === "deals" && id && !tail) {
      if (method === "GET") return json(200, { ...(await getDeal(db, id)), threads: await dealThreads(db, id, me), followups: await dealTodos(db, id), capital: await listDealRequests(db, id).catch(() => []) });
      if (method === "PATCH") {
        const { deal, changed } = await updateDeal(db, id, cleanInput(body, team), me);
        // Into "Documents requested": the founder is emailed their upload link, once. The desk sends it itself when it
        // can, and marks the Asana card before the card moves so the card's own trigger doesn't send a second one.
        const docs = changed.includes("stage") && deal.stage === "documents" ? await requestDocs(db, deal, me, ctx) : null;
        const asana = await mirrorToAsana(db, deal, changed);
        await mirrorContact(db, deal, changed);
        return json(200, { ...(await getDeal(db, id)), threads: await dealThreads(db, id, me), followups: await dealTodos(db, id), capital: await listDealRequests(db, id).catch(() => []), asana, docs });
      }
    }
    if (head === "deals" && id && tail === "upload-page" && method === "POST") {
      let docs: string | null = null;
      const { setup } = await setUpDeal(db, id, me, ctx);
      if (body.send === true) {
        // Sending it is what "Documents requested" means, so a deal that isn't that far yet moves there.
        const { deal } = await getDeal(db, id);
        if (deal.upload_link && deal.contact_email && (deal.stage === "new" || deal.stage === "intro")) {
          const moved = await updateDeal(db, id, { stage: "documents" }, me);
          docs = await requestDocs(db, moved.deal, me, ctx);
          await mirrorToAsana(db, moved.deal, moved.changed);
        } else docs = await requestDocs(db, deal, me, ctx);
      }
      return json(200, { ...(await getDeal(db, id)), capital: await listDealRequests(db, id).catch(() => []), setup, docs });
    }
    // ---- Comments and to-dos on a deal ----
    //   POST   deals/:id/notes              a comment (@mentions a teammate by first name)
    //   PATCH  deals/:id/notes/:n           change your own comment;  DELETE: delete it
    //   POST   deals/:id/notes/:n/pin       pin or unpin (body: { pinned })
    //   POST   deals/:id/todos              a to-do (body: { text, owner, due })
    //   PATCH  todos/:n                     change or tick off a to-do (body: { text, owner, due, done });  DELETE: delete one you added
    //   GET    mine                         your open to-dos and recent mentions, for Today
    if (head === "deals" && id && tail === "notes") {
      const n = Number(route[3]);
      if (!route[3] && method === "POST") return json(201, { events: await addComment(db, id, body.text, me, team) });
      if (n && !route[4] && method === "PATCH") return json(200, { events: await editComment(db, id, n, body.text, me, team) });
      if (n && !route[4] && method === "DELETE") return json(200, { events: await deleteComment(db, id, n, me) });
      if (n && route[4] === "pin" && method === "POST") return json(200, { events: await pinComment(db, id, n, body.pinned !== false, me) });
    }
    if (head === "deals" && id && tail === "todos" && method === "POST") return json(201, { followups: await addTodo(db, id, body, me, team) });
    if (head === "todos" && id) {
      if (method === "PATCH") return json(200, { followups: await updateTodo(db, Number(id), body, me, team) });
      if (method === "DELETE") return json(200, { followups: await deleteTodo(db, Number(id), me) });
    }
    if (head === "mine" && method === "GET") {
      const [todos, mentions] = await Promise.all([todosFor(db, me), mentionsFor(db, me)]);
      return json(200, { todos, mentions });
    }

    // ---- Capital: every request for money, from the ask to the wire ----
    if (head === "capital") {
      // Who may approve, decline and mark money sent. Not set: everyone on the desk. Only people on the desk ever count.
      const approvers = approverList(env.CAPITAL_APPROVERS).filter((e) => team.includes(e));
      if (!id && method === "GET") {
        const [requests, deals, asks] = await Promise.all([listRequests(db), listDeals(db), listMoneyAsks(db).catch(() => [])]);
        const has = new Set(requests.map((r) => r.deal_id));
        return json(200, {
          requests, totals: capitalTotals(requests), can_decide: canDecide(me, approvers), approvers, asks,
          // Funding deals that are open on the desk and have no request logged yet.
          unstarted: deals.filter((d) => d.kind === "capital" && !["passed", "rejected", "live"].includes(d.stage) && !has.has(d.id)).map((d) => ({ id: d.id, company: d.company, amount: d.amount, stage: d.stage, ask: d.ask })),
        });
      }
      if (!id && method === "POST") {
        const request = await createRequest(db, body as { deal_id: string }, me);
        // Logged from an email: that ask is settled, so it leaves the "Spotted in email" list.
        const from = (body as { from_thread?: { mailbox?: string; thread_id?: string } }).from_thread;
        if (from?.mailbox && from.thread_id) await settleMoneyAsk(db, from.mailbox, from.thread_id, `${request.title} (logged)`).catch(() => {});
        return json(201, { request });
      }
      if (id === "portfolio" && method === "GET") {
        if (route[2]) return json(200, { fundings: await companyFundings(db, route[2]) });
        return json(200, { companies: await portfolio(db) });
      }
      if (id === "funding" && method === "POST") return json(201, { request: await recordFunding(db, body, me, approvers) });
      if (id === "company" && !route[2] && method === "POST") return json(201, await addCompany(db, body, me));
      if (id === "companies" && method === "GET") return json(200, { companies: await companyNames(db) });
      if (id && !route[2] && method === "DELETE") return json(200, { removed: (await deleteRequest(db, id, me, approvers)).id });
      if (id === "company" && route[2] && method === "PATCH") return json(200, { company: await updateHealth(db, route[2], body, me) });
      if (id === "export" && method === "GET") {
        return new Response(await portfolioCsv(db), { headers: {
          "content-type": "text/csv; charset=utf-8", "cache-control": "no-store",
          "content-disposition": `attachment; filename="Souq Capital portfolio ${new Date().toISOString().slice(0, 10)}.csv"`,
        } });
      }
      if (id === "skip" && method === "POST") {
        const b = body as { mailbox?: string; thread_id?: string };
        await settleMoneyAsk(db, String(b.mailbox || ""), String(b.thread_id || ""), "set aside");
        return json(200, { ok: true });
      }
      if (id && route[2] === "emails" && method === "GET") {
        const r = await db.prepare("SELECT deal_id FROM capital_requests WHERE id = ?").bind(id).first<{ deal_id: string }>();
        if (!r) return json(404, { error: "That request isn't there any more." });
        return json(200, { emails: await clientEmails(db, r.deal_id) });
      }
      if (id && method === "PATCH") {
        const before = await db.prepare("SELECT * FROM capital_requests WHERE id = ?").bind(id).first<CapitalRequest>();
        const request = await updateRequest(db, id, body, me, approvers);
        // A first application brings its deal, Asana card and founder email along; a draw emails its own upload request.
        const sync = before ? await capitalMoved(db, before, request, me, ctx).catch((e) => { console.error("capital sync failed", id, e); return { docs: "failed", asana: null }; }) : { docs: null, asana: null };
        return json(200, { request, ...sync });
      }
    }

    // Fill in the blanks: what this deal is missing, Claude's suggestions, and candidate Drive folders. Saves nothing.
    if (head === "deals" && id && tail === "suggest" && method === "POST") return json(200, await suggestFor(db, id, team));

    // Call notes pasted onto a deal: the follow-ups are filed and the notes kept as a note.
    if (head === "deals" && id && tail === "call" && method === "POST") {
      const r = await addCallNotes(db, id, body.text, me, team);
      if (r.error) return json(r.error.startsWith("Paste") ? 400 : 502, { error: r.error });
      return json(201, { ...r, ...(await getDeal(db, id)), followups: await listDealFollowups(db, id) });
    }
    // A follow-up from a call is done (or, with { done: false }, put back). Either person can tick it.
    if (head === "followups" && id && tail === "done" && method === "POST") {
      const row = await doneFollowup(db, Number(id), me, body.done !== false);
      if (!row) return json(404, { error: "That follow-up isn't there any more." });
      if (body.done !== false) await logEvent(db, row.deal_id, me, `Done: ${row.text}`).catch(() => {});
      return json(200, { ok: true, followups: await dealTodos(db, row.deal_id) });
    }
    // New calls from Granola, read now instead of waiting for the hourly check.
    if (head === "calls" && id === "sync" && method === "POST") {
      if (!callsOn()) return json(200, { on: false });
      try { return json(200, { on: true, ...(await checkCalls(db, team)) }); }
      catch (e) { console.error("calls check failed", e); return json(200, { on: true, error: e instanceof Error ? e.message : "Granola couldn't be reached." }); }
    }

    if (head === "deals" && id && tail === "draft" && method === "POST") {
      const { deal, events } = await getDeal(db, id);
      const today = /^\d{4}-\d{2}-\d{2}$/.test(String(body.today)) ? String(body.today) : new Date().toISOString().slice(0, 10);
      // What Claude read in the deal's emails, so the draft answers what was actually asked.
      const emails = (await listDealThreads(db, id).catch(() => [])).filter((t) => t.gist || t.owe).map((t) =>
        `${(t.last_at || "").slice(0, 10)} "${t.subject || ""}": ${t.gist || ""}${t.owe ? ` Still outstanding (${t.owe_side === "us" ? "ours to do" : "theirs to do"}): ${t.owe}` : ""}`);
      const { system, user } = draftPrompt(deal, events, me, today, emails);
      let text: string | null;
      try {
        text = await askClaude(system, user);
      } catch (e) {
        console.error("draft failed", id, e);
        return json(502, { error: "Claude couldn't write the draft just now. Try again in a minute." });
      }
      if (!text) return json(503, { error: "Claude isn't connected on this site, so drafts are off." });
      return json(200, { ...parseDraft(text), to: deal.contact_email });
    }

    // ---- Email ---------------------------------------------------------------
    if (head === "gmail" && id === "start" && method === "GET") {
      if (!mail) return backToDesk("setup");
      return new Response(null, { status: 302, headers: { location: authUrl(mail, mailReturn, await signState(secret, me), me), "cache-control": "no-store" } });
    }
    // ---- Ask: a chat with Claude, one client at a time ----
    if (head === "chat" && method === "POST") {
      const dealId = body.deal_id ? String(body.deal_id) : null;
      const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });

      // The client's files come from their own Drive link and nowhere else (filesFor). That list is the only thing Claude can open.

      // Keep an answer: as a note on the deal, or as a Google Doc in the client's Drive folder.
      if (id === "save") {
        const { deal } = await getDeal(db, String(dealId || ""));
        const text = String(body.text ?? "").trim();
        if (!text) return json(400, { error: "There's nothing to save." });
        const title = String(body.title ?? "").replace(/\s+/g, " ").trim().slice(0, 70) || "Answer";
        if (body.to === "drive") {
          const ref = driveRef(deal.drive_url);
          if (ref?.kind !== "folder") return json(400, { error: "Link this client's Drive folder on the deal first, then it can be saved there." });
          let url: string;
          try { url = await saveDoc(`Ask Claude: ${title} (${today})`, `${title}\n${deal.company}, ${today}. Written by Claude in the Deal Desk for ${me}. A first pass for the team, not a decision.\n\n${text}`.slice(0, 200_000), ref.id); }
          catch (e) { console.error("ask save to drive failed", deal.id, e); return json(502, { error: "Couldn't save to their Drive folder. It may sit outside the Souq Clients drive." }); }
          await logEvent(db, deal.id, me, `Saved an Ask answer to their Drive folder: "${title}"`).catch(() => {});
          return json(201, { ok: true, url });
        }
        await addNote(db, deal.id, `From Ask (${title}):\n\n${text}`.slice(0, 4000), me);
        return json(201, { ok: true, cut: text.length + title.length + 16 > 4000 });
      }

      if (id === "sources") {
        const { deal, events } = await getDeal(db, String(dealId || ""));
        const { files, problem } = await filesFor(deal.drive_url, deal.id);
        // No folder linked yet: offer the one its linked document sits in, and ones in the shared drive that carry the company's name.
        const candidates = await folderCandidates(deal);
        return json(200, {
          drive: { url: deal.drive_url, kind: driveRef(deal.drive_url)?.kind || null, problem, files: files.map((f) => ({ id: f.id, path: f.path, readable: readable(f) })), candidates },
          asana: deal.asana_url, emails: (await listDealThreads(db, deal.id).catch(() => [])).length, notes: events.filter((e) => e.kind === "note").length,
        });
      }

      let messages;
      try { messages = cleanMessages(body.messages); } catch (e) { if (e instanceof ChatError) return json(400, { error: e.message }); throw e; }
      const question = messages[messages.length - 1].content;
      const lead: Block[] = [];
      let system: string;
      let opened: DocFile[] = [];
      let skipped: string[] = [];
      // A skill chosen earlier in this conversation stays in use for the follow-ups.
      let skill: SkillName | null = isSkill(body.skill) ? body.skill : null;

      if (!dealId) {
        const threads = await listRecentDealThreads(db).catch(() => []);
        lead.push({ type: "text", text: allClientsPack(await listDeals(db), threads, today) });
        system = chatSystem(me, null, [], []);
      } else {
        const { deal, events } = await getDeal(db, dealId);
        const [{ files }, emails, asana] = await Promise.all([
          filesFor(deal.drive_url, deal.id),
          listDealThreads(db, deal.id).catch(() => []),
          deal.asana_gid && env.ASANA_TOKEN
            ? Promise.all([getTask(deal.asana_gid), taskComments(deal.asana_gid)]).then(([t, comments]) => ({ notes: String(t?.notes || ""), comments })).catch((e) => { console.error("chat: asana failed", e); return null; })
            : Promise.resolve(null),
        ]);
        // A quick first pass decides two things for this question: which files to open (all of them when there are
        // only a few) and whether it is work one of Souq's own skills covers (underwriting and due diligence, proposals).
        const canOpen = files.filter(readable);
        const p = pickPrompt(deal.company, question, canOpen, Array.isArray(body.keep) ? body.keep.map(String) : [], skill);
        const choice = (await askClaude(p.system, p.user).catch(() => null)) || "";
        const picked = canOpen.length > 4 ? parsePick(choice, canOpen) : canOpen;
        skill = parseSkill(choice) || skill;
        opened = filesToOpen(files, picked, body.keep);
        const read = await filesToBlocks(opened, "", { binary: 14 * 1024 * 1024, text: 300_000 });
        skipped = read.skipped;
        opened = opened.filter((f) => !skipped.some((s) => s.startsWith(f.name)));
        // The documents Souq asks this kind of client for, so "what's still missing?" has something to check the folder against.
        const path = deal.kind === "3pl" ? "3pl" : deal.kind === "accelerator" ? "accelerator" : deal.kind === "capital" ? "funding" : null;
        const checklist = path ? docSlotsFor(path).map((d) => `- ${d.label}${d.required ? " (required)" : " (optional)"}`) : [];
        const money = await listDealRequests(db, deal.id).catch(() => []);
        const asked = [
          money.length ? `<capital_requests newest_first="true">\n${requestLines(money).join("\n")}\n</capital_requests>` : "",
          checklist.length ? `<documents_souq_asks_for kind="${path}">\n${checklist.join("\n")}\n</documents_souq_asks_for>` : "",
          deal.docs_sent_at ? `<document_request>Their upload link was emailed to them on ${deal.docs_sent_at.slice(0, 10)}. Uploads land in the Documents subfolder of their Drive folder.</document_request>` : checklist.length ? "<document_request>Their upload link has not been emailed to them yet.</document_request>" : "",
        ].filter(Boolean).join("\n\n");
        lead.push({ type: "text", text: [clientPack(deal, events, emails, asana, files, today), asked].filter(Boolean).join("\n\n") }, ...read.blocks);
        system = chatSystem(me, deal.company, opened.map((f) => f.path), skipped);
        if (skill) {
          const text = await loadSkill(skill).catch((e) => { console.error("chat: skill load failed", skill, e); return null; });
          if (text) system = withSkill(system, skill, text);
          else skill = null; // not in the "_Souq skills" folder: answer without it rather than pretend
        }
      }

      // The material rides along with the first question, so follow-ups in the same conversation keep it in view.
      const turns = messages.map((m, n) => ({ role: m.role, content: n === 0 ? [...lead, { type: "text", text: m.content }] : m.content }));
      let reply: string | null;
      try {
        reply = await askClaudeChat(system, turns, skill ? 8000 : 3000);
      } catch (e) {
        console.error("chat failed", dealId, e);
        const big = /413|too large|too long|exceed/i.test(String(e));
        return json(502, { error: big ? "Those files are too big to read in one go. Ask about one document at a time." : "Claude couldn't answer just now. Try again in a minute." });
      }
      if (!reply) return json(503, { error: "Claude isn't connected on this site, so Ask is off." });
      return json(200, { reply, opened: opened.map((f) => ({ id: f.id, path: f.path })), skipped, skill: skill ? { name: skill, label: SKILLS[skill].label } : null });
    }

    // The brief and ticking an item off work for the whole team, whether or not your own Gmail is connected.
    if (head === "brief" && method === "GET") {
      const inbox = (await getMailbox(db, me)) ? await listInbox(db, me) : [];
      return json(200, { items: buildBrief(await listDeals(db), await listRecentDealThreads(db), inbox, me, Date.now(), await listOpenFollowups(db).catch(() => [])) });
    }
    if (head === "threads" && id && tail === "done" && method === "POST") {
      // A linked email is shared with the team, so either person can tick its outstanding item off.
      const mailbox = String(body.mailbox || me).toLowerCase();
      if (!adminList(env.ADMIN_EMAILS).includes(mailbox)) return json(404, { error: "That email isn't on a deal any more." });
      try {
        const dealId = await clearOwe(db, mailbox, id);
        if (dealId) await logEvent(db, dealId, me, "Marked an outstanding email item as handled");
      } catch (e) { if (e instanceof MailError) return json(404, { error: e.message }); throw e; }
      return json(200, { ok: true });
    }
    if (head === "gmail" || head === "inbox" || head === "threads") {
      if (!mail) return json(503, { error: "Email isn't set up on this site yet." });
      const box = await getMailbox(db, me);

      if (head === "gmail" && id === "disconnect" && method === "POST") {
        if (box) {
          await revoke(fetch, await unseal(mail.secret, box.token).catch(() => ""));
          await deleteMailbox(db, me);
        }
        return json(200, { mail: await mailStatus(db, me, true) });
      }
      if (!box) return json(409, { error: "Connect your Gmail first.", connect: true });

      try {
        if (head === "gmail" && id === "sync" && method === "POST") {
          return json(200, { ...(await checkMail(db, mail, box, me, teamDomains)), mail: await mailStatus(db, me, true) });
        }
        if (head === "gmail" && id === "draft" && method === "POST") {
          const { deal } = await getDeal(db, String(body.deal_id || ""));
          const subject = String(body.subject || "").trim().slice(0, 300);
          const text = String(body.body || "").trim();
          if (!text || text.length > 20000) return json(400, { error: "Write the email first." });
          const saved = await saveDraft(db, fetch, mail, box, { to: deal.contact_email || "", subject: subject || `Following up: ${deal.company}`, body: text, dealId: deal.id });
          await logEvent(db, deal.id, me, saved.replied ? "Saved a reply to Gmail drafts" : "Saved a new email to Gmail drafts");
          return json(200, saved);
        }
        if (head === "inbox" && method === "GET") return json(200, { threads: (await listInbox(db, me)).map(publicThread) });
        if (head === "threads" && id && tail === "mute" && method === "POST") {
          const row = (await listInbox(db, me)).find((t) => t.thread_id === id);
          if (!row?.from_email) return json(404, { error: "That email isn't in your Inbox any more." });
          await muteSender(db, me, row.from_email);
          return json(200, { ok: true, sender: row.from_email });
        }
        if (head === "threads" && id && tail === "ignore" && method === "POST") {
          await ignoreThread(db, me, id);
          return json(200, { ok: true });
        }
        if (head === "threads" && id && tail === "deal" && method === "POST") {
          // Only your own mail, and checked first so a refused request never leaves a stray deal behind.
          if (!(await ownsThread(db, me, id))) return json(404, { error: "That email isn't in your Inbox any more." });
          let dealId = String(body.deal_id || "");
          const isNew = !dealId;
          if (dealId) await getDeal(db, dealId);
          else dealId = (await createDeal(db, cleanInput(body.deal, team), me, { source: "email" })).id;
          const row = await linkThread(db, me, id, dealId);
          // A deal with no contact yet takes the email's sender as its contact, so their next email links itself.
          const linked = (await getDeal(db, dealId)).deal;
          if (!linked.contact_email && row.from_email) {
            const learned = await updateDeal(db, dealId, { contact_email: row.from_email, ...(linked.contact_name || !row.from_name ? {} : { contact_name: row.from_name }) }, me);
            await mirrorContact(db, learned.deal, learned.changed);
          }
          // A new deal gets its Drive folder, Asana card and upload link, now that its contact is known.
          if (isNew && !["live", "passed", "rejected"].includes(linked.stage)) await setUpDeal(db, dealId, me, ctx);
          return json(201, await getDeal(db, dealId));
        }
      } catch (e) {
        if (e instanceof MailError && e.kind === "reconnect") {
          await db.prepare("UPDATE mailboxes SET error = ? WHERE email = ?").bind("reconnect", me).run();
          return json(409, { error: "Gmail needs connecting again.", connect: true });
        }
        if (e instanceof MailError) return json(e.kind === "missing" ? 404 : 502, { error: e.kind === "setup" ? "Email isn't set up on this site yet." : e.message });
        throw e;
      }
    }

    if (head === "import-asana" && method === "POST") {
      if (!env.ASANA_TOKEN) return json(503, { error: "Asana isn't connected on this site." });
      let added = 0;
      let updated = 0;
      for (const card of await listPipelineCards()) {
        if (card.completed) continue;
        const did = await syncCard(db, card, "Asana", { follow: true });
        if (did === "added") added++;
        if (did === "updated") updated++;
      }
      return json(200, { added, updated });
    }

    return json(404, { error: "Not found." });
  } catch (e) {
    if (e instanceof DealError || e instanceof CapitalError || e instanceof TeamworkError) return json(e.status, { error: e.message, errors: e.fields });
    console.error("deal desk error", method, route.join("/"), e);
    return json(500, { error: "Something went wrong on our side. Try again." });
  }
};

/**
 * While Asana is in use: a stage or whose-move change on a deal that has a
 * card is made on the card too, so the founder's progress page stays right.
 * A failure is written to the deal's history; the desk change still stands.
 */
// ---- Email helpers -------------------------------------------------------------

type ThreadOut = {
  id: string; mailbox: string; subject: string | null; from_name: string | null; from_email: string | null; snippet: string | null; last_at: string | null;
  last_from_me: boolean; messages: number; guess: string | null; guess_company: string | null; guess_why: string | null; guess_deal_id: string | null;
  /** Where it sits in the Inbox tab: reply | waiting | hidden, and for hidden ones, why. */
  place: string; hidden_why: string | null;
  /** From Claude's read of a linked thread: where it stands, and what is still outstanding and on whose side. */
  gist: string | null; owe: string | null; owe_side: string | null;
};
const firstNameOf = (email: string) => { const n = email.split("@")[0].split(/[._-]/)[0]; return n.charAt(0).toUpperCase() + n.slice(1); };
const publicThread = (t: Awaited<ReturnType<typeof listInbox>>[number]): ThreadOut => ({
  id: t.thread_id, mailbox: t.mailbox, subject: t.subject, from_name: t.from_name, from_email: t.from_email, snippet: t.snippet,
  last_at: t.last_at, last_from_me: Boolean(t.last_from_me), messages: t.messages, guess: t.guess, guess_company: t.guess_company, guess_why: t.guess_why, guess_deal_id: t.guess_deal_id,
  place: inboxPlace(t),
  gist: t.gist, owe: t.owe, owe_side: t.owe_side,
  hidden_why: t.recurring ? "Recurring report" : !t.direct ? "You're only copied" : t.guess === "not" ? t.guess_why || "Not about a deal" : null,
});

/** A deal's email threads from every connected mailbox. If the tables aren't there yet, the deal still opens. */
async function dealThreads(db: Db, dealId: string, _me: string): Promise<ThreadOut[]> {
  try {
    return (await listDealThreads(db, dealId)).map(publicThread);
  } catch {
    return [];
  }
}

/** What the desk shows about email for this person. Never throws: a missing table just means "not ready". */
async function mailStatus(db: Db | undefined, me: string, configured: boolean) {
  if (!db || !configured) return { ready: false, connected: false, inbox: 0, team: [] as { email: string; connected: boolean }[] };
  try {
    const boxes = await listMailboxes(db);
    const mine = boxes.find((b) => b.email === me);
    return {
      ready: true,
      connected: Boolean(mine) && mine!.error !== "reconnect",
      reconnect: mine?.error === "reconnect",
      synced_at: mine?.synced_at ?? null,
      inbox: mine ? await inboxCount(db, me) : 0,
      team: boxes.map((b) => ({ email: b.email, connected: b.error !== "reconnect" })),
    };
  } catch (e) {
    console.error("mail status failed (are the email tables there? run pnpm deals:migrate)", e);
    return { ready: false, connected: false, inbox: 0, team: [] };
  }
}
