// The Deal Desk's server-side work that more than one door leads to: the admin
// API (someone pressed a button) and the hourly background check both come here.

import { docSlotsFor } from "../../artifacts/souq-capital/src/intake/forms.js";
import {
  askClaude, askClaudeChat, moveTo, setWaitingOn, sectionForStage, getTask, updateNotes, comment, taskComments, listTree, fileMeta, searchFolders, folderUrl,
  createFolder, createTask, saveDoc, customFieldsFrom, waitingOnField, threePlOwner, sign,
} from "./services.js";
import type { Job } from "./jobs.js";
import { setUpClient, setupSaid, dealRecord, uploadPathFor, withContact, HOLD_MARK, type SetupResult } from "./setup.js";
import { documentsRequest, drawDocumentsRequest, sendEmail } from "./email.js";
import { filesToBlocks, type Block } from "./underwrite.js";
import { dealStageFor, type CapitalRequest } from "./capital.js";
import { listDeals, getDeal, updateDeal, logEvent, addNote, cleanInput, docsRequest, setDealMeta, SENT_MARK, type Db, type Deal } from "./deals.js";
import {
  syncMailbox, unjudged, dealThreadsToRead, fetchTexts, guessPrompt, parseGuesses, saveGuess, readPrompt, parseReadings, saveReading, listDealThreads,
  type MailConfig, type Mailbox,
} from "./mail.js";
import { syncCalls, callPrompt, parseCall, saveCallRead, listDealFollowups, type CallsResult } from "./calls.js";
import { clientPack, driveRef, readable, folderGuess, type DocFile } from "./chat.js";
import { tidyPrompt, parseSuggestions, gaps, type Suggestion } from "./tidy.js";

const firstNameOf = (email: string) => { const n = email.split("@")[0].split(/[._-]/)[0]; return n.charAt(0).toUpperCase() + n.slice(1); };
const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
const asanaOn = () => Boolean(process.env.ASANA_TOKEN);

// ---- Asana, while it's still in use ----------------------------------------------------

/** Moves the Asana card to match a change made on the desk. Never throws: a failure is noted on the deal. */
export async function mirrorToAsana(db: Db, deal: { id: string; asana_gid: string | null; stage: Parameters<typeof sectionForStage>[0]; ball: string }, changed: string[]) {
  if (!deal.asana_gid || !asanaOn() || !(changed.includes("stage") || changed.includes("ball"))) return "skipped";
  try {
    if (changed.includes("stage")) await moveTo(deal.asana_gid, await sectionForStage(deal.stage));
    if (changed.includes("ball")) await setWaitingOn(deal.asana_gid, deal.ball === "them" ? "Founder" : "Souq");
    return "updated";
  } catch (e) {
    console.error("asana mirror failed", deal.id, e);
    await logEvent(db, deal.id, "Deal Desk", "Couldn't update the Asana card. Move it by hand.").catch(() => {});
    return "failed";
  }
}

// ---- Setting up a client added on the desk --------------------------------------------------

/** What setting a client up needs from the request: the site's address, for the links, and the jobs queue. */
export type SetupContext = { origin: string; enqueue: (job: Job) => Promise<void> };

/**
 * Gives a deal added by hand what a website application gets: a Drive folder, an Asana card and the
 * founder's upload link, plus the cover sheet for Capital and Accelerator. Safe to run again: it only makes
 * what's missing. Emails nobody.
 */
