// The Capital stream: every request for money, from the ask to the wire.
//
// A request belongs to a client (a deal on the desk). It's either a brand's
// first application or a later draw from a brand Souq already funds, and it
// moves through Requested -> Docs requested -> Due diligence -> Approved ->
// Money sent, or it's Declined. A first application keeps its deal in step
// (the deal's stage and its Asana card); a draw on a brand we already fund
// leaves the deal where it is. Every move is written to the client's history with
// who made it.
//
// The desk only keeps the record. It never moves money: "Money sent" means
// someone says the wire went out, with the amount and the day.
//
// Who can decide: anyone on the desk can log a request and move it into due
// diligence. Approving, declining and marking money sent are for the people
// named in CAPITAL_APPROVERS when that's set, and for everyone on the desk
// when it isn't.
//
// Imports nothing that talks to the network, so the tests can use it.

import type { Db } from "./deals.js";

export const CAPITAL_STATUSES = ["requested", "docs", "diligence", "approved", "sent", "declined"] as const;
export type CapitalStatus = (typeof CAPITAL_STATUSES)[number];
export const CAPITAL_LABEL: Record<CapitalStatus, string> = { requested: "Requested", docs: "Docs requested", diligence: "Due diligence", approved: "Approved", sent: "Money sent", declined: "Declined" };

export type CapitalRequest = {
  id: string; deal_id: string; kind: "application" | "draw"; purpose: "inventory" | "services" | "other"; title: string;
  amount: number | null; status: CapitalStatus; amount_approved: number | null; decided_at: string | null; decided_by: string | null; decline_reason: string | null;
  amount_sent: number | null; sent_on: string | null; sent_by: string | null; sheet_url: string | null; notes: string | null; source: string;
  requested_at: string; created_by: string; updated_at: string;
};
export type CapitalRow = CapitalRequest & { company: string; deal_stage: string };

export class CapitalError extends Error {
  status: number; fields?: Record<string, string>;
  constructor(status: number, message: string, fields?: Record<string, string>) { super(message); this.status = status; this.fields = fields; }
}

const nowIso = () => new Date().toISOString();
const usd = (n: number | null) => (n == null ? "no amount" : `$${n.toLocaleString("en-US")}`);
const text = (v: unknown) => (v == null ? "" : String(v).trim());

/** "75k", "$1.2M", "80,000" or 80000 -> whole dollars. Empty -> null. Anything else -> undefined. */
function dollars(v: unknown): number | null | undefined {
  if (v == null || v === "") return null;
  if (typeof v === "number") return Number.isFinite(v) && v >= 0 && v <= 1e11 ? Math.round(v) : undefined;
  const m = String(v).trim().replace(/[$,\s]/g, "").match(/^(\d+(?:\.\d+)?)([kmb])?$/i);
  if (!m) return String(v).trim() ? undefined : null;
  const n = Number(m[1]) * ({ k: 1e3, m: 1e6, b: 1e9 }[(m[2] || "").toLowerCase()] ?? 1);
  return n <= 1e11 ? Math.round(n) : undefined;
}
const isDay = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));

