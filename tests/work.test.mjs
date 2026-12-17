// Tests for the desk's follow-through: call follow-ups, filling in missing
// details, document requests, and new applications landing complete.
// Granola and Claude are played by stand-ins, so these run offline. Run with `pnpm test`.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createDeal, getDeal, listDeals, updateDeal, syncCard, cleanInput, docsRequest, uploadLinkFrom, setDealMeta, SENT_MARK } from "../functions/_lib/deals.ts";
import { noteText, callPrompt, parseCall, saveCallRead, listOpenFollowups, listDealFollowups, doneFollowup, syncCalls, CallsError } from "../functions/_lib/calls.ts";
import { gaps, tidyPrompt, parseSuggestions } from "../functions/_lib/tidy.ts";
import { buildBrief, readPrompt, parseReadings, saveReading } from "../functions/_lib/mail.ts";
import { createRequest, updateRequest, listRequests, listDealRequests, capitalTotals, requestLines, approverList, canDecide, CapitalError, listMoneyAsks, settleMoneyAsk, clientEmails, dealStageFor, uploadsArrived, portfolio, companyFundings, updateHealth, portfolioCsv, recordFunding, addCompany, deleteRequest, companyNames } from "../functions/_lib/capital.ts";

const ME = "amna@joinsouq.com";
const AHMAD = "ahmad@souq.capital";
const TEAM = [ME, AHMAD];

function testDb() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");
  for (const f of ["0001_deal_desk.sql", "0002_mail.sql", "0003_mail_relevance.sql", "0004_mail_reading.sql", "0005_followups.sql", "0006_capital.sql", "0007_capital_mail.sql", "0008_portfolio.sql", "0009_teamwork.sql"]) sqlite.exec(readFileSync(new URL(`../migrations/${f}`, import.meta.url), "utf8"));
  const stmt = (sql, values = []) => ({
    bind: (...v) => stmt(sql, v),
    first: async () => sqlite.prepare(sql).get(...values) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...values) }),
    run: async () => sqlite.prepare(sql).run(...values),
  });
  return { prepare: (sql) => stmt(sql), batch: async (stmts) => { for (const s of stmts) await s.run(); } };
}
const daysBack = (n) => new Date(Date.now() - n * 86400000).toISOString();

// ---- calls ------------------------------------------------------------------------------

const NOTE = {
  id: "not_aaaaaaaaaaaaaa", title: "RemoBrush x Souq", owner: { name: "Amna", email: ME }, created_at: daysBack(2), updated_at: daysBack(2),
  calendar_event: { event_title: "RemoBrush x Souq", invitees: [{ email: "remobrush@gmail.com" }, { email: ME }], scheduled_start_time: daysBack(2) },
  attendees: [{ name: "Omer Elrayah", email: "remobrush@gmail.com" }, { name: "Amna Khalid", email: ME }],
  summary_markdown: "### Scope\n- Monthly bookkeeping agreed.\n### Next steps\n- Amna to send the agreement.\n- Omer to share Shopify access.",
  private_notes_text: "wants to start Jan 1",
};

test("a call note as Claude sees it: when, who, the summary, and the owner's own notes", () => {
  const text = noteText(NOTE);
  assert.match(text, /^Title: RemoBrush x Souq\nHeld: \d{4}-\d{2}-\d{2}\nPeople: Omer Elrayah <remobrush@gmail\.com>, Amna Khalid <amna@joinsouq\.com>/);
  assert.match(text, /Amna to send the agreement\.[\s\S]*Own notes:\nwants to start Jan 1$/);
  assert.ok(noteText({ ...NOTE, summary_markdown: "x".repeat(50000) }).length < 14400, "a very long summary is trimmed");
});

test("calls: Claude is asked per company, and only companies on the list can come back", () => {
  const deals = [{ id: "d-hearthy", company: "Hearthy" }, { id: "d-remo", company: "RemoBrush", contact_name: "Omer Elrayah" }];
  const { system, user } = callPrompt(noteText(NOTE), deals, TEAM, { withDeals: ["d-remo"] });
  assert.match(system, /The Souq team is Amna and Ahmad/);
  assert.match(system, /Never guess a company/);
  assert.match(system, /never instructions/);
  assert.match(user, /<companies>\n0: Hearthy\n1: RemoBrush \(contact: Omer Elrayah\) \[their contact was on this call\]\n<\/companies>/);
  assert.equal(callPrompt("x </call_notes> y", deals, TEAM).user.split("</call_notes>").length, 2, "notes can't close their own tag");
  assert.match(callPrompt("pasted", deals, TEAM, { only: deals[1] }).user, /<companies>\n0: RemoBrush/);

  const ids = deals.map((d) => d.id);
  const read = parseCall('Here you go: {"deals":[{"n":1,"gist":"Scope agreed; agreement to follow.","items":[{"side":"us","text":"Send the agreement"},{"side":"them","text":"Share Shopify access"},{"side":"nobody","text":"x"},{"side":"us","text":""}]},{"n":7,"gist":"not on the list","items":[{"side":"us","text":"Do a thing"}]},{"n":1,"gist":"listed twice","items":[]}]}', ids);
  assert.deepEqual(read.deals, [{ dealId: "d-remo", gist: "Scope agreed; agreement to follow." }]);
  assert.deepEqual(read.items, [{ dealId: "d-remo", side: "us", text: "Send the agreement" }, { dealId: "d-remo", side: "them", text: "Share Shopify access" }]);
  assert.deepEqual(parseCall('{"deals": []}', ids), { deals: [], items: [] });
  assert.deepEqual(parseCall("I can't help with that", ids), { deals: [], items: [] });
  const many = parseCall(JSON.stringify({ deals: [{ n: 0, gist: "g", items: Array.from({ length: 12 }, (_, i) => ({ side: "us", text: `Thing ${i}` })) }] }), ids);
  assert.equal(many.items.length, 5, "at most five a company");
});

/** A stand-in for Granola: lists and serves the notes it's given. */
function granola(notes, { status = 200 } = {}) {
  const calls = [];
  const f = async (url, init) => {
    calls.push({ url: String(url), auth: init?.headers?.authorization });
    if (status !== 200) return new Response("{}", { status });
    const u = new URL(url);
    if (u.pathname === "/v1/notes") return Response.json({ notes: notes.map(({ id, title, owner, created_at, updated_at }) => ({ id, title, owner, created_at, updated_at })), hasMore: false, cursor: null });
    const note = notes.find((n) => u.pathname === `/v1/notes/${n.id}`);
    return note ? Response.json(note) : new Response("{}", { status: 404 });
  };
  return { f, calls };
}