export async function setUpDeal(db: Db, dealId: string, who: string, ctx: SetupContext): Promise<{ deal: Deal; setup: SetupResult }> {
  const setup = await setUpClient(db, dealId, {
    asana: asanaOn(),
    createFolder: (name) => createFolder(name),
    folderUsable: async (id) => {
      const f = (await fileMeta(id, "id,name,mimeType,driveId")) as { mimeType?: string; driveId?: string } | null;
      return f?.mimeType === "application/vnd.google-apps.folder" && f.driveId === process.env.GOOGLE_DRIVE_ID;
    },
    saveDoc,
    createCard: async (c) => createTask({
      name: c.name, notes: c.notes, section: await sectionForStage(c.stage),
      customFields: { ...customFieldsFrom(uploadPathFor(c.kind) || (c.kind === "services" ? "service" : "talk"), {}), ...waitingOnField(c.ball === "them" ? "Founder" : "Souq") },
      assignee: c.kind === "3pl" ? threePlOwner().asanaId : undefined,
    }),
    cardNotes: async (gid) => String(((await getTask(gid)) as { notes?: string }).notes || ""),
    updateNotes,
    uploadLink: (ref) => `${ctx.origin}/apply/documents?ref=${ref}&t=${sign(ref)}`,
    deskLink: (id) => `${ctx.origin}/admin?deal=${id}`,
  });
  const said = setupSaid(setup.made);
  if (said) await logEvent(db, dealId, who, said).catch(() => {});
  const { deal } = await getDeal(db, dealId);
  const path = uploadPathFor(deal.kind);
  if (setup.made.includes("card") && setup.folderId && deal.asana_gid && (path === "funding" || path === "accelerator")) {
    await ctx.enqueue({ kind: "coverSheet", taskGid: deal.asana_gid, folderId: setup.folderId, company: deal.company, path, applicationText: dealRecord(deal), answers: {} })
      .catch((e) => console.error("setup: cover sheet not queued", dealId, e));
  }
  return { deal, setup };
}

/** The upload page emails its code to the contact on the card, so a contact changed on the desk is changed there too. */
export async function mirrorContact(db: Db, deal: Deal, changed: string[]) {
  if (!deal.asana_gid || !asanaOn() || !deal.contact_email || !(changed.includes("contact_name") || changed.includes("contact_email"))) return;
  try {
    const notes = String(((await getTask(deal.asana_gid)) as { notes?: string }).notes || "");
    const next = withContact(notes, deal);
    if (next !== notes) await updateNotes(deal.asana_gid, next);
  } catch (e) {
    console.error("contact mirror failed", deal.id, e);
    await logEvent(db, deal.id, "Deal Desk", "Couldn't update the contact on the Asana card. Their upload page still sends its code to the old address: change it on the card.").catch(() => {});
  }
}

/** Emails a founder their upload link, setting up their upload page first when the deal doesn't have one. */
export async function requestDocs(db: Db, deal: Deal, who: string, ctx: SetupContext): Promise<string> {
  if (deal.docs_sent_at) return "sent";
  if (!uploadPathFor(deal.kind)) return sendDocsRequest(db, deal, who);
  // No address to send to. A website application's card may still have it, so that one gets its turn, as before.
  if (!deal.contact_email) return deal.asana_gid && deal.upload_link ? sendDocsRequest(db, deal, who) : "no-email";
  const ready = deal.upload_link ? deal : (await setUpDeal(db, deal.id, who, ctx)).deal;
  return ready.upload_link ? sendDocsRequest(db, ready, who) : "no-link";
}

// ---- Asking a founder for their documents ------------------------------------------------

/**
 * A deal has just moved to "Documents requested": email the founder their
 * private upload link, once.
 *
 * The desk sends it itself when it has the link and the founder's email. While
 * the deal still has an Asana card, the card is marked as sent FIRST, because
 * moving that card is what used to trigger this email: the mark is what stops
 * a second one. If the card can't be marked, the desk sends nothing and leaves
 * it to the card's own trigger, exactly as before.
 *
 * Returns: "emailed" | "sent" (already went out) | "no-link" | "no-email" | "asana" (left to the card) | "failed".
 */
