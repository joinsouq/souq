// Tests for setting up a client added on the desk: folder, card and upload
// link, made once each, with nothing doubled up when a step fails or Asana
// reports the new card early. Drive and Asana are played by stand-ins.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createDeal, getDeal, listDeals, updateDeal, syncCard, docsRequest, uploadLinkFrom, deskDealFrom } from "../functions/_lib/deals.ts";
import { setUpClient, cardNotesFor, dealRecord, withContact, setupSaid, clientTitle, HOLD_MARK } from "../functions/_lib/setup.ts";
import { documentsRequest } from "../functions/_lib/email.ts";
import { docPathFromNotes, FORMS } from "../artifacts/souq-capital/src/intake/forms.ts";

const ME = "amna@joinsouq.com";
// What the upload page and the Asana webhook use to find who to email (api/documents.ts, api/asana-webhook.ts).
const CONTACT = /Contact:\s*([^,·\n]+)[^·\n]*·\s*([^\s·]+@[^\s·]+)/;

function testDb() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");
  const dir = new URL("../migrations/", import.meta.url);
  for (const f of readdirSync(dir).sort()) sqlite.exec(readFileSync(new URL(f, dir), "utf8"));
  const stmt = (sql, values = []) => ({
    bind: (...v) => stmt(sql, v),
    first: async () => sqlite.prepare(sql).get(...values) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...values) }),
    run: async () => sqlite.prepare(sql).run(...values),
  });
  return { prepare: (sql) => stmt(sql), batch: async (stmts) => { for (const s of stmts) await s.run(); } };
}

function standIns(over = {}) {
  const log = [];
  const cards = {};
  const io = {
    asana: true,
    createFolder: async (name) => { log.push(["folder", name]); return { id: "Folder_1-a" }; },
    folderUsable: async () => true,
    saveDoc: async (name, text) => { log.push(["doc", name, text]); },
    createCard: async (c) => { log.push(["card", c]); cards["1220000000000001"] = c.notes; return { gid: "1220000000000001", url: "https://app.asana.com/0/1/1220000000000001" }; },
    cardNotes: async (gid) => cards[gid] ?? "",
    updateNotes: async (gid, notes) => { log.push(["notes", gid]); cards[gid] = notes; },
    uploadLink: (ref) => `https://joinsouq.com/apply/documents?ref=${ref}&t=signed_sig-1`,
    deskLink: (id) => `https://joinsouq.com/admin?deal=${id}`,
    ...over,
  };
  return { io, log, cards, count: (k) => log.filter((l) => l[0] === k).length };
}
const ELAICHI = { company: "elaichi co.", contact_name: 'Muhammad "Mojo" Joyo', contact_email: "mojo@example.com", ask: "Inventory financing for packaged chai", amount: 80000 };

test("a deal added by hand gets its folder, card and upload link, and nothing is sent", async () => {
  const db = testDb();
  const d = await createDeal(db, ELAICHI, ME);
  const s = standIns();
  const r = await setUpClient(db, d.id, s.io);
  assert.deepEqual(r, { status: "ready", made: ["folder", "card", "link"], folderId: "Folder_1-a" });
  const { deal } = await getDeal(db, d.id);
  assert.equal(deal.drive_url, "https://drive.google.com/drive/folders/Folder_1-a");
  assert.equal(deal.asana_gid, "1220000000000001");
  assert.equal(deal.upload_link, "https://joinsouq.com/apply/documents?ref=1220000000000001.Folder_1-a&t=signed_sig-1");
  assert.equal(deal.docs_sent_at, null, "making the link doesn't count as sending it");
  assert.equal(docsRequest(deal).send, true, "the desk can now email it");

  const notes = s.cards["1220000000000001"];
  assert.deepEqual(notes.match(CONTACT).slice(1).map((x) => x.trim()), ['Muhammad "Mojo" Joyo', "mojo@example.com"], "the upload page can find who to email its code to");
  assert.equal(uploadLinkFrom(notes), deal.upload_link);
  assert.equal(docPathFromNotes(notes), "funding");
  assert.ok(!/80,?000/.test(notes), "the amount stays off the card");
  assert.match(s.log.find((l) => l[0] === "doc")[2], /\$80,000/, "and is in the folder's record");
  assert.equal(clientTitle(deal), 'elaichi co. (Muhammad "Mojo" Joyo)');

  assert.deepEqual((await setUpClient(db, d.id, s.io)).made, [], "running it again makes nothing");
  assert.equal(s.count("folder") + s.count("card"), 2);
});

