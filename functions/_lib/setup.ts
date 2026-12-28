// Setting up a client that was added on the desk by hand (or from an email),
// so it ends up with everything a website application gets: a private Drive
// folder, an Asana card while Asana is in use, and the founder's document
// upload page with its private link.
//
// The upload page reads who to send its code to, and which documents to ask
// for, from the Asana card. That is why the card is made here too.
//
// It works in steps and saves each one as it goes, so if Drive or Asana fails
// halfway, running it again carries on from there. It never emails anyone.
//
// Imports nothing at run time (Drive and Asana are passed in), so the tests can use it.

import type { Db, Deal, Stage } from "./deals.js";

export type UploadPath = "funding" | "accelerator" | "3pl";
/** Which document list a client gets, or null for the kinds that have no upload page. */
export const uploadPathFor = (kind: Deal["kind"]): UploadPath | null =>
  kind === "capital" ? "funding" : kind === "accelerator" ? "accelerator" : kind === "3pl" ? "3pl" : null;

/** Written on a card made while its deal is already at Documents requested: tells the card's own trigger not to email the founder. */
export const HOLD_MARK = "Upload link not emailed yet: send it from the Deal Desk";

export type SetupIo = {
  /** False when Asana isn't connected on this site. */
  asana: boolean;
  createFolder(name: string): Promise<{ id: string }>;
  /** Whether a linked folder is one the upload page can save into (it has to be in the Souq Clients drive). */
  folderUsable(id: string): Promise<boolean>;
  saveDoc(name: string, text: string, folderId: string): Promise<unknown>;
  createCard(card: { name: string; notes: string; stage: Stage; kind: Deal["kind"]; ball: Deal["ball"] }): Promise<{ gid: string; url: string }>;
  cardNotes(gid: string): Promise<string>;
  updateNotes(gid: string, notes: string): Promise<unknown>;
  /** The signed upload link for "<card id>.<folder id>". */
  uploadLink(ref: string): string;
  deskLink(dealId: string): string;
};

export type SetupStatus =
  | "ready"      // everything this kind of client gets is in place
  | "closed"     // parked or rejected: nothing to set up
  | "one-doc"    // the deal links to a single document, not a folder
  | "outside"    // the linked folder isn't in the Souq Clients drive
  | "no-asana"   // folder made, but the upload page needs a card and Asana isn't connected
  | "failed";    // Drive or Asana didn't answer: try again
export type SetupResult = { status: SetupStatus; made: ("folder" | "card" | "link")[]; folderId: string | null };

const folderIn = (url: string | null) => String(url || "").match(/drive\.google\.com\/drive\/(?:u\/\d+\/)?folders\/([\w-]+)/)?.[1] ?? null;
const oneLine = (v: unknown, max = 300) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const person = (v: unknown) => oneLine(v, 120).replace(/[·,()]/g, " ").replace(/\s+/g, " ").trim();

/** "Company (Person)", the way website applications are named. */
export function clientTitle(d: Pick<Deal, "company" | "contact_name">) {
  const who = person(d.contact_name);
  return who && who !== d.company ? `${d.company} (${who})` : d.company;
}

/** The card's Contact line. The upload page emails its code to the address here. */
function contactLine(d: Pick<Deal, "company" | "contact_name" | "contact_email">) {
  const name = person(d.contact_name) || person(d.company);
  return d.contact_email ? `Contact: ${name} · ${d.contact_email}` : d.contact_name ? `Contact: ${name}` : "";
}

export function cardNotesFor(d: Deal, opts: { desk: string; folderId: string; link?: string; hold?: boolean }): string {
  const path = uploadPathFor(d.kind);
  return [
    `Added on the Deal Desk: ${opts.desk}`,
    contactLine(d),
    d.legal_name && `Legal name: ${oneLine(d.legal_name)}`,
    d.ask && `Wants: ${oneLine(d.ask)}`,
    path && `Upload page type: ${path}`,
    "\n" + `Client folder (need-to-know): https://drive.google.com/drive/folders/${opts.folderId}`,
    opts.hold && "\n" + HOLD_MARK,
    opts.link && "\n" + `Document upload link:\n${opts.link}`,
  ].filter(Boolean).join("\n");
}

/** What the desk knows about the client, for the record kept in their folder and for the cover sheet. */
export function dealRecord(d: Deal): string {
  return [
    `${d.company}, added on the Deal Desk by the Souq team (not a website application)`,
    d.legal_name && `Legal name: ${d.legal_name}`,
    (d.contact_name || d.contact_email) && `Contact: ${[d.contact_name, d.contact_email].filter(Boolean).join(", ")}`,
    `Type: ${d.kind}`,
    d.ask && `Wants: ${d.ask}`,
    d.amount != null && `Amount: $${d.amount.toLocaleString("en-US")}`,
    d.summary && `\n${d.summary}`,
  ].filter(Boolean).join("\n");
}