export async function sendDocsRequest(db: Db, deal: Deal, who: string): Promise<string> {
  const plan = docsRequest(deal);
  // Already sent: nothing to do. Missing the link or the address: while the deal has an Asana card, the card's own
  // trigger still gets its turn when the card moves (it reads the link off the card), so that isn't reported as a gap.
  if (!plan.send) return plan.why === "sent" || !(deal.asana_gid && asanaOn()) ? plan.why : "asana";
  if (!process.env.RESEND_API_KEY) return "asana"; // the desk can't send email on this site: nothing changes
  const when = new Date().toLocaleString("en-US", { timeZone: "America/New_York", dateStyle: "medium", timeStyle: "short" });
  const card = deal.asana_gid && asanaOn() ? deal.asana_gid : null;
  let cardNotes: string | null = null;
  if (card) {
    try {
      cardNotes = String(((await getTask(card)) as { notes?: string }).notes || "");
      if (cardNotes.includes(SENT_MARK)) { await setDealMeta(db, deal.id, { docs_sent_at: new Date().toISOString() }); return "sent"; }
      await updateNotes(card, `${cardNotes.replace(HOLD_MARK, "").trimEnd()}\n\n${SENT_MARK}: ${plan.to}, ${when} ET (from the Deal Desk)`);
    } catch (e) {
      console.error("docs request: couldn't mark the card, leaving it to Asana", deal.id, e);
      return "asana";
    }
  }
  try {
    await sendEmail(documentsRequest({
      to: plan.to, name: plan.name, company: deal.company, link: plan.link,
      needed: docSlotsFor(plan.path).filter((s) => s.required).map((s) => s.label),
    }));
  } catch (e) {
    console.error("docs request email failed", deal.id, e);
    // Take the mark back off, so the card's own trigger can still send it when the card moves.
    if (card && cardNotes != null) await updateNotes(card, cardNotes).catch(() => {});
    await logEvent(db, deal.id, "Deal Desk", `Couldn't email ${plan.to} their upload link.`).catch(() => {});
    return "failed";
  }
  await setDealMeta(db, deal.id, { docs_sent_at: new Date().toISOString() });
  await logEvent(db, deal.id, who, `Emailed ${plan.to} their document upload link`).catch(() => {});
  if (card) {
    await comment(card, `Upload link emailed to ${plan.to} from the Deal Desk. They'll get a code to open it.`).catch(() => {});
    await setWaitingOn(card, "Founder").catch(() => {});
  }
  return "emailed";
}

// ---- Capital: a request moves, and its deal, card and founder follow ---------------------

/**
 * After a capital request moves on the Capital tab:
 * - a first application brings its deal (and the Asana card) along: Docs requested moves the deal to
 *   Documents requested, which emails the founder their upload link once, exactly as moving the deal does;
 *   Due diligence moves it to Diligence; Money sent makes it Live; Declined rejects it.
 * - a draw on a brand already funded leaves the deal and card where they are. Docs requested emails the
 *   founder the same private upload page, for this request.
 */
export async function capitalMoved(db: Db, before: CapitalRequest, r: CapitalRequest, who: string, ctx: SetupContext): Promise<{ docs: string | null; asana: string | null }> {
  if (before.status === r.status) return { docs: null, asana: null };
  const { deal } = await getDeal(db, r.deal_id);
  const stage = dealStageFor(r, deal.stage);
  if (stage) {
    const { deal: moved, changed } = await updateDeal(db, deal.id, { stage: stage as Deal["stage"] }, who);
    const docs = changed.includes("stage") && moved.stage === "documents" ? await requestDocs(db, moved, who, ctx) : null;
    return { docs, asana: await mirrorToAsana(db, moved, changed) };
  }
  if (r.status === "docs" && r.kind === "draw") {
    // A brand funded before the upload page existed gets one now.
    const ready = deal.upload_link || !deal.contact_email ? deal : (await setUpDeal(db, deal.id, who, ctx)).deal;
    return { docs: await sendDrawDocs(db, ready, r, who), asana: null };
  }
  return { docs: null, asana: null };
}