test("a step that fails is picked up where it stopped, with no second folder or card", async () => {
  const db = testDb();
  const d = await createDeal(db, ELAICHI, ME);
  const quiet = console.error; console.error = () => {};
  try {
    const s = standIns();
    const card = s.io.createCard; const update = s.io.updateNotes;
    s.io.createCard = async () => { throw new Error("Asana 500"); };
    assert.deepEqual(await setUpClient(db, d.id, s.io), { status: "failed", made: ["folder"], folderId: "Folder_1-a" });
    s.io.createCard = card;
    s.io.updateNotes = async () => { throw new Error("Asana 500"); };
    assert.equal((await setUpClient(db, d.id, s.io)).status, "failed");
    assert.equal((await getDeal(db, d.id)).deal.upload_link, null, "a link that isn't on the card isn't kept");
    s.io.updateNotes = update;
    assert.deepEqual((await setUpClient(db, d.id, s.io)).made, ["link"]);
    assert.equal(s.count("folder"), 1); assert.equal(s.count("card"), 1);
    assert.match(s.cards["1220000000000001"], /^Upload page type: funding$/m);
  } finally { console.error = quiet; }
});

test("Asana reporting the new card before the desk has saved it doesn't add the client twice", async () => {
  const db = testDb();
  const d = await createDeal(db, { ...ELAICHI, stage: "intro" }, ME);
  const s = standIns();
  const make = s.io.createCard;
  s.io.createCard = async (c) => {
    const card = await make(c);
    // The webhook lands first, while the card still sits in the project's default column.
    assert.equal(await syncCard(db, { gid: card.gid, name: c.name, notes: c.notes, url: card.url, sectionGid: "1218558113663017" }, "Asana", { follow: true }), "unchanged");
    return card;
  };
  assert.equal((await setUpClient(db, d.id, s.io)).status, "ready");
  const all = await listDeals(db);
  assert.equal(all.length, 1);
  assert.equal(all[0].stage, "intro", "and the default column doesn't move the deal back");
  assert.equal(all[0].asana_gid, "1220000000000001");
  assert.equal(deskDealFrom(s.cards["1220000000000001"]), d.id);

  // A copy of that card is a different card: it still comes in as its own deal, and never takes over the first one's.
  await syncCard(db, { gid: "1220000000000002", name: "Copy", notes: s.cards["1220000000000001"], sectionGid: "1218558113663017" }, "Asana", { follow: true });
  assert.equal((await getDeal(db, d.id)).deal.asana_gid, "1220000000000001");
});

test("a deal already at Documents requested is held, so making its card can't email the founder", async () => {
  const db = testDb();
  const s = standIns();
  const d = await createDeal(db, { ...ELAICHI, stage: "documents" }, ME);
  await setUpClient(db, d.id, s.io);
  assert.ok(s.log.find((l) => l[0] === "card")[1].notes.includes(HOLD_MARK), "from the moment the card exists");
  assert.ok(s.cards["1220000000000001"].includes(HOLD_MARK));
  assert.ok(!cardNotesFor(d, { desk: "x", folderId: "y" }).includes(HOLD_MARK));
});

test("linked folders: used when the upload page can save there, refused with a reason when it can't", async () => {
  const db = testDb();
  const mine = await createDeal(db, { company: "A", drive_url: "https://drive.google.com/drive/u/0/folders/Own_folder-9" }, ME);
  const s = standIns();
  const r = await setUpClient(db, mine.id, s.io);
  assert.equal(r.folderId, "Own_folder-9"); assert.deepEqual(r.made, ["card", "link"]);
  const out = standIns({ folderUsable: async () => false });
  const b = await createDeal(db, { company: "B", drive_url: "https://drive.google.com/drive/folders/Elsewhere" }, ME);
  assert.equal((await setUpClient(db, b.id, out.io)).status, "outside");
  const c = await createDeal(db, { company: "C", drive_url: "https://docs.google.com/document/d/abc/edit" }, ME);
  assert.equal((await setUpClient(db, c.id, out.io)).status, "one-doc");
  assert.equal(out.log.length, 0, "nothing is made for either");
});