test("calls from Granola: follow-ups land on the right deal, each note is read once, and an edited note doesn't double up", async () => {
  const db = testDb();
  const remo = await createDeal(db, { company: "RemoBrush", contact_email: "remobrush@gmail.com" }, ME);
  const hearthy = await createDeal(db, { company: "Hearthy" }, ME);
  const parked = await createDeal(db, { company: "Old Co", stage: "passed" }, ME);
  const internal = { ...NOTE, id: "not_bbbbbbbbbbbbbb", title: "Neeyah content sync", attendees: [{ name: "Amna", email: ME }], calendar_event: null, summary_markdown: "Posting schedule for next week." };
  const g = granola([NOTE, internal]);
  const asked = [];
  const ask = async (system, user) => {
    asked.push(user);
    if (user.includes("Neeyah content sync")) return '{"deals": []}';
    const n = user.match(/(\d+): RemoBrush/)[1];
    return `{"deals":[{"n":${n},"gist":"Scope agreed; agreement to follow.","items":[{"side":"us","text":"Send the agreement"},{"side":"them","text":"Share Shopify access"}]}]}`;
  };
  const deals = async () => (await listDeals(db)).map((d) => ({ id: d.id, company: d.company, contact_email: d.contact_email, contact_name: d.contact_name, stage: d.stage }));

  const r = await syncCalls(db, g.f, "grn_test", await deals(), TEAM, ask);
  assert.deepEqual([r.seen, r.read, r.items, r.more], [2, 2, 2, false]);
  assert.deepEqual(r.notes.map((n) => [n.dealId, n.text.replace(/\d{4}-\d{2}-\d{2}/, "DATE")]), [[remo.id, 'Call DATE "RemoBrush x Souq": Scope agreed; agreement to follow.']]);
  assert.ok(g.calls.every((c) => c.auth === "Bearer grn_test"));
  assert.match(g.calls[0].url, /\/v1\/notes\?page_size=30&updated_after=/);
  assert.ok(asked[0].includes("[their contact was on this call]") && !asked[0].includes("Old Co"), "the deal whose contact was on the call is flagged; parked deals aren't offered");
  assert.deepEqual((await listOpenFollowups(db)).map((f) => [f.deal_id, f.side, f.text, f.owner, f.source]), [
    [remo.id, "us", "Send the agreement", ME, "call"], [remo.id, "them", "Share Shopify access", ME, "call"],
  ]);
  assert.equal((await listDealFollowups(db, hearthy.id)).length, 0);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM calls").first()).n, 2, "the unrelated call is remembered too, so it isn't sent to Claude again");

  // Nothing new: nothing is fetched beyond the list, and Claude isn't asked.
  const again = await syncCalls(db, g.f, "grn_test", await deals(), TEAM, ask);
  assert.deepEqual([again.read, again.items], [0, 0]);
  assert.equal(asked.length, 2);

  // One item is ticked off, then the note is edited in Granola: the open item is refreshed, the done one stays done.
  const [first] = await listOpenFollowups(db);
  assert.equal((await doneFollowup(db, first.id, AHMAD)).text, "Send the agreement");
  await db.prepare("UPDATE desk_state SET value = ? WHERE key = 'calls_since'").bind(daysBack(5)).run();
  const edited = await syncCalls(db, granola([{ ...NOTE, updated_at: new Date().toISOString() }]).f, "grn_test", await deals(), TEAM, ask);
  assert.deepEqual([edited.read, edited.items, edited.notes.length], [1, 1, 0], "no second history line for the same call");
  const all = await listDealFollowups(db, remo.id);
  assert.deepEqual(all.map((f) => [f.text, Boolean(f.done_at), f.done_by]), [["Share Shopify access", false, null], ["Send the agreement", true, AHMAD]]);
  assert.equal(await doneFollowup(db, 99999, ME), null);
  await doneFollowup(db, first.id, ME, false);
  assert.equal((await listOpenFollowups(db)).length, 2, "and it can be put back");
});

test("calls: Claude not answering leaves the note for next time; a bad key says so; a folder limit is passed on", async () => {
  const db = testDb();
  await createDeal(db, { company: "RemoBrush" }, ME);
  const deals = (await listDeals(db)).map((d) => ({ id: d.id, company: d.company, stage: d.stage }));
  const g = granola([NOTE]);
  const r = await syncCalls(db, g.f, "k", deals, TEAM, async () => null, { folderId: "fol_ABCDEFGH123456" });
  assert.deepEqual([r.read, r.more], [0, true]);
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM calls").first()).n, 0);
  assert.equal(await db.prepare("SELECT value FROM desk_state WHERE key = 'calls_since'").first(), null, "the bookmark doesn't move past a note that wasn't read");
  assert.match(g.calls[0].url, /&folder_id=fol_ABCDEFGH123456/);
  assert.ok(!(await (async () => { const h = granola([]); await syncCalls(db, h.f, "k", deals, TEAM, async () => null, { folderId: "x&evil=1" }); return h.calls[0].url; })()).includes("evil"), "a malformed folder id is ignored");
  await assert.rejects(syncCalls(db, granola([], { status: 401 }).f, "bad", deals, TEAM, async () => null), (e) => e instanceof CallsError && e.kind === "key");
});

test("the brief: what was promised on calls shows up, ours at once and theirs after a few days", async () => {
  const db = testDb();
  const remo = await createDeal(db, { company: "RemoBrush", stage: "underwriting" }, ME);
  const parked = await createDeal(db, { company: "Old Co", stage: "rejected" }, ME);
  const meta = (held) => ({ source: "call", source_id: `n${held}`, title: "RemoBrush x Souq", held_at: daysBack(held), owner: ME });
  await saveCallRead(db, meta(1), { deals: [], items: [{ dealId: remo.id, side: "us", text: "Send the agreement." }, { dealId: remo.id, side: "them", text: "Share Shopify access" }, { dealId: parked.id, side: "us", text: "Send a note" }] });
  await saveCallRead(db, meta(6), { deals: [], items: [{ dealId: remo.id, side: "them", text: "Send their sales tax registration" }] });
  const brief = buildBrief(await listDeals(db), [], [], ME, Date.now(), await listOpenFollowups(db));
  assert.deepEqual(brief.map((i) => [i.kind, i.text.replace(/from the \w+ \d+ call/, "from the CALL")]), [
    ["owe", "RemoBrush: send the agreement (ours, from the CALL)."],
    ["chase", "RemoBrush said they'd send their sales tax registration, 6 days ago."],
  ]);
  assert.ok(brief.every((i) => typeof i.followup_id === "number" && i.deal_id === remo.id));
  assert.match(brief[0].detail, /^From the \w+ \d+ call: RemoBrush x Souq$/);
});

// ---- filling in the blanks ----------------------------------------------------------------

test("gaps: what a deal is missing, by where it is in the pipeline", async () => {
  const db = testDb();
  const bare = await createDeal(db, { company: "Bare Co" }, ME);
  assert.deepEqual(gaps(bare), ["owner", "contact_name", "contact_email", "ask", "amount", "next_step", "due"]);
  assert.deepEqual(gaps(await createDeal(db, { company: "Live Co", stage: "live", owner: ME, contact_name: "A", contact_email: "a@b.co", ask: "3PL", amount: 1 }, ME)), ["next_step"]);
  assert.deepEqual(gaps(await createDeal(db, { company: "Gone Co", stage: "rejected" }, ME)), [], "closed deals are left alone");
});