async function sendDrawDocs(db: Db, deal: Deal, r: CapitalRequest, who: string): Promise<string> {
  if (!deal.upload_link) return "no-link";
  if (!deal.contact_email) return "no-email";
  if (!process.env.RESEND_API_KEY) return "no-email-service";
  try {
    await sendEmail(drawDocumentsRequest({
      to: deal.contact_email, name: deal.contact_name || deal.company, company: deal.company, link: deal.upload_link,
      what: r.title, needed: docSlotsFor("funding").filter((s) => s.required).map((s) => s.label),
    }));
  } catch (e) {
    console.error("draw docs email failed", r.id, e);
    await logEvent(db, deal.id, "Deal Desk", `Couldn't email ${deal.contact_email} their upload link for: ${r.title}`).catch(() => {});
    return "failed";
  }
  await logEvent(db, deal.id, who, `Emailed ${deal.contact_email} their upload link for: ${r.title}`).catch(() => {});
  if (deal.asana_gid && asanaOn()) await comment(deal.asana_gid, `Upload link emailed to ${deal.contact_email} from the Deal Desk for a new capital request: ${r.title}.`).catch(() => {});
  return "emailed";
}

// ---- Email -------------------------------------------------------------------------------

export type MailCheck = { queued: number; linked: number; moved: number; read: number; more: boolean };

/** One round of checking a person's mailbox: new mail in, deals nudged, and Claude's read of what changed. */
export async function checkMail(db: Db, mail: MailConfig, box: Mailbox, me: string, teamDomains: string[]): Promise<MailCheck> {
  const deals = await listDeals(db);
  const r = await syncMailbox(db, fetch, mail, box, deals, teamDomains);
  // New mail on a linked thread hands the move over, on the desk and (while it's in use) on the Asana card.
  let moved = 0;
  for (const m of r.moves) {
    const deal = deals.find((d) => d.id === m.dealId);
    if (!deal || deal.stage === "passed" || deal.stage === "rejected" || deal.stage === "live") continue;
    await logEvent(db, deal.id, "Email", m.text);
    if (deal.ball === m.ball) continue;
    const { deal: after, changed } = await updateDeal(db, deal.id, { ball: m.ball }, "Email");
    deal.ball = m.ball;
    await mirrorToAsana(db, after, changed);
    moved++;
  }
  // A deal matched by its company's name had no contact on file: the sender becomes it.
  for (const l of r.learned) {
    const deal = deals.find((d) => d.id === l.dealId);
    if (!deal || deal.contact_email) continue;
    const learned = await updateDeal(db, deal.id, { contact_email: l.email, ...(deal.contact_name || !l.name ? {} : { contact_name: l.name }) }, "Email");
    await mirrorContact(db, learned.deal, learned.changed);
    deal.contact_email = l.email;
  }
  // Claude reads the text of this person's recent emails. Two jobs, a few threads per call so no answer is cut short:
  //  - what's waiting in the Inbox: a new deal, about a company on the desk, or neither, and does it need a reply;
  //  - what's on a deal and has changed: where it stands, and the one thing still outstanding.
  // The text is held for this run only. What's stored is Claude's one-line answers.
  const owner = firstNameOf(me);
  const onDesk = deals.filter((d) => d.stage !== "passed" && d.stage !== "rejected");
  const todo = await unjudged(db, me, 10);
  const toRead = await dealThreadsToRead(db, me, 8);
  const missing = [...todo, ...toRead].map((t) => t.thread_id).filter((t) => !r.texts.has(t)).slice(0, 10);
  const texts = new Map([...r.texts, ...(await fetchTexts(fetch, r.token, me, missing))]);
  const chunks = <T,>(list: T[], n: number) => Array.from({ length: Math.ceil(list.length / n) }, (_, k) => list.slice(k * n, k * n + n));
  const ask = (p: { system: string; user: string }) => askClaude(p.system, p.user).catch((e) => { console.error("email read failed", e); return null; });
  let read = 0;
  await Promise.all([
    ...chunks(todo, 5).map(async (batch) => {
      const answer = await ask(guessPrompt(batch.map((t) => ({ ...t, text: texts.get(t.thread_id) })), onDesk, owner));
      for (const [n, g] of parseGuesses(answer || "", batch.length, onDesk.map((d) => d.id)).entries()) if (g) { await saveGuess(db, me, batch[n].thread_id, g); read++; }
    }),
    ...chunks(toRead, 4).map(async (batch) => {
      const answer = await ask(readPrompt(batch.map((t) => ({ ...t, text: texts.get(t.thread_id), company: deals.find((d) => d.id === t.deal_id)?.company || "" })), owner));
      for (const [n, g] of parseReadings(answer || "", batch.length).entries()) if (g) { await saveReading(db, me, batch[n], g); read++; }
    }),
  ]);
  // More to do when Gmail had more than one round's worth, or Claude got through a full round and may have more waiting.
  const more = r.more || (read > 0 && (todo.length === 10 || toRead.length === 8));
  return { queued: r.queued.length, linked: r.linked, moved, read, more };
}