/** The people who may approve, decline and mark money sent. Empty means everyone on the desk. */
export const approverList = (raw: unknown) => String(raw || "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
export const canDecide = (who: string, approvers: string[]) => approvers.length === 0 || approvers.includes(who.toLowerCase());

// ---- Logging a request ---------------------------------------------------------------

export type NewRequest = { deal_id: string; title?: unknown; amount?: unknown; kind?: unknown; purpose?: unknown; sheet_url?: unknown; notes?: unknown };

export async function createRequest(db: Db, input: NewRequest, who: string, source: "desk" | "website" = "desk"): Promise<CapitalRequest> {
  const errors: Record<string, string> = {};
  const deal = await db.prepare("SELECT id, company, stage FROM deals WHERE id = ?").bind(text(input.deal_id)).first<{ id: string; company: string; stage: string }>();
  if (!deal) errors.deal_id = "Pick the client this request is for.";
  const title = text(input.title).slice(0, 200);
  if (!title) errors.title = "Say what the money is for.";
  const amount = dollars(input.amount);
  if (amount === undefined) errors.amount = "Use a number like 75000, 75k or 1.2m.";
  const sheet = text(input.sheet_url);
  if (sheet && !/^https:\/\//.test(sheet)) errors.sheet_url = "Paste the full link, starting with https://";
  if (Object.keys(errors).length || !deal) throw new CapitalError(400, "Check the highlighted fields.", errors);

  // A brand's first request is its application; anything after that is a draw.
  const earlier = (await db.prepare("SELECT COUNT(*) AS n FROM capital_requests WHERE deal_id = ?").bind(deal.id).first<{ n: number }>())?.n ?? 0;
  const kind = input.kind === "application" || input.kind === "draw" ? input.kind : earlier === 0 && deal.stage !== "live" ? "application" : "draw";
  const purpose = input.purpose === "services" || input.purpose === "other" ? input.purpose : "inventory";
  const at = nowIso();
  const r: CapitalRequest = {
    id: crypto.randomUUID(), deal_id: deal.id, kind, purpose, title, amount: amount ?? null, status: "requested",
    amount_approved: null, decided_at: null, decided_by: null, decline_reason: null, amount_sent: null, sent_on: null, sent_by: null,
    sheet_url: sheet || null, notes: text(input.notes).slice(0, 4000) || null, source, requested_at: at, created_by: who, updated_at: at,
  };
  const cols = Object.keys(r);
  await db.prepare(`INSERT INTO capital_requests (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).bind(...Object.values(r)).run();
  await log(db, deal.id, who, `Capital request logged: ${title} (${usd(r.amount)})`);
  return r;
}

// ---- Moving and editing a request ------------------------------------------------------

export type RequestPatch = {
  status?: unknown; title?: unknown; amount?: unknown; purpose?: unknown; kind?: unknown; sheet_url?: unknown; notes?: unknown;
  amount_approved?: unknown; decline_reason?: unknown; amount_sent?: unknown; sent_on?: unknown;
};

/**
 * Changes a request. Details (what it's for, the amount asked, the link, notes)
 * can be edited by anyone on the desk. A move to Approved, Declined or Money
 * sent, or back out of one of those, is for approvers only.
 */
export async function updateRequest(db: Db, id: string, patch: RequestPatch, who: string, approvers: string[], today = nowIso().slice(0, 10)): Promise<CapitalRequest> {
  const before = await db.prepare("SELECT * FROM capital_requests WHERE id = ?").bind(id).first<CapitalRequest>();
  if (!before) throw new CapitalError(404, "That request isn't there any more.");
  const next: CapitalRequest = { ...before };
  const errors: Record<string, string> = {};
  const said: string[] = [];

  if ("title" in patch) { const v = text(patch.title).slice(0, 200); v ? (next.title = v) : (errors.title = "Say what the money is for."); }
  if ("amount" in patch) { const n = dollars(patch.amount); n === undefined ? (errors.amount = "Use a number like 75000, 75k or 1.2m.") : (next.amount = n); }
  if ("purpose" in patch && ["inventory", "services", "other"].includes(text(patch.purpose))) next.purpose = text(patch.purpose) as CapitalRequest["purpose"];
  if ("kind" in patch && ["application", "draw"].includes(text(patch.kind))) next.kind = text(patch.kind) as CapitalRequest["kind"];
  if ("sheet_url" in patch) { const v = text(patch.sheet_url); v && !/^https:\/\//.test(v) ? (errors.sheet_url = "Paste the full link, starting with https://") : (next.sheet_url = v || null); }
  if ("notes" in patch) next.notes = text(patch.notes).slice(0, 4000) || null;

  const to = "status" in patch ? (text(patch.status) as CapitalStatus) : before.status;
  if (!CAPITAL_STATUSES.includes(to)) throw new CapitalError(400, "That isn't a step a request can be at.");
  const decision = (s: CapitalStatus) => s === "approved" || s === "declined" || s === "sent";
  const touchesDecision = (to !== before.status && (decision(to) || decision(before.status))) || "amount_approved" in patch || "amount_sent" in patch || "sent_on" in patch || "decline_reason" in patch;
  if (touchesDecision && !canDecide(who, approvers)) throw new CapitalError(403, "Approving, declining and marking money sent are for the capital approvers.");

  if (to !== before.status || touchesDecision) {
    next.status = to;
    if (to === "approved") {
      const n = "amount_approved" in patch ? dollars(patch.amount_approved) : before.amount_approved ?? next.amount;
      if (n === undefined) errors.amount_approved = "Use a number like 75000, 75k or 1.2m.";
      else if (n == null || n <= 0) errors.amount_approved = "Enter the amount approved.";
      else next.amount_approved = n;
      // Coming back from "sent" (a slip): the wire record is cleared, the approval stands.
      next.amount_sent = null; next.sent_on = null; next.sent_by = null; next.decline_reason = null;
      if (before.status !== "approved") { next.decided_at = nowIso(); next.decided_by = who; said.push(`Capital request approved: ${next.title} (${usd(next.amount_approved ?? null)})`); }
    } else if (to === "declined") {
      const why = "decline_reason" in patch ? text(patch.decline_reason).slice(0, 1000) : before.decline_reason || "";
      if (!why) errors.decline_reason = "Say why, in a line. The team will see it.";
      next.decline_reason = why || null; next.amount_approved = null; next.amount_sent = null; next.sent_on = null; next.sent_by = null;
      if (before.status !== "declined") { next.decided_at = nowIso(); next.decided_by = who; said.push(`Capital request declined: ${next.title}. ${why}`); }
    } else if (to === "sent") {
      // Money can only be marked sent on a request that was approved.
      if (before.status !== "approved" && before.status !== "sent") throw new CapitalError(400, "Approve the request first. Money can only be marked sent on an approved request.");
      const n = "amount_sent" in patch ? dollars(patch.amount_sent) : before.amount_sent ?? before.amount_approved;
      if (n === undefined) errors.amount_sent = "Use a number like 75000, 75k or 1.2m.";
      else if (n == null || n <= 0) errors.amount_sent = "Enter the amount that went out.";
      else next.amount_sent = n;
      const day = "sent_on" in patch ? text(patch.sent_on) : before.sent_on || today;
      if (!isDay(day)) errors.sent_on = "Use a date like 2026-12-31.";
      else if (day > today) errors.sent_on = "That date hasn't happened yet.";
      else next.sent_on = day;
      if (before.status !== "sent") { next.sent_by = who; said.push(`Capital request marked as money sent: ${next.title} (${usd(next.amount_sent ?? null)} on ${next.sent_on})`); }
    } else {
      // Back to Requested, Docs requested or Due diligence: any decision is taken off.
      next.amount_approved = null; next.decided_at = null; next.decided_by = null; next.decline_reason = null; next.amount_sent = null; next.sent_on = null; next.sent_by = null;
      if (to !== before.status) said.push(`Capital request moved to ${CAPITAL_LABEL[to]}: ${next.title}`);
    }
  }
  if (Object.keys(errors).length) throw new CapitalError(400, "Check the highlighted fields.", errors);

  next.updated_at = nowIso();
  const cols = Object.keys(next).filter((k) => k !== "id");
  await db.prepare(`UPDATE capital_requests SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ?`).bind(...cols.map((c) => (next as Record<string, unknown>)[c]), id).run();
  for (const line of said) await log(db, next.deal_id, who, line);
  return next;
}

const log = (db: Db, dealId: string, who: string, line: string) =>
  db.prepare("INSERT INTO deal_events (deal_id, at, who, kind, text) VALUES (?, ?, ?, 'change', ?)").bind(dealId, nowIso(), who, line.slice(0, 500)).run();

// ---- Reading --------------------------------------------------------------------------

export const listRequests = async (db: Db) =>
  (await db.prepare("SELECT r.*, d.company AS company, d.stage AS deal_stage FROM capital_requests r JOIN deals d ON d.id = r.deal_id ORDER BY r.updated_at DESC LIMIT 1000").all<CapitalRow>()).results;
export const listDealRequests = async (db: Db, dealId: string) =>
  (await db.prepare("SELECT * FROM capital_requests WHERE deal_id = ? ORDER BY requested_at DESC LIMIT 100").bind(dealId).all<CapitalRequest>()).results;

/** The numbers at the top of the Capital tab. Dollars in each step, and how many requests. */
export function capitalTotals(rows: Pick<CapitalRequest, "status" | "amount" | "amount_approved" | "amount_sent" | "sent_on">[], year = new Date().getUTCFullYear()) {
  const sum = (list: typeof rows, pick: (r: (typeof rows)[number]) => number | null) => list.reduce((n, r) => n + (pick(r) ?? 0), 0);
  const at = (s: CapitalStatus) => rows.filter((r) => r.status === s);
  const sentThisYear = at("sent").filter((r) => String(r.sent_on || "").startsWith(String(year)));
  return {
    requested: { count: at("requested").length, amount: sum(at("requested"), (r) => r.amount) },
    diligence: { count: at("diligence").length, amount: sum(at("diligence"), (r) => r.amount) },
    docs: { count: at("docs").length, amount: sum(at("docs"), (r) => r.amount) },
    // Approved and waiting on the wire: the number someone has to act on.
    approved: { count: at("approved").length, amount: sum(at("approved"), (r) => r.amount_approved) },
    sent: { count: sentThisYear.length, amount: sum(sentThisYear, (r) => r.amount_sent), year },
    waiting: at("requested").length + at("docs").length + at("diligence").length + at("approved").length,
  };
}

/** One line per request, for Claude's picture of a client. */
export const requestLines = (rows: CapitalRequest[]) =>
  rows.map((r) => `- ${r.requested_at.slice(0, 10)} ${r.kind === "application" ? "first application" : "draw"} for ${r.purpose}: "${r.title}", asked ${usd(r.amount)}. ${CAPITAL_LABEL[r.status]}` +
    (r.status === "approved" || r.status === "sent" ? ` at ${usd(r.amount_approved)}` : "") + (r.status === "sent" ? `, ${usd(r.amount_sent)} sent on ${r.sent_on}` : "") + (r.status === "declined" && r.decline_reason ? `: ${r.decline_reason}` : "") + ".");

// ---- Money asks spotted in email --------------------------------------------------------

export type MoneyAsk = {
  mailbox: string; thread_id: string; deal_id: string; company: string; subject: string | null; from_name: string | null;
  last_at: string | null; amount: number | null; what: string; gist: string | null;
};

/** Open money asks Claude found in clients' emails, newest first. Notes on a deal's linked emails are team-visible. */
export const listMoneyAsks = async (db: Db) =>
  (await db.prepare(
    "SELECT t.mailbox, t.thread_id, t.deal_id, d.company AS company, t.subject, t.from_name, t.last_at, t.money_amount AS amount, t.money_what AS what, t.gist " +
    "FROM mail_threads t JOIN deals d ON d.id = t.deal_id WHERE t.state = 'deal' AND t.money_what IS NOT NULL AND d.stage NOT IN ('passed', 'rejected') " +
    "ORDER BY t.last_at DESC LIMIT 50",
  ).all<MoneyAsk>()).results;

/** The ask is handled (logged as a request, or dismissed). It's remembered so the next read doesn't raise it again. */
export async function settleMoneyAsk(db: Db, mailbox: string, threadId: string, label: string) {
  const row = await db.prepare("SELECT money_what FROM mail_threads WHERE mailbox = ? AND thread_id = ? AND state = 'deal'").bind(String(mailbox).toLowerCase(), String(threadId)).first<{ money_what: string | null }>();
  if (!row) throw new CapitalError(404, "That email isn't on a client any more.");
  await db.prepare("UPDATE mail_threads SET money_done = ?, money_amount = NULL, money_what = NULL WHERE mailbox = ? AND thread_id = ?")
    .bind(`${label || row.money_what || "money ask"}`.slice(0, 200), String(mailbox).toLowerCase(), String(threadId)).run();
}

/** A client's own emails, for the request panel: linked threads, newest first. */
export const clientEmails = async (db: Db, dealId: string) =>
  (await db.prepare("SELECT mailbox, thread_id, subject, from_name, last_at, gist, owe, owe_side FROM mail_threads WHERE deal_id = ? AND state = 'deal' ORDER BY last_at DESC LIMIT 6").bind(dealId)
    .all<{ mailbox: string; thread_id: string; subject: string | null; from_name: string | null; last_at: string | null; gist: string | null; owe: string | null; owe_side: string | null }>()).results;


// ---- Keeping a first application's deal in step ------------------------------------------------

/**
 * The deal stage a first application's move should bring its deal to, or null to leave the deal alone.
 * Draws never move the deal (the brand is already funded), and neither does any request on a live deal.
 * The deal only ever moves forward through the pipeline this way, except a decline, which closes it.
 */
export function dealStageFor(r: Pick<CapitalRequest, "kind" | "status">, dealStage: string): string | null {
  if (r.kind !== "application" || ["live", "passed", "rejected"].includes(dealStage)) return null;
  const order = ["new", "intro", "documents", "underwriting", "proposal", "closing", "live"];
  const want = ({ docs: "documents", diligence: "underwriting", sent: "live", declined: "rejected" } as Record<string, string>)[r.status];
  if (!want) return null;
  if (want === "rejected") return want;
  return order.indexOf(want) > order.indexOf(dealStage) ? want : null;
}

/**
 * A founder pressed "Send to Souq" on their upload page. For a brand already live, the uploads are for a draw:
 * its requests waiting on documents move to Due diligence and the deal stays Live. Returns whether the deal is
 * live, so the upload page knows to leave the Asana card where it is. (A first application moves with its card.)
 */
export async function uploadsArrived(db: Db, asanaGid: string, who = "Founder upload"): Promise<boolean> {
  const deal = await db.prepare("SELECT id, stage FROM deals WHERE asana_gid = ?").bind(asanaGid).first<{ id: string; stage: string }>();
  if (!deal || deal.stage !== "live") return false;
  const waiting = (await db.prepare("SELECT id, title FROM capital_requests WHERE deal_id = ? AND status = 'docs'").bind(deal.id).all<{ id: string; title: string }>()).results;
  for (const r of waiting) {
    await db.prepare("UPDATE capital_requests SET status = 'diligence', updated_at = ? WHERE id = ? AND status = 'docs'").bind(nowIso(), r.id).run();
    await log(db, deal.id, who, `Documents uploaded. Capital request moved to Due diligence: ${r.title}`);
  }
  return true;
}