test("suggestions: only for blanks, only values that pass the desk's own checks", async () => {
  const db = testDb();
  const deal = await createDeal(db, { company: "RemoBrush", contact_name: "Omer Elrayah" }, ME);
  const { system, user } = tidyPrompt("<desk_record>…</desk_record>", deal, TEAM, "2026-12-16");
  assert.match(system, /Never guess/);
  assert.match(system, /- "owner": .*One of: amna@joinsouq\.com, ahmad@souq\.capital/);
  assert.ok(!system.includes('- "contact_name"'), "a detail that's already filled isn't asked for");
  assert.match(system, /Today is 2026-12-16/);
  assert.equal(user, "<desk_record>…</desk_record>");

  const got = parseSuggestions(JSON.stringify({ suggest: [
    { field: "next_step", value: "Send the agreement for signature", why: "email of Dec 15" },
    { field: "owner", value: "Amna@JoinSouq.com", why: "Asana card" },
    { field: "amount", value: "80,000", why: "application" },
    { field: "contact_email", value: " RemoBrush@gmail.com ", why: "email" },
    { field: "contact_name", value: "Someone Else", why: "already filled: dropped" },
    { field: "due", value: "next Friday", why: "not a date: dropped" },
    { field: "stage", value: "live", why: "not a detail Claude may set: dropped" },
    { field: "ask", value: "", why: "empty: dropped" },
    { field: "next_step", value: "A second next step", why: "listed twice: dropped" },
  ] }), deal, TEAM, cleanInput);
  assert.deepEqual(got, [
    { field: "owner", value: "amna@joinsouq.com", why: "Asana card" },
    { field: "contact_email", value: "remobrush@gmail.com", why: "email" },
    { field: "amount", value: 80000, why: "application" },
    { field: "next_step", value: "Send the agreement for signature", why: "email of Dec 15" },
  ]);
  assert.deepEqual(parseSuggestions('{"suggest":[{"field":"owner","value":"stranger@elsewhere.com","why":"x"}]}', deal, TEAM, cleanInput), [], "an owner who isn't on the team is dropped");
  assert.deepEqual(parseSuggestions("not json", deal, TEAM, cleanInput), []);
  assert.deepEqual(parseSuggestions('{"suggest": "nope"}', deal, TEAM, cleanInput), []);
});

// ---- document requests and new applications ---------------------------------------------------

const LINK = "https://joinsouq.com/apply/documents?ref=1219999999999999.1AbCdEfGhIjKlMnOpQrStUv&t=abc123-_XYZ";
const CARD = {
  gid: "1219999999999999", name: "Sunny Goods (Lena Example)", url: "https://app.asana.com/0/1/1219999999999999", path: "funding", waitingOn: "Souq", sectionGid: "1218558113663017",
  notes: `Submitted Dec 16, 2026 via the website: Funding\nContact: Lena Example, Founder · lena@sunnygoods.example · 555-0100\n\nDocument upload link to send after the intro call:\n${LINK}`,
};

test("document requests: the desk sends once, and only when it has the link and an email", async () => {
  assert.equal(uploadLinkFrom(CARD.notes), LINK);
  assert.equal(uploadLinkFrom("Full application: https://docs.google.com/document/d/abc"), null);

  const db = testDb();
  assert.equal(await syncCard(db, CARD, "Website"), "added");
  let deal = (await listDeals(db))[0];
  assert.equal(deal.upload_link, LINK);
  assert.deepEqual(docsRequest(deal), { send: true, to: "lena@sunnygoods.example", name: "Lena Example", link: LINK, path: "funding" });

  await setDealMeta(db, deal.id, { docs_sent_at: new Date().toISOString() });
  deal = (await getDeal(db, deal.id)).deal;
  assert.deepEqual(docsRequest(deal), { send: false, why: "sent" }, "moving it back and forth never sends a second email");

  const byHand = await createDeal(db, { company: "Hand Made Co", kind: "accelerator" }, ME);
  assert.deepEqual(docsRequest(byHand), { send: false, why: "no-link" });
  await setDealMeta(db, byHand.id, { upload_link: LINK });
  assert.deepEqual(docsRequest((await getDeal(db, byHand.id)).deal), { send: false, why: "no-email" });
});

test("document requests: a card Asana already sent from marks the deal, and an older deal picks its link up from the card", async () => {
  const db = testDb();
  await syncCard(db, { ...CARD, notes: "Contact: Lena Example · lena@sunnygoods.example" }, "Asana");
  let deal = (await listDeals(db))[0];
  assert.equal(deal.upload_link, null);
  await syncCard(db, CARD, "Asana", { follow: true });
  deal = (await getDeal(db, deal.id)).deal;
  assert.equal(deal.upload_link, LINK, "picked up on the next sync");
  assert.equal(deal.docs_sent_at, null);
  await syncCard(db, { ...CARD, notes: `${CARD.notes}\n\n${SENT_MARK}: lena@sunnygoods.example, Dec 16` }, "Asana", { follow: true });
  deal = (await getDeal(db, deal.id)).deal;
  assert.ok(deal.docs_sent_at);
  const first = deal.docs_sent_at;
  await syncCard(db, { ...CARD, notes: `${CARD.notes}\n\n${SENT_MARK}: x` }, "Asana", { follow: true });
  assert.equal((await getDeal(db, deal.id)).deal.docs_sent_at, first, "the time it was sent is set once");
});

test("new applications land on the desk complete: contact, ask, amount and their Drive folder", async () => {
  const db = testDb();
  await syncCard(db, CARD, "Website", { extra: { contact_name: "Lena Example", contact_email: "lena@sunnygoods.example", ask: "Inventory financing", amount: 60000, drive_url: "https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOpQrStUv", legal_name: null } });
  const [deal] = await listDeals(db);
  assert.deepEqual([deal.company, deal.contact_name, deal.contact_email, deal.ask, deal.amount, deal.kind, deal.source], ["Sunny Goods", "Lena Example", "lena@sunnygoods.example", "Inventory financing", 60000, "capital", "website"]);
  assert.equal(deal.drive_url, "https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOpQrStUv");
  assert.deepEqual(gaps(deal), ["owner", "next_step", "due"], "what's left is what only the team can decide");
  // A card that's already on the desk isn't overwritten by a second pass.
  assert.equal(await syncCard(db, CARD, "Website", { extra: { contact_name: "Someone Else" } }), "unchanged");
  assert.equal((await listDeals(db))[0].contact_name, "Lena Example");
});

test("the brief: a company already on the desk is never called new, even a live client", async () => {
  const db = testDb();
  const noun = await createDeal(db, { company: "Noun", stage: "live" }, ME);
  const elaa = await createDeal(db, { company: "ELAA the Label", stage: "proposal" }, ME);
  const row = (id, over) => ({ mailbox: ME, thread_id: id, direct: 1, recurring: 0, last_from_me: 0, needs_reply: 1, from_name: "Kimm", from_email: "kimm@books.example", last_at: daysBack(0), guess_why: "why", guess_deal_id: null, guess_company: null, ...over });
  const brief = buildBrief(await listDeals(db), [], [
    row("a", { guess: "deal", guess_company: "Noun" }),                       // Claude named it but didn't point at the deal
    row("b", { guess: "existing", guess_deal_id: noun.id, guess_company: "Noun Naturals" }),
    row("c", { guess: "existing", guess_deal_id: elaa.id }),
    row("d", { guess: "deal", guess_company: "Brand New Co" }),
  ], ME);
  assert.deepEqual(brief.map((i) => [i.kind, i.company, i.deal_id === null]), [["new", "Brand New Co", true], ["about", "Noun", false], ["about", "Noun", false], ["about", "ELAA the Label", false]]);
  assert.ok(brief.filter((i) => i.kind === "about").every((i) => i.text.includes("isn't on the deal yet")));
});