// ---- Calls -------------------------------------------------------------------------------

export const callsOn = () => Boolean(process.env.GRANOLA_API_KEY);

/** Reads new Granola notes and files what was promised on each deal. Null when Granola isn't connected. */
export async function checkCalls(db: Db, team: string[]): Promise<CallsResult | null> {
  const key = process.env.GRANOLA_API_KEY;
  if (!key) return null;
  const r = await syncCalls(db, fetch, key, await listDeals(db), team,
    (system, user) => askClaude(system, user).catch((e) => { console.error("call read failed", e); return null; }),
    { folderId: process.env.GRANOLA_FOLDER_ID });
  for (const n of r.notes) await logEvent(db, n.dealId, "Granola", n.text).catch(() => {});
  return r;
}

/** Call notes pasted onto one deal: the follow-ups are filed, and the notes are kept as a note on the deal. */
export async function addCallNotes(db: Db, dealId: string, text: unknown, who: string, team: string[]) {
  const notes = String(text ?? "").trim();
  if (notes.length < 20) return { error: "Paste the call notes first." };
  const { deal } = await getDeal(db, dealId);
  const p = callPrompt(notes.slice(0, 14_000), [deal], team, { only: deal });
  const answer = await askClaude(p.system, p.user).catch((e) => { console.error("pasted call read failed", e); return null; });
  if (answer == null) return { error: "Claude couldn't read those notes just now. Try again in a minute." };
  const read = parseCall(answer, [deal.id]);
  const added = await saveCallRead(db, { source: "pasted", source_id: null, title: "Call notes", held_at: new Date().toISOString(), owner: who }, read);
  const gist = read.deals[0]?.gist;
  await addNote(db, deal.id, `${gist ? `Call: ${gist}\n\n` : "Call notes:\n\n"}${notes}`.slice(0, 4000), who);
  return { added, gist: gist || null };
}

// ---- A client's files ----------------------------------------------------------------------

/** The files Claude may open for a deal: its own Drive link and nowhere else. */
export async function filesFor(driveUrl: string | null, dealId = ""): Promise<{ files: DocFile[]; problem: string | null }> {
  const ref = driveRef(driveUrl);
  if (!ref) return { files: [], problem: driveUrl ? "The Drive link on this deal isn't a folder or a document." : null };
  try {
    if (ref.kind === "folder") return { files: await listTree(ref.id), problem: null };
    const one = await fileMeta(ref.id);
    return one ? { files: [{ ...one, path: one.name }], problem: null } : { files: [], problem: "The desk can't open the document linked on this deal. Share it with the Souq Clients drive, or link the client's folder instead." };
  } catch (e) {
    console.error("drive listing failed", dealId, e);
    return { files: [], problem: "The desk couldn't open this client's Drive folder. It may sit outside the Souq Clients drive." };
  }
}

/**
 * Folders that could be this client's, for a deal that links to no folder:
 * the folder its linked document sits in, and folders in the shared drive
 * that carry the company's name.
 */