test("the right page for each kind, closed deals left alone, and no Asana means no link", async () => {
  const db = testDb();
  const run = async (input, over) => { const d = await createDeal(db, input, ME); const s = standIns({ createCard: async (c) => ({ gid: String(1230000000000000 + Math.floor(Math.random() * 1e9)), url: "u", c }), ...over }); return { r: await setUpClient(db, d.id, s.io), deal: (await getDeal(db, d.id)).deal, s }; };
  assert.equal((await run({ company: "S", kind: "services" })).deal.upload_link, null);
  assert.deepEqual((await run({ company: "S2", kind: "services" })).r.made, ["folder", "card"]);
  assert.equal((await run({ company: "P", stage: "rejected" })).r.status, "closed");
  const off = await run({ company: "N" }, { asana: false });
  assert.equal(off.r.status, "no-asana"); assert.deepEqual(off.r.made, ["folder"]);
  const notes = (kind, ask) => cardNotesFor({ company: "X", kind, ask, contact_name: null, contact_email: null, legal_name: null }, { desk: "d", folderId: "f" });
  assert.equal(docPathFromNotes(notes("accelerator")), "accelerator");
  assert.equal(docPathFromNotes(notes("3pl")), "3pl");
  assert.equal(docPathFromNotes(notes("capital", FORMS.accelerator.choice)), "funding", "the stated type wins over words in the ask");
  assert.equal(docPathFromNotes(`Submitted via the website: ${FORMS.accelerator.choice}`), "accelerator", "website cards read as before");
});

test("changing the contact changes who the upload page emails, and keeps the rest of the card", () => {
  const site = "Submitted Dec 1 via the website: x\nContact: Lena Example, CEO · lena@old.com · 555 1234\nSells: Tea";
  const who = (contact_name, contact_email) => ({ company: "Sunny", contact_name, contact_email });
  assert.equal(withContact(site, who("Lena Example", "lena@new.com")), "Submitted Dec 1 via the website: x\nContact: Lena Example, CEO · lena@new.com · 555 1234\nSells: Tea");
  assert.equal(withContact(site, who("Sam Other", "sam@new.com")).split("\n")[1], "Contact: Sam Other · sam@new.com", "a new person doesn't inherit the old one's role and phone");
  assert.match(withContact("Added on the Deal Desk: x", who(null, "a@b.co")), /^Contact: Sunny · a@b\.co\nAdded/);
  assert.equal(withContact(site, who("Lena Example", "lena@old.com")), site);
  assert.deepEqual(withContact(site, who("Bad · Name, (x)", "b@c.co")).match(CONTACT).slice(1), ["Bad Name x ", "b@c.co"], "separators in a name can't break the line");
});

test("the history line, and the record kept in their folder", async () => {
  assert.equal(setupSaid([]), null);
  assert.equal(setupSaid(["link"]), "Set up their upload page");
  assert.equal(setupSaid(["folder", "card", "link"]), "Set up their Drive folder, Asana card and upload page");
  const db = testDb();
  const d = await createDeal(db, ELAICHI, ME);
  const { deal } = await updateDeal(db, d.id, { summary: "Packaged chai." }, ME);
  assert.match(dealRecord(deal), /not a website application[\s\S]*Amount: \$80,000[\s\S]*Packaged chai\.$/);
});

test("the upload email greets people by the name they use, and reads right for a company ending in a period", () => {
  const mail = (name, company) => documentsRequest({ to: "a@b.co", name, company, link: "https://x", needed: ["Balance sheets"] }).paragraphs.join("\n");
  assert.match(mail('Muhammad "Mojo" Joyo', "elaichi co."), /^Hi Mojo,[\s\S]*about elaichi co\. The next/);
  assert.match(mail("Lena Example", "Sunny"), /^Hi Lena,[\s\S]*about Sunny\. The next/);
});