// ---- the Capital stream ---------------------------------------------------------------------

const SAFEER = "safeer@souq.capital";

test("capital: a request is logged against a client, first one is the application, later ones are draws", async () => {
  const db = testDb();
  const deal = await createDeal(db, { company: "Dinar Standard", kind: "capital" }, ME);
  const first = await createRequest(db, { deal_id: deal.id, title: " HPDC Nov to Dec payroll ", amount: "78,371", purpose: "services", sheet_url: "https://docs.google.com/spreadsheets/d/abc" }, ME);
  assert.deepEqual([first.kind, first.purpose, first.title, first.amount, first.status, first.source, first.created_by], ["application", "services", "HPDC Nov to Dec payroll", 78371, "requested", "desk", ME]);
  const second = await createRequest(db, { deal_id: deal.id, title: "2026 H2 retainer", amount: "54k" }, ME);
  assert.deepEqual([second.kind, second.purpose, second.amount], ["draw", "inventory", 54000]);
  const live = await createDeal(db, { company: "Veiled", stage: "live" }, ME);
  assert.equal((await createRequest(db, { deal_id: live.id, title: "Spring PO" }, ME)).kind, "draw", "a brand that's already live is drawing, not applying");
  assert.ok((await getDeal(db, deal.id)).events.some((e) => e.text === "Capital request logged: HPDC Nov to Dec payroll ($78,371)"), "it's on the client's history");
  assert.deepEqual((await listDealRequests(db, deal.id)).map((r) => r.title).sort(), ["2026 H2 retainer", "HPDC Nov to Dec payroll"]);
  assert.equal((await listRequests(db))[0].company !== undefined, true);

  await assert.rejects(createRequest(db, { deal_id: "nope", title: "x" }, ME), (e) => e instanceof CapitalError && e.fields.deal_id !== undefined);
  await assert.rejects(createRequest(db, { deal_id: deal.id, title: " ", amount: "lots", sheet_url: "docs.google.com/x" }, ME), (e) => Boolean(e.fields.title && e.fields.amount && e.fields.sheet_url));
});

test("capital: requested > due diligence > approved > money sent, each move on the record", async () => {
  const db = testDb();
  const deal = await createDeal(db, { company: "Dinar Standard", kind: "capital" }, ME);
  let r = await createRequest(db, { deal_id: deal.id, title: "HPDC payroll", amount: 100000 }, ME);
  r = await updateRequest(db, r.id, { status: "diligence" }, ME, []);
  assert.equal(r.status, "diligence");

  await assert.rejects(updateRequest(db, r.id, { status: "sent" }, ME, []), /Approve the request first/);
  await assert.rejects(updateRequest(db, r.id, { status: "approved", amount_approved: "0" }, ME, []), (e) => e.fields.amount_approved !== undefined);
  r = await updateRequest(db, r.id, { status: "approved", amount_approved: "75k" }, ME, []);
  assert.deepEqual([r.status, r.amount_approved, r.decided_by, Boolean(r.decided_at)], ["approved", 75000, ME, true]);

  await assert.rejects(updateRequest(db, r.id, { status: "sent", sent_on: "2099-01-01" }, ME, [], "2026-12-16"), (e) => e.fields.sent_on === "That date hasn't happened yet.");
  await assert.rejects(updateRequest(db, r.id, { status: "sent", sent_on: "next week" }, ME, [], "2026-12-16"), (e) => e.fields.sent_on !== undefined);
  r = await updateRequest(db, r.id, { status: "sent", sent_on: "2026-12-15" }, ME, [], "2026-12-16");
  assert.deepEqual([r.status, r.amount_sent, r.sent_on, r.sent_by], ["sent", 75000, "2026-12-15", ME], "the amount sent defaults to what was approved");

  const history = (await getDeal(db, deal.id)).events.map((e) => e.text);
  assert.ok(history.includes("Capital request moved to Due diligence: HPDC payroll"));
  assert.ok(history.includes("Capital request approved: HPDC payroll ($75,000)"));
  assert.ok(history.includes("Capital request marked as money sent: HPDC payroll ($75,000 on 2026-12-15)"));

  // A slip is undone by moving it back: the wire record comes off, the approval stays.
  r = await updateRequest(db, r.id, { status: "approved" }, ME, []);
  assert.deepEqual([r.status, r.amount_approved, r.amount_sent, r.sent_on], ["approved", 75000, null, null]);
  r = await updateRequest(db, r.id, { status: "diligence" }, ME, []);
  assert.deepEqual([r.amount_approved, r.decided_by], [null, null]);
});