export async function folderCandidates(deal: Pick<Deal, "company" | "drive_url">): Promise<{ id: string; name: string; url: string; why: string }[]> {
  const ref = driveRef(deal.drive_url);
  if (ref?.kind === "folder") return [];
  const out: { id: string; name: string; url: string; why: string }[] = [];
  if (ref?.kind === "file") {
    const meta = await fileMeta(ref.id, "id,name,mimeType,parents").catch(() => null);
    const parent = (meta as { parents?: string[] } | null)?.parents?.[0];
    // The shared drive's own top level is everyone's folder, never one client's.
    if (parent && parent !== process.env.GOOGLE_DRIVE_ID) {
      const p = await fileMeta(parent).catch(() => null);
      if (p && p.mimeType === "application/vnd.google-apps.folder") out.push({ id: p.id, name: p.name, url: folderUrl(p.id), why: "The linked document is in this folder" });
    }
  }
  for (const c of await searchFolders(folderGuess(deal.company)).catch(() => [])) if (!out.some((o) => o.id === c.id)) out.push({ ...c, why: "Has their name" });
  return out.slice(0, 5);
}

// ---- Filling in the blanks -------------------------------------------------------------------

export type Tidy = { missing: string[]; suggestions: Suggestion[]; folders: Awaited<ReturnType<typeof folderCandidates>>; problem: string | null };

/** What a deal is missing, Claude's suggestions for it, and candidate Drive folders. Saves nothing. */
export async function suggestFor(db: Db, dealId: string, team: string[]): Promise<Tidy> {
  const { deal, events } = await getDeal(db, dealId);
  const missing = gaps(deal);
  const folders = await folderCandidates(deal);
  if (!missing.length) return { missing, suggestions: [], folders, problem: null };

  const [{ files }, emails, followups, asana] = await Promise.all([
    filesFor(deal.drive_url, deal.id),
    listDealThreads(db, deal.id).catch(() => []),
    listDealFollowups(db, deal.id).catch(() => []),
    deal.asana_gid && asanaOn()
      ? Promise.all([getTask(deal.asana_gid), taskComments(deal.asana_gid)]).then(([t, comments]) => ({ notes: String((t as { notes?: string })?.notes || ""), comments, assignee: (t as { assignee?: { name?: string; email?: string } })?.assignee })).catch(() => null)
      : Promise.resolve(null),
  ]);
  // The application is where the ask and the amount are written down, so it's opened when it's there.
  const application = files.filter((f) => readable(f) && /application|intake|cover sheet/i.test(f.name)).slice(0, 2);
  const read = await filesToBlocks(application, "", { binary: 6 * 1024 * 1024, text: 60_000 }).catch(() => ({ blocks: [] as Block[], skipped: [] as string[] }));
  const calls = followups.filter((f) => !f.done_at).map((f) => `- ${String(f.held_at || "").slice(0, 10)} call, ${f.side === "us" ? "ours" : "theirs"}: ${f.text}`);
  const pack = [
    clientPack(deal, events, emails, asana, files, today()),
    asana?.assignee?.email ? `<asana_assignee>${asana.assignee.email}</asana_assignee>` : "",
    calls.length ? `<follow_ups_from_calls>\n${calls.join("\n")}\n</follow_ups_from_calls>` : "",
  ].filter(Boolean).join("\n\n");
  const p = tidyPrompt(pack, deal, team, today());
  let answer: string | null;
  try {
    answer = await askClaudeChat(p.system, [{ role: "user", content: [{ type: "text", text: p.user }, ...read.blocks] }], 1200);
  } catch (e) {
    console.error("tidy failed", dealId, e);
    return { missing, suggestions: [], folders, problem: "Claude couldn't read this one just now. Try again in a minute." };
  }
  if (answer == null) return { missing, suggestions: [], folders, problem: "Claude isn't connected on this site." };
  return { missing, suggestions: parseSuggestions(answer, deal, team, cleanInput), folders, problem: null };
}