const LINK = /https?:\/\/[^\s/]+\/apply\/documents\?ref=[\w.-]+&t=[\w.-]+/;

export async function setUpClient(db: Db, dealId: string, io: SetupIo): Promise<SetupResult> {
  const read = () => db.prepare("SELECT * FROM deals WHERE id = ?").bind(dealId).first<Deal>();
  const made: SetupResult["made"] = [];
  const d = await read();
  if (!d || d.stage === "passed" || d.stage === "rejected") return { status: "closed", made, folderId: null };
  let folderId = folderIn(d.drive_url);
  if (d.upload_link) return { status: "ready", made, folderId };
  const path = uploadPathFor(d.kind);

  try {
    // 1. Their folder in the Souq Clients drive. One that's already linked is used as it is.
    if (d.drive_url && !folderId) return { status: "one-doc", made, folderId: null };
    if (folderId) {
      if (!(await io.folderUsable(folderId))) return { status: "outside", made, folderId };
    } else {
      folderId = (await io.createFolder(clientTitle(d))).id;
      await db.prepare("UPDATE deals SET drive_url = ? WHERE id = ?").bind(`https://drive.google.com/drive/folders/${folderId}`, d.id).run();
      made.push("folder");
      const day = new Date().toLocaleDateString("en-US", { timeZone: "America/New_York", dateStyle: "medium" });
      await io.saveDoc(`Deal record from the desk (${day})`, dealRecord(d), folderId).catch((e) => console.error("setup: record not saved", d.id, e));
    }

    // 2. The Asana card. The link in its first line ties it to this deal, so Asana telling the desk about
    //    the new card can never add the client a second time (see syncCard).
    if (!io.asana) return { status: path || !d.asana_gid ? "no-asana" : "ready", made, folderId };
    const base = { desk: io.deskLink(d.id), folderId, hold: d.stage === "documents" && !d.docs_sent_at };
    let gid = d.asana_gid;
    let notes: string;
    if (gid) notes = await io.cardNotes(gid);
    else {
      notes = cardNotesFor(d, base);
      const card = await io.createCard({ name: clientTitle(d), notes, stage: d.stage, kind: d.kind, ball: d.ball });
      gid = card.gid;
      await db.prepare("UPDATE deals SET asana_gid = ?, asana_url = ? WHERE id = ?").bind(card.gid, card.url, d.id).run();
      made.push("card");
    }
    if (!path) return { status: "ready", made, folderId };

    // 3. The founder's private upload link, on the card and on the deal. A link already on the card is kept.
    let link = notes.match(LINK)?.[0] ?? null;
    if (!link) {
      link = io.uploadLink(`${gid}.${folderId}`);
      const next = made.includes("card") ? cardNotesFor(d, { ...base, link }) : [
        withContact(notes, d),
        `Upload page type: ${path}`,
        base.hold && HOLD_MARK,
        `Document upload link:\n${link}`,
      ].filter(Boolean).join("\n\n");
      await io.updateNotes(gid, next);
      made.push("link");
    }
    await db.prepare("UPDATE deals SET upload_link = ? WHERE id = ?").bind(link, d.id).run();
    return { status: "ready", made, folderId };
  } catch (e) {
    console.error("client setup failed", dealId, made, e);
    return { status: "failed", made, folderId };
  }
}

/**
 * Card notes with the deal's current contact on the Contact line. The upload
 * page sends its code to that address, so when the contact changes on the desk
 * the card has to change too. A role or phone number stays unless it's a
 * different person now.
 */
export function withContact(notes: string, d: Pick<Deal, "company" | "contact_name" | "contact_email">): string {
  const line = contactLine(d);
  if (!line) return notes;
  const old = notes.match(/^Contact:.*$/m)?.[0];
  if (!old) return `${line}\n${notes}`;
  const parts = old.replace(/^Contact:\s*/, "").split("·").map((p) => p.trim());
  const [oldName, ...role] = parts[0].split(",");
  const same = oldName.trim() === (person(d.contact_name) || person(d.company));
  const extras = same ? parts.slice(1).filter((p) => p && !/^\S+@\S+$/.test(p)) : [];
  const [name, email] = line.replace(/^Contact:\s*/, "").split(" · ");
  const head = same && role.length ? `${name},${role.join(",")}` : name;
  // A function, so a "$" in someone's details is never read as a replacement pattern.
  return notes.replace(/^Contact:.*$/m, () => `Contact: ${[head, email, ...extras].filter(Boolean).join(" · ")}`);
}

/** The history line for what was just made, or null when nothing was. */
export function setupSaid(made: SetupResult["made"]): string | null {
  const names = { folder: "Drive folder", card: "Asana card", link: "upload page" };
  const list = made.map((m) => names[m]);
  if (!list.length) return null;
  return `Set up their ${list.length > 1 ? `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}` : list[0]}`;
}