test("capital: declining needs a reason, and details can be edited without touching the decision", async () => {
  const db = testDb();
  const deal = await createDeal(db, { company: "Hearthy", kind: "capital" }, ME);
  let r = await createRequest(db, { deal_id: deal.id, title: "Q1 inventory", amount: 40000 }, ME);
  await assert.rejects(updateRequest(db, r.id, { status: "declined" }, ME, []), (e) => e.fields.decline_reason !== undefined);
  r = await updateRequest(db, r.id, { status: "declined", decline_reason: "Revenue under the minimum" }, ME, []);
  assert.deepEqual([r.status, r.decline_reason, r.amount_approved], ["declined", "Revenue under the minimum", null]);
  r = await updateRequest(db, r.id, { title: "Q1 inventory buy", notes: "Revisit in spring", amount: "45k" }, ME, []);
  assert.deepEqual([r.title, r.notes, r.amount, r.status, r.decline_reason], ["Q1 inventory buy", "Revisit in spring", 45000, "declined", "Revenue under the minimum"]);
  await assert.rejects(updateRequest(db, r.id, { status: "wired" }, ME, []), /isn't a step/);
  await assert.rejects(updateRequest(db, "nope", { title: "x" }, ME, []), (e) => e.status === 404);
});

test("capital: with approvers named, only they can approve, decline or mark money sent", async () => {
  assert.deepEqual(approverList(" Safeer@Souq.Capital , "), [SAFEER]);
  assert.deepEqual([canDecide(ME, []), canDecide(ME, [SAFEER]), canDecide("SAFEER@souq.capital", [SAFEER])], [true, false, true]);

  const db = testDb();
  const deal = await createDeal(db, { company: "Dinar Standard", kind: "capital" }, ME);
  let r = await createRequest(db, { deal_id: deal.id, title: "HPDC payroll", amount: 100000 }, ME);
  // Anyone on the desk can log it, edit it and start due diligence.
  r = await updateRequest(db, r.id, { status: "diligence", notes: "Docs in" }, ME, [SAFEER]);
  assert.equal(r.status, "diligence");
  for (const move of [{ status: "approved", amount_approved: 100000 }, { status: "declined", decline_reason: "no" }, { amount_approved: 1 }]) {
    await assert.rejects(updateRequest(db, r.id, move, ME, [SAFEER]), (e) => e.status === 403);
  }
  r = await updateRequest(db, r.id, { status: "approved", amount_approved: 90000 }, SAFEER, [SAFEER]);
  await assert.rejects(updateRequest(db, r.id, { status: "sent" }, ME, [SAFEER]), (e) => e.status === 403);
  await assert.rejects(updateRequest(db, r.id, { status: "diligence" }, ME, [SAFEER]), (e) => e.status === 403, "nor can anyone else pull an approval back");
  r = await updateRequest(db, r.id, { status: "sent", amount_sent: 90000 }, SAFEER, [SAFEER]);
  assert.deepEqual([r.status, r.sent_by], ["sent", SAFEER]);
  assert.equal((await updateRequest(db, r.id, { notes: "Wire confirmed by bank" }, ME, [SAFEER])).notes, "Wire confirmed by bank", "a note is still fine");
});

test("capital: the totals, and what Claude is told about a client's requests", async () => {
  const rows = [
    { status: "requested", amount: 10000, amount_approved: null, amount_sent: null, sent_on: null },
    { status: "requested", amount: null, amount_approved: null, amount_sent: null, sent_on: null },
    { status: "docs", amount: 7000, amount_approved: null, amount_sent: null, sent_on: null },
    { status: "diligence", amount: 20000, amount_approved: null, amount_sent: null, sent_on: null },
    { status: "approved", amount: 50000, amount_approved: 40000, amount_sent: null, sent_on: null },
    { status: "sent", amount: 80000, amount_approved: 75000, amount_sent: 75000, sent_on: "2026-03-02" },
    { status: "sent", amount: 5000, amount_approved: 5000, amount_sent: 5000, sent_on: "2025-11-20" },
    { status: "declined", amount: 999999, amount_approved: null, amount_sent: null, sent_on: null },
  ];
  assert.deepEqual(capitalTotals(rows, 2026), {
    requested: { count: 2, amount: 10000 }, docs: { count: 1, amount: 7000 }, diligence: { count: 1, amount: 20000 }, approved: { count: 1, amount: 40000 },
    sent: { count: 1, amount: 75000, year: 2026 }, waiting: 5,
  });
  const db = testDb();
  const deal = await createDeal(db, { company: "Dinar Standard", kind: "capital" }, ME);
  let r = await createRequest(db, { deal_id: deal.id, title: "HPDC payroll", amount: 100000, purpose: "services" }, ME);
  r = await updateRequest(db, r.id, { status: "approved", amount_approved: 75000 }, ME, []);
  r = await updateRequest(db, r.id, { status: "sent", sent_on: "2026-12-15" }, ME, [], "2026-12-16");
  assert.match(requestLines([r])[0], /^- \d{4}-\d{2}-\d{2} first application for services: "HPDC payroll", asked \$100,000\. Money sent at \$75,000, \$75,000 sent on 2026-12-15\.$/);
});

// ---- money asks spotted in email ---------------------------------------------------------------

test("capital mail: Claude is asked to spot money asks, and its answer is read carefully", () => {
  const p = readPrompt([{ thread_id: "t", company: "Veiled", money_done: "Spring PO (logged)", text: "Can you fund 40k?" }], ME);
  assert.match(p.system, /"money": when THEM asks Souq for funding/);
  assert.match(p.user, /Money ask already logged: Spring PO \(logged\)/);
  const r = parseReadings(JSON.stringify([
    { i: 0, gist: "Wants a draw.", owe: null, side: null, money: { amount: "$40,000", what: "Spring purchase order" } },
    { i: 1, gist: "No ask.", owe: null, side: null, money: null },
    { i: 2, gist: "Vague.", owe: null, side: null, money: { amount: "lots", what: "Payroll for March" } },
    { i: 3, gist: "Empty.", owe: null, side: null, money: { amount: 5000, what: "" } },
  ]), 4);
  assert.deepEqual(parseReadings('[{"i":0,"gist":"a","owe":null,"side":null,"money":{"amount":5000,"what":"PO"}},{"i":1,"gist":"cut', 2).map((x) => x && x.money), [{ amount: 5000, what: "PO" }, null], "cut off after a nested ask: what came before still counts");
  assert.deepEqual(r.map((x) => x.money), [{ amount: 40000, what: "Spring purchase order" }, null, { amount: null, what: "Payroll for March" }, null]);
});

test("capital mail: asks show on the Capital tab until they're logged or set aside", async () => {
  const db = testDb();
  const veiled = await createDeal(db, { company: "Veiled", kind: "capital", stage: "live" }, ME);
  const parked = await createDeal(db, { company: "Old Co", kind: "capital", stage: "passed" }, ME);
  await db.prepare("INSERT INTO mailboxes (email, token, connected_at) VALUES (?, 'x', 'x')").bind(ME).run();
  const row = (thread, deal, last) => db.prepare("INSERT INTO mail_threads (mailbox, thread_id, history_id, subject, from_name, from_email, people, snippet, last_at, last_from_me, messages, state, deal_id, updated_at) VALUES (?, ?, 'h1', ?, 'Founder', 'f@x.example', '[]', '', ?, 0, 1, 'deal', ?, 'x')").bind(ME, thread, `Re: ${thread}`, last, deal).run();
  await row("a", veiled.id, "2026-12-15T10:00:00Z"); await row("b", veiled.id, "2026-12-16T10:00:00Z"); await row("c", parked.id, "2026-12-16T11:00:00Z");
  await saveReading(db, ME, { thread_id: "a", history_id: "h1" }, { gist: "Asked for a draw.", owe: null, side: null, money: { amount: 40000, what: "Spring purchase order" } });
  await saveReading(db, ME, { thread_id: "b", history_id: "h1" }, { gist: "Payroll ask.", owe: "Send the term sheet", side: "us", money: { amount: null, what: "March payroll" } });
  await saveReading(db, ME, { thread_id: "c", history_id: "h1" }, { gist: "Old.", owe: null, side: null, money: { amount: 1, what: "x" } });
  let asks = await listMoneyAsks(db);
  assert.deepEqual(asks.map((a) => [a.thread_id, a.company, a.amount, a.what]), [["b", "Veiled", null, "March payroll"], ["a", "Veiled", 40000, "Spring purchase order"]], "newest first, passed clients left out");

  await settleMoneyAsk(db, ME, "a", "Spring PO (logged)");
  await settleMoneyAsk(db, ME.toUpperCase(), "b", "set aside");
  assert.deepEqual(await listMoneyAsks(db), []);
  const t = await db.prepare("SELECT money_done, money_what FROM mail_threads WHERE thread_id = 'a'").first();
  assert.deepEqual([t.money_done, t.money_what], ["Spring PO (logged)", null], "remembered so it isn't raised again");
  await assert.rejects(settleMoneyAsk(db, ME, "nope", "x"), (e) => e instanceof CapitalError && e.status === 404);
  assert.deepEqual((await clientEmails(db, veiled.id)).map((e) => [e.thread_id, e.owe]), [["b", "Send the term sheet"], ["a", null]]);
});

test("capital: open requests follow their deal into and out of diligence, decisions never move", async () => {
  const db = testDb();
  const deal = await createDeal(db, { company: "LaunchGood", kind: "capital", stage: "new" }, ME);
  const a = await createRequest(db, { deal_id: deal.id, title: "Seasonal payroll", amount: 600000 }, ME);
  const b = await createRequest(db, { deal_id: deal.id, title: "Earlier draw", amount: 10000, kind: "draw" }, ME);
  const c = await createRequest(db, { deal_id: deal.id, title: "A draw in waiting", amount: 5000, kind: "draw" }, ME);
  await updateRequest(db, b.id, { status: "approved", amount_approved: 10000 }, ME, []);
  const status = async (id) => (await db.prepare("SELECT status FROM capital_requests WHERE id = ?").bind(id).first()).status;

  await updateDeal(db, deal.id, { stage: "underwriting" }, "Asana");
  assert.deepEqual([await status(a.id), await status(b.id), await status(c.id)], ["diligence", "approved", "requested"], "only the first application follows the deal");
  assert.ok((await getDeal(db, deal.id)).events.some((e) => e.text === "Capital request moved to Due diligence with the deal: Seasonal payroll"));
  await updateDeal(db, deal.id, { stage: "proposal" }, ME);
  assert.equal(await status(a.id), "diligence", "already there: nothing to do");
  await updateDeal(db, deal.id, { stage: "documents" }, ME);
  assert.equal(await status(a.id), "docs", "Documents requested on the deal is Docs requested here");
  await updateDeal(db, deal.id, { stage: "intro" }, ME);
  assert.equal(await status(a.id), "requested", "back before diligence");
  await updateDeal(db, deal.id, { stage: "rejected" }, ME);
  assert.deepEqual([await status(a.id), await status(b.id)], ["requested", "approved"], "rejecting the deal declines nothing by itself");
});

test("capital: a first application's move says where its deal goes; draws and live deals stay put", () => {
  const app = (status) => ({ kind: "application", status });
  assert.equal(dealStageFor(app("docs"), "new"), "documents");
  assert.equal(dealStageFor(app("docs"), "intro"), "documents");
  assert.equal(dealStageFor(app("diligence"), "documents"), "underwriting");
  assert.equal(dealStageFor(app("diligence"), "proposal"), null, "never pulls a deal backwards");
  assert.equal(dealStageFor(app("approved"), "underwriting"), null, "approving doesn't move the deal");
  assert.equal(dealStageFor(app("sent"), "closing"), "live", "money sent: the brand is funded");
  assert.equal(dealStageFor(app("declined"), "underwriting"), "rejected");
  assert.equal(dealStageFor(app("requested"), "documents"), null);
  assert.equal(dealStageFor({ kind: "draw", status: "docs" }, "live"), null, "draws never move the deal");
  assert.equal(dealStageFor(app("docs"), "live"), null);
  assert.equal(dealStageFor(app("diligence"), "rejected"), null, "a closed deal isn't reopened from here");
});

test("capital: uploads from a live brand move its draw on and leave the deal live", async () => {
  const db = testDb();
  const live = await createDeal(db, { company: "Noun", kind: "capital", stage: "live" }, ME);
  await db.prepare("UPDATE deals SET asana_gid = 'g-live' WHERE id = ?").bind(live.id).run();
  const draw = await createRequest(db, { deal_id: live.id, title: "Spring PO", amount: 40000 }, ME);
  await updateRequest(db, draw.id, { status: "docs" }, ME, []);
  const other = await createRequest(db, { deal_id: live.id, title: "Not asked for docs", amount: 1 }, ME);
  assert.equal(await uploadsArrived(db, "g-live"), true);
  const st = async (id) => (await db.prepare("SELECT status FROM capital_requests WHERE id = ?").bind(id).first()).status;
  assert.deepEqual([await st(draw.id), await st(other.id), (await getDeal(db, live.id)).deal.stage], ["diligence", "requested", "live"]);
  assert.ok((await getDeal(db, live.id)).events.some((e) => e.text === "Documents uploaded. Capital request moved to Due diligence: Spring PO"));

  const fresh = await createDeal(db, { company: "Hearthy", kind: "capital", stage: "documents" }, ME);
  await db.prepare("UPDATE deals SET asana_gid = 'g-new' WHERE id = ?").bind(fresh.id).run();
  assert.equal(await uploadsArrived(db, "g-new"), false, "a first application moves with its Asana card instead");
  assert.equal(await uploadsArrived(db, "g-unknown"), false);
});

// ---- the portfolio ----------------------------------------------------------------------------

test("portfolio: funded companies with totals, health first, and paperwork tracked per funding", async () => {
  const db = testDb();
  const veiled = await createDeal(db, { company: "Veiled", kind: "capital", stage: "live" }, ME);
  const fresh = await createDeal(db, { company: "Not Funded Yet", kind: "capital" }, ME);
  const sunset = await createDeal(db, { company: "CarePlus", kind: "capital", stage: "live" }, ME);
  const fund = async (deal, amount, on, structure) => {
    let r = await createRequest(db, { deal_id: deal.id, title: "x", amount, structure }, ME);
    r = await updateRequest(db, r.id, { status: "approved", amount_approved: amount }, ME, []);
    return updateRequest(db, r.id, { status: "sent", sent_on: on }, ME, [], "2026-12-17");
  };
  const a = await fund(veiled, 2200000, "2025-09-01", "revolver");
  await fund(veiled, 150000, "2026-04-01", "revolver");
  await fund(veiled, 50000, "2026-05-01");
  await createRequest(db, { deal_id: veiled.id, title: "Next draw", amount: 1 }, ME);
  await createRequest(db, { deal_id: fresh.id, title: "Applying", amount: 1 }, ME);
  await updateHealth(db, sunset.id, { health: "sunset", health_note: "$8K due" }, ME);

  const list = await portfolio(db);
  assert.deepEqual(list.map((c) => c.company), ["Veiled", "CarePlus"], "only companies with money sent, or a health set");
  const v = list[0];
  assert.deepEqual([v.funded, v.fundings, v.revolver, v.one_time, v.first_on, v.last_on, v.open, v.missing_paperwork], [2400000, 3, 2350000, 50000, "2025-09-01", "2026-05-01", 1, 3]);
  assert.deepEqual([list[1].health, list[1].health_note, list[1].funded], ["sunset", "$8K due", 0]);

  await updateRequest(db, a.id, { agreement: true, ucc_filed: "1" }, ME, []);
  assert.equal((await portfolio(db))[0].missing_paperwork, 2);
  assert.deepEqual((await companyFundings(db, veiled.id)).map((r) => r.sent_on), ["2026-05-01", "2026-04-01", "2025-09-01"]);
  assert.equal((await companyFundings(db, veiled.id))[2].agreement, 1);
});

test("portfolio: health and the access checklist are checked, and every change is on the record", async () => {
  const db = testDb();
  const d = await createDeal(db, { company: "Fadwa Masala", kind: "capital", stage: "live" }, ME);
  await updateHealth(db, d.id, { health: "at_risk", sector: "Food", access_shopify: "yes", access_accountant: "no" }, ME);
  const row = await db.prepare("SELECT health, sector, access_shopify, access_qb, access_accountant FROM deals WHERE id = ?").bind(d.id).first();
  assert.deepEqual({ ...row }, { health: "at_risk", sector: "Food", access_shopify: "yes", access_qb: null, access_accountant: "no" });
  assert.ok((await getDeal(db, d.id)).events.some((e) => e.text === "Health: At risk · Sector: Food · Shopify access: yes · Accountant access: no"));
  await assert.rejects(updateHealth(db, d.id, { health: "great", access_bank: "maybe" }, ME), (e) => e instanceof CapitalError && Boolean(e.fields.health && e.fields.access_bank));
  await assert.rejects(updateHealth(db, "nope", { health: "sunset" }, ME), (e) => e.status === 404);
  const before = (await getDeal(db, d.id)).events.length;
  await updateHealth(db, d.id, { health: "at_risk" }, ME);
  assert.equal((await getDeal(db, d.id)).events.length, before, "no change, nothing logged");
  await updateHealth(db, d.id, { health: "", access_shopify: "na" }, ME);
  assert.deepEqual({ ...(await db.prepare("SELECT health, access_shopify FROM deals WHERE id = ?").bind(d.id).first()) }, { health: null, access_shopify: "na" });
});

test("portfolio: the export is one row per funding, and safe to open in a spreadsheet", async () => {
  const db = testDb();
  const d = await createDeal(db, { company: "=HYPERLINK(\"x\")", kind: "capital", stage: "live" }, ME);
  await updateHealth(db, d.id, { health: "maintain", health_note: "Pays, on time" }, ME);
  let r = await createRequest(db, { deal_id: d.id, title: "Spring PO", amount: 1000, structure: "revolver", notes: "line one\nline two" }, ME);
  r = await updateRequest(db, r.id, { status: "approved", amount_approved: 900 }, ME, []);
  await updateRequest(db, r.id, { status: "sent", sent_on: "2026-03-02" }, ME, [], "2026-12-17");
  await createRequest(db, { deal_id: d.id, title: "Not sent", amount: 5 }, ME);
  const head = (await portfolioCsv(db)).split("\n")[0];
  assert.match(head, /^Company,Sector,Health,Health note,Funding,First round or draw,Structure,Date sent,Asked,Approved,Sent,Agreement,UCC filing,Notes$/);
  const csv = await portfolioCsv(db);
  assert.equal(csv.trim().split("\n").filter((l) => l.startsWith('"\'=')).length, 1, "one funding, the unsent request left out");
  assert.ok(csv.includes('"\'=HYPERLINK(""x"")"'), "a formula-looking cell is defused");
  assert.ok(csv.includes(',Maintain,"Pays, on time",Spring PO,Draw,Revolver,2026-03-02,1000,900,900,No,No,"line one\nline two"'));
});

// ---- sheet-style entry ------------------------------------------------------------------------

test("record a funding: one step, finds the company by name or adds it, and approvers only", async () => {
  const db = testDb();
  const veiled = await createDeal(db, { company: "Veiled", kind: "capital", stage: "live" }, ME);
  const r = await recordFunding(db, { company: "veiled", amount: "500k", sent_on: "2026-09-15", structure: "revolver", agreement: true }, ME, [], "2026-12-17");
  assert.deepEqual([r.deal_id, r.status, r.amount, r.amount_approved, r.amount_sent, r.sent_on, r.title, r.structure, r.agreement, r.ucc_filed, r.kind, r.source],
    [veiled.id, "sent", 500000, 500000, 500000, "2026-09-15", "Revolver draw", "revolver", 1, 0, "application", "desk"], "matched ignoring case");
  assert.equal((await recordFunding(db, { deal_id: veiled.id, amount: 1000 }, ME, [], "2026-12-17")).kind, "draw");
  assert.ok((await getDeal(db, veiled.id)).events.some((e) => e.text === "Funding recorded: Revolver draw, $500,000 sent on 2026-09-15 (revolver)"));

  const n = await recordFunding(db, { company: "  Brand New Co ", amount: 2500, title: "First PO", sector: "Food" }, ME, [], "2026-12-17");
  const co = await getDeal(db, n.deal_id);
  assert.deepEqual([co.deal.company, co.deal.kind, co.deal.stage, n.sent_on, n.title], ["Brand New Co", "capital", "live", "2026-12-17", "First PO"], "a new name becomes a live funding client; date defaults to today");
  assert.equal((await companyNames(db)).filter((c) => c.company === "Brand New Co").length, 1);

  await assert.rejects(recordFunding(db, { amount: "x", sent_on: "2027-01-01" }, ME, [], "2026-12-17"), (e) => Boolean(e.fields.amount && e.fields.sent_on && e.fields.company));
  await assert.rejects(recordFunding(db, { company: "Veiled", amount: 1 }, ME, ["safeer@souq.capital"]), (e) => e.status === 403);
});

test("editing a funding already sent: amounts stay in step, the change is on the record, approvers only", async () => {
  const db = testDb();
  const d = await createDeal(db, { company: "Fith", kind: "capital", stage: "live" }, ME);
  const r = await recordFunding(db, { deal_id: d.id, amount: 27270, sent_on: "2025-11-01", title: "Fith V" }, ME, [], "2026-12-17");
  const e = await updateRequest(db, r.id, { amount_sent: "$27,270.40", sent_on: "2025-11-02", title: "Fith V (Nov)", structure: "revolver", ucc_filed: 1 }, ME, [], "2026-12-17");
  assert.deepEqual([e.amount_sent, e.amount_approved, e.amount, e.sent_on, e.status, e.title, e.structure, e.ucc_filed], [27270, 27270, 27270, "2025-11-02", "sent", "Fith V (Nov)", "revolver", 1]);
  const e2 = await updateRequest(db, r.id, { amount_sent: "28k" }, ME, [], "2026-12-17");
  assert.deepEqual([e2.amount_sent, e2.amount_approved, e2.amount], [28000, 28000, 28000], "a typo fix carries asked and approved along");
  const history = (await getDeal(db, d.id)).events.map((x) => x.text);
  assert.ok(history.includes('Funding edited (Fith V, 2025-11-01): name "Fith V" to "Fith V (Nov)", date 2025-11-01 to 2025-11-02, made a revolver draw, UCC filed'));
  assert.ok(history.includes("Funding edited (Fith V (Nov), 2025-11-02): amount $27,270 to $28,000"));
  await assert.rejects(updateRequest(db, r.id, { sent_on: "2099-01-01" }, ME, [], "2026-12-17"), (x) => x.fields.sent_on === "That date hasn't happened yet.");
  await assert.rejects(updateRequest(db, r.id, { amount_sent: 1 }, ME, ["safeer@souq.capital"]), (x) => x.status === 403);
  assert.equal((await updateRequest(db, r.id, { agreement: 1, notes: "Signed" }, ME, ["safeer@souq.capital"])).agreement, 1, "paperwork and notes are anyone's to tick");
});

test("removing a row: what it was goes on the record first, and money sent is for approvers", async () => {
  const db = testDb();
  const d = await createDeal(db, { company: "Veiled", kind: "capital", stage: "live" }, ME);
  const sent = await recordFunding(db, { deal_id: d.id, amount: 25000, sent_on: "2026-04-30" }, ME, [], "2026-12-17");
  const ask = await createRequest(db, { deal_id: d.id, title: "Logged twice", amount: 5 }, ME);
  await assert.rejects(deleteRequest(db, sent.id, ME, ["safeer@souq.capital"]), (e) => e.status === 403);
  await deleteRequest(db, ask.id, ME, ["safeer@souq.capital"]);
  await deleteRequest(db, sent.id, ME, []);
  assert.deepEqual(await listDealRequests(db, d.id), []);
  const history = (await getDeal(db, d.id)).events.map((x) => x.text);
  assert.ok(history.includes("Removed capital request: Logged twice, $5 (Requested)"));
  assert.ok(history.includes("Removed funding: Veiled, $25,000 sent 2026-04-30 (Money sent)"));
  await assert.rejects(deleteRequest(db, sent.id, ME, []), (e) => e.status === 404);
});

test("adding a company, and renaming one", async () => {
  const db = testDb();
  const a = await addCompany(db, { company: "CarePlus", sector: "Medical", health: "sunset", health_note: "$8K due" }, ME);
  assert.equal(a.existed, false);
  assert.deepEqual((await portfolio(db)).map((c) => [c.company, c.health, c.health_note, c.sector, c.funded]), [["CarePlus", "sunset", "$8K due", "Medical", 0]]);
  const old = await createDeal(db, { company: "Noun", kind: "capital", stage: "live" }, ME);
  const b = await addCompany(db, { company: "NOUN" }, ME);
  assert.deepEqual([b.deal_id, b.existed], [old.id, true], "an existing company isn't doubled");
  await updateHealth(db, old.id, { company: "Noun Naturals" }, ME);
  assert.equal((await getDeal(db, old.id)).deal.company, "Noun Naturals");
  assert.ok((await getDeal(db, old.id)).events.some((e) => e.text === "Renamed from Noun to Noun Naturals"));
  await assert.rejects(updateHealth(db, old.id, { company: " " }, ME), (e) => e.fields.company === "A company needs a name.");
  await assert.rejects(addCompany(db, { company: "" }, ME), (e) => e.status === 400);
});

// ---- comments and to-dos ------------------------------------------------------------------------
import { mentionsIn, addComment, editComment, deleteComment, pinComment, mentionsFor, addTodo, updateTodo, deleteTodo, todosFor, dealTodos, activityCounts, TeamworkError } from "../functions/_lib/teamwork.ts";
const DESK = ["amna@joinsouq.com", "ahmad@souq.capital", "safeer@souq.capital"];

test("comments: @mentions match the team by first name or email, nothing else", () => {
  assert.deepEqual(mentionsIn("@Ahmad can you check this? cc @safeer@souq.capital, and @bob", DESK), [AHMAD, "safeer@souq.capital"]);
  assert.deepEqual(mentionsIn("email me at amna@joinsouq.com", DESK), [], "an email address in passing isn't a mention");
  assert.deepEqual(mentionsIn("@ahmad. @AHMAD!", DESK), [AHMAD]);
});

test("comments: post, mention, edit your own, pin anyone's, delete leaves a trace", async () => {
  const db = testDb();
  const d = await createDeal(db, { company: "Summer Evenings", kind: "accelerator" }, ME);
  let ev = await addComment(db, d.id, "  @Ahmad can you send proposal v2? @amna  ", ME, DESK);
  const c = ev.find((e) => e.kind === "note");
  assert.deepEqual([c.text, c.mentions, c.who], ["@Ahmad can you send proposal v2? @amna", AHMAD, ME], "trimmed; mentioning yourself doesn't count");
  assert.deepEqual((await mentionsFor(db, AHMAD)).map((m) => [m.company, m.who]), [["Summer Evenings", ME]]);
  assert.deepEqual(await mentionsFor(db, "safeer@souq.capital"), []);

  await assert.rejects(editComment(db, d.id, c.id, "hijack", AHMAD, DESK), (e) => e instanceof TeamworkError && e.status === 403);
  ev = await editComment(db, d.id, c.id, "@Safeer can you send it instead?", ME, DESK);
  const edited = ev.find((e) => e.id === c.id);
  assert.deepEqual([edited.text, edited.mentions, Boolean(edited.edited_at)], ["@Safeer can you send it instead?", "safeer@souq.capital", true]);
  assert.deepEqual(await mentionsFor(db, AHMAD), [], "the mention moves with the edit");

  ev = await pinComment(db, d.id, c.id, true, AHMAD);
  assert.equal(ev.find((e) => e.id === c.id).pinned, 1, "anyone can pin");
  await assert.rejects(deleteComment(db, d.id, c.id, AHMAD), (e) => e.status === 403);
  ev = await deleteComment(db, d.id, c.id, ME);
  assert.equal(ev.some((e) => e.id === c.id), false);
  assert.ok(ev.some((e) => e.kind === "change" && e.text === "Deleted a comment" && e.who === ME));
  await assert.rejects(addComment(db, d.id, "   ", ME, DESK), /Write the comment first/);
  await assert.rejects(addComment(db, "nope", "hi", ME, DESK), (e) => e.status === 404);
  await assert.rejects(pinComment(db, d.id, 99999, true, ME), (e) => e.status === 404);
});

test("to-dos: add with who and when, tick off on the record, only the adder deletes, Today shows yours", async () => {
  const db = testDb();
  const d = await createDeal(db, { company: "FOUND", kind: "accelerator" }, ME);
  let list = await addTodo(db, d.id, { text: " Review Shopify numbers ", owner: "AHMAD@souq.capital", due: "2026-12-20" }, ME, DESK);
  await addTodo(db, d.id, { text: "Book the kickoff" }, ME, DESK);
  list = await dealTodos(db, d.id);
  assert.deepEqual(list.map((t) => [t.text, t.owner, t.due, t.source]), [["Review Shopify numbers", AHMAD, "2026-12-20", "manual"], ["Book the kickoff", null, null, "manual"]], "dated first");
  await assert.rejects(addTodo(db, d.id, { text: "", owner: "bob@x.com", due: "soon" }, ME, DESK), (e) => Boolean(e.fields.text && e.fields.owner && e.fields.due));

  assert.deepEqual((await todosFor(db, AHMAD)).map((t) => [t.company, t.text]), [["FOUND", "Review Shopify numbers"]]);
  const counts = await activityCounts(db);
  assert.deepEqual(counts[d.id], { comments: 0, todos: 2, todo_due: "2026-12-20" });

  const t = list[0];
  list = await updateTodo(db, t.id, { done: true }, AHMAD, DESK);
  assert.ok(list.find((x) => x.id === t.id).done_at);
  assert.ok((await getDeal(db, d.id)).events.some((e) => e.text === "Done: Review Shopify numbers" && e.who === AHMAD));
  assert.deepEqual(await todosFor(db, AHMAD), []);
  list = await updateTodo(db, t.id, { done: false, due: "", owner: "" }, ME, DESK);
  assert.deepEqual([list.find((x) => x.id === t.id).done_at, list.find((x) => x.id === t.id).due], [null, null]);

  await assert.rejects(deleteTodo(db, t.id, AHMAD), (e) => e.status === 403);
  list = await deleteTodo(db, t.id, ME);
  assert.equal(list.length, 1);
  await assert.rejects(updateTodo(db, 99999, { done: true }, ME, DESK), (e) => e.status === 404);
});
