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
  structure: "one_time" | "revolver"; agreement: number; ucc_filed: number; import_key: string | null;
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

export type NewRequest = { deal_id: string; title?: unknown; amount?: unknown; kind?: unknown; purpose?: unknown; sheet_url?: unknown; notes?: unknown; structure?: unknown };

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
    structure: input.structure === "revolver" ? "revolver" : "one_time", agreement: 0, ucc_filed: 0, import_key: null,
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
  structure?: unknown; agreement?: unknown; ucc_filed?: unknown;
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
  if ("structure" in patch && (patch.structure === "one_time" || patch.structure === "revolver")) next.structure = patch.structure;
  // The paperwork on a funding: the signed agreement and the UCC filing.
  const flag = (v: unknown) => (v === true || v === 1 || v === "1" || v === "true" ? 1 : 0);
  if ("agreement" in patch) next.agreement = flag(patch.agreement);
  if ("ucc_filed" in patch) next.ucc_filed = flag(patch.ucc_filed);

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
      else if (next.amount_sent !== before.amount_sent && before.amount_sent != null) {
        // Fixing the amount on a funding already sent (a typo, like a cell in the sheet): what was asked and
        // approved follow it when they matched the old amount, so the three don't drift apart.
        if (before.amount_approved === before.amount_sent) next.amount_approved = next.amount_sent;
        if (before.amount === before.amount_sent) next.amount = next.amount_sent;
      }
    } else {
      // Back to Requested, Docs requested or Due diligence: any decision is taken off.
      next.amount_approved = null; next.decided_at = null; next.decided_by = null; next.decline_reason = null; next.amount_sent = null; next.sent_on = null; next.sent_by = null;
      if (to !== before.status) said.push(`Capital request moved to ${CAPITAL_LABEL[to]}: ${next.title}`);
    }
  }
  if (Object.keys(errors).length) throw new CapitalError(400, "Check the highlighted fields.", errors);

  // Edits to a funding already sent are on the record field by field, like a change history in the sheet.
  if (before.status === "sent" && next.status === "sent") {
    const was: string[] = [];
    if (next.title !== before.title) was.push(`name "${before.title}" to "${next.title}"`);
    if (next.amount_sent !== before.amount_sent) was.push(`amount ${usd(before.amount_sent)} to ${usd(next.amount_sent)}`);
    if (next.sent_on !== before.sent_on) was.push(`date ${before.sent_on} to ${next.sent_on}`);
    if (next.structure !== before.structure) was.push(next.structure === "revolver" ? "made a revolver draw" : "made one-time");
    if (next.agreement !== before.agreement) was.push(next.agreement ? "agreement on file" : "agreement unmarked");
    if (next.ucc_filed !== before.ucc_filed) was.push(next.ucc_filed ? "UCC filed" : "UCC unmarked");
    if (was.length) said.push(`Funding edited (${before.title}, ${before.sent_on}): ${was.join(", ")}`);
  }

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

// ---- The portfolio: every company Souq has funded, and how it's doing ---------------------------

export const HEALTH = ["maintain", "monitor", "at_risk", "sunset", "tbd"] as const;
export type Health = (typeof HEALTH)[number];
export const HEALTH_LABEL: Record<Health, string> = { maintain: "Maintain", monitor: "Monitor closely", at_risk: "At risk", sunset: "Sunset", tbd: "To decide" };
export const ACCESS = ["access_shopify", "access_qb", "access_bank", "access_accountant"] as const;
type AccessKey = (typeof ACCESS)[number];
const ACCESS_LABEL: Record<AccessKey, string> = { access_shopify: "Shopify", access_qb: "QuickBooks", access_bank: "Bank (read-only)", access_accountant: "Accountant" };
const ACCESS_VALUES = ["yes", "no", "na"] as const;

export type PortfolioCompany = {
  deal_id: string; company: string; stage: string; sector: string | null; health: Health | null; health_note: string | null;
  access: Record<AccessKey, string | null>;
  funded: number; fundings: number; revolver: number; one_time: number; first_on: string | null; last_on: string | null;
  open: number; missing_paperwork: number;
};

/**
 * Every company with money sent, newest funding first, with its totals. A company shows here once Souq has
 * sent it money, or once someone has set its health (so a sunsetting company with a balance due stays visible).
 */
export async function portfolio(db: Db): Promise<PortfolioCompany[]> {
  const rows = (await db.prepare(
    "SELECT d.id AS deal_id, d.company, d.stage, d.sector, d.health, d.health_note, d.access_shopify, d.access_qb, d.access_bank, d.access_accountant, " +
    "COALESCE(SUM(CASE WHEN r.status = 'sent' THEN r.amount_sent END), 0) AS funded, " +
    "COUNT(CASE WHEN r.status = 'sent' THEN 1 END) AS fundings, " +
    "COALESCE(SUM(CASE WHEN r.status = 'sent' AND r.structure = 'revolver' THEN r.amount_sent END), 0) AS revolver, " +
    "COALESCE(SUM(CASE WHEN r.status = 'sent' AND r.structure <> 'revolver' THEN r.amount_sent END), 0) AS one_time, " +
    "MIN(CASE WHEN r.status = 'sent' THEN r.sent_on END) AS first_on, MAX(CASE WHEN r.status = 'sent' THEN r.sent_on END) AS last_on, " +
    "COUNT(CASE WHEN r.status IN ('requested', 'docs', 'diligence', 'approved') THEN 1 END) AS open, " +
    "COUNT(CASE WHEN r.status = 'sent' AND (r.agreement = 0 OR r.ucc_filed = 0) THEN 1 END) AS missing_paperwork " +
    "FROM deals d LEFT JOIN capital_requests r ON r.deal_id = d.id GROUP BY d.id " +
    "HAVING fundings > 0 OR d.health IS NOT NULL ORDER BY last_on DESC, d.company",
  ).all<Record<string, unknown>>()).results;
  return rows.map((r) => ({
    deal_id: String(r.deal_id), company: String(r.company), stage: String(r.stage), sector: (r.sector as string) ?? null,
    health: (HEALTH as readonly string[]).includes(String(r.health)) ? (r.health as Health) : null, health_note: (r.health_note as string) ?? null,
    access: Object.fromEntries(ACCESS.map((k) => [k, (r[k] as string) ?? null])) as Record<AccessKey, string | null>,
    funded: Number(r.funded), fundings: Number(r.fundings), revolver: Number(r.revolver), one_time: Number(r.one_time),
    first_on: (r.first_on as string) ?? null, last_on: (r.last_on as string) ?? null, open: Number(r.open), missing_paperwork: Number(r.missing_paperwork),
  }));
}

/** One company's fundings, newest first, for the portfolio's detail. */
export const companyFundings = async (db: Db, dealId: string) =>
  (await db.prepare("SELECT * FROM capital_requests WHERE deal_id = ? AND status = 'sent' ORDER BY sent_on DESC, requested_at DESC LIMIT 500").bind(dealId).all<CapitalRequest>()).results;

export type HealthPatch = { company?: unknown; sector?: unknown; health?: unknown; health_note?: unknown } & Partial<Record<AccessKey, unknown>>;

/** Change a company's health, note, sector or access checklist. Every change is written to its history. */
export async function updateHealth(db: Db, dealId: string, patch: HealthPatch, who: string) {
  const before = await db.prepare("SELECT id, company, sector, health, health_note, access_shopify, access_qb, access_bank, access_accountant FROM deals WHERE id = ?").bind(dealId).first<Record<string, string | null>>();
  if (!before) throw new CapitalError(404, "That company isn't on the desk any more.");
  const next: Record<string, string | null> = {};
  const errors: Record<string, string> = {};
  if ("health" in patch) {
    const v = text(patch.health);
    if (v && !(HEALTH as readonly string[]).includes(v)) errors.health = "Pick one of the listed statuses.";
    else next.health = v || null;
  }
  if ("health_note" in patch) next.health_note = text(patch.health_note).slice(0, 500) || null;
  if ("company" in patch) { const v = text(patch.company).slice(0, 200); v ? (next.company = v) : (errors.company = "A company needs a name."); }
  if ("sector" in patch) next.sector = text(patch.sector).slice(0, 60) || null;
  for (const k of ACCESS) {
    if (!(k in patch)) continue;
    const v = text(patch[k]);
    if (v && !(ACCESS_VALUES as readonly string[]).includes(v)) errors[k] = "Use yes, no or not needed.";
    else next[k] = v || null;
  }
  if (Object.keys(errors).length) throw new CapitalError(400, "Check the highlighted fields.", errors);
  const changed = Object.keys(next).filter((k) => next[k] !== before[k]);
  if (!changed.length) return before;
  const said = (k: string, v: string | null) =>
    k === "health" ? `Health: ${v ? HEALTH_LABEL[v as Health] : "not set"}` :
    k === "health_note" ? `Health note: ${v || "cleared"}` :
    k === "sector" ? `Sector: ${v || "cleared"}` :
    k === "company" ? `Renamed from ${before.company} to ${v}` :
    `${ACCESS_LABEL[k as AccessKey]} access: ${v === "yes" ? "yes" : v === "no" ? "no" : v === "na" ? "not needed" : "not set"}`;
  await db.prepare(`UPDATE deals SET ${changed.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE id = ?`).bind(...changed.map((k) => next[k]), nowIso(), dealId).run();
  await log(db, dealId, who, changed.map((k) => said(k, next[k])).join(" · "));
  return { ...before, ...next };
}

/** The whole portfolio as a spreadsheet, one row per funding: the way out of the desk, any time. */
export async function portfolioCsv(db: Db): Promise<string> {
  const rows = (await db.prepare(
    "SELECT d.company, d.sector, d.health, d.health_note, r.title, r.kind, r.structure, r.sent_on, r.amount, r.amount_approved, r.amount_sent, r.agreement, r.ucc_filed, r.notes " +
    "FROM capital_requests r JOIN deals d ON d.id = r.deal_id WHERE r.status = 'sent' ORDER BY r.sent_on, d.company",
  ).all<Record<string, unknown>>()).results;
  const cell = (v: unknown) => { const t = v == null ? "" : String(v); return /[",\n]/.test(t) || /^[=+\-@]/.test(t) ? `"${(/^[=+\-@]/.test(t) ? "'" : "") + t.replace(/"/g, '""')}"` : t; };
  const head = ["Company", "Sector", "Health", "Health note", "Funding", "First round or draw", "Structure", "Date sent", "Asked", "Approved", "Sent", "Agreement", "UCC filing", "Notes"];
  const lines = rows.map((r) => [r.company, r.sector, r.health ? HEALTH_LABEL[r.health as Health] : "", r.health_note, r.title, r.kind === "application" ? "First round" : "Draw",
    r.structure === "revolver" ? "Revolver" : "One-time", r.sent_on, r.amount, r.amount_approved, r.amount_sent, r.agreement ? "Yes" : "No", r.ucc_filed ? "Yes" : "No", r.notes].map(cell).join(","));
  return [head.join(","), ...lines].join("\n") + "\n";
}

// ---- Sheet-style entry: record a funding in one go, add a company, remove a mistake ------------

export type NewFunding = {
  deal_id?: unknown; company?: unknown; title?: unknown; amount?: unknown; sent_on?: unknown;
  structure?: unknown; agreement?: unknown; ucc_filed?: unknown; notes?: unknown; sector?: unknown;
};

/** Find a funded company by its exact name (ignoring case), or add it as a live funding client. */
async function companyFor(db: Db, input: { deal_id?: unknown; company?: unknown; sector?: unknown }, who: string): Promise<{ id: string; company: string } | null> {
  if (text(input.deal_id)) return db.prepare("SELECT id, company FROM deals WHERE id = ?").bind(text(input.deal_id)).first<{ id: string; company: string }>();
  const name = text(input.company).slice(0, 200);
  if (!name) return null;
  const found = await db.prepare("SELECT id, company FROM deals WHERE lower(company) = lower(?) ORDER BY (kind = 'capital') DESC, created_at LIMIT 1").bind(name).first<{ id: string; company: string }>();
  if (found) return found;
  const at = nowIso(), id = crypto.randomUUID();
  await db.prepare("INSERT INTO deals (id, company, kind, stage, ball, source, sector, created_at, updated_at) VALUES (?, ?, 'capital', 'live', 'souq', 'manual', ?, ?, ?)")
    .bind(id, name, text(input.sector).slice(0, 60) || null, at, at).run();
  await log(db, id, who, "Added to the Capital portfolio");
  return { id, company: name };
}

/**
 * Record money that already went out, in one step, the way a row goes into the sheet: company, date,
 * amount, one-time or revolver, paperwork. It lands at Money sent. Approvers only, like marking sent.
 */
export async function recordFunding(db: Db, input: NewFunding, who: string, approvers: string[], today = nowIso().slice(0, 10)): Promise<CapitalRequest> {
  if (!canDecide(who, approvers)) throw new CapitalError(403, "Recording money sent is for the capital approvers.");
  const errors: Record<string, string> = {};
  const amount = dollars(input.amount);
  if (amount === undefined) errors.amount = "Use a number like 75000, 75k or 1.2m.";
  else if (amount == null || amount <= 0) errors.amount = "Enter the amount that went out.";
  const day = text(input.sent_on) || today;
  if (!isDay(day)) errors.sent_on = "Use a date like 2026-12-31.";
  else if (day > today) errors.sent_on = "That date hasn't happened yet.";
  if (!text(input.deal_id) && !text(input.company)) errors.company = "Which company got the money?";
  if (Object.keys(errors).length) throw new CapitalError(400, "Check the highlighted fields.", errors);
  const co = await companyFor(db, input, who);
  if (!co) throw new CapitalError(400, "Check the highlighted fields.", { company: "That company isn't on the desk any more." });

  const structure = input.structure === "revolver" ? "revolver" : "one_time";
  const earlier = (await db.prepare("SELECT COUNT(*) AS n FROM capital_requests WHERE deal_id = ? AND status = 'sent'").bind(co.id).first<{ n: number }>())?.n ?? 0;
  const flag = (v: unknown) => (v === true || v === 1 || v === "1" || v === "true" ? 1 : 0);
  const at = nowIso();
  const r: CapitalRequest = {
    id: crypto.randomUUID(), deal_id: co.id, kind: earlier ? "draw" : "application", purpose: "inventory",
    title: text(input.title).slice(0, 200) || (structure === "revolver" ? "Revolver draw" : co.company), amount: amount!, status: "sent",
    amount_approved: amount!, decided_at: at, decided_by: who, decline_reason: null, amount_sent: amount!, sent_on: day, sent_by: who,
    sheet_url: null, notes: text(input.notes).slice(0, 4000) || null, source: "desk", requested_at: `${day}T12:00:00.000Z`, created_by: who, updated_at: at,
    structure, agreement: flag(input.agreement), ucc_filed: flag(input.ucc_filed), import_key: null,
  };
  const cols = Object.keys(r);
  await db.prepare(`INSERT INTO capital_requests (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).bind(...Object.values(r)).run();
  await log(db, co.id, who, `Funding recorded: ${r.title}, ${usd(r.amount_sent)} sent on ${day}${structure === "revolver" ? " (revolver)" : ""}`);
  return r;
}

/** Put a company in the portfolio before (or without) a funding: say a sunsetting client with money due. */
export async function addCompany(db: Db, input: { company?: unknown; sector?: unknown; health?: unknown; health_note?: unknown }, who: string) {
  if (!text(input.company)) throw new CapitalError(400, "Check the highlighted fields.", { company: "A company needs a name." });
  const existing = await db.prepare("SELECT id FROM deals WHERE lower(company) = lower(?) LIMIT 1").bind(text(input.company)).first<{ id: string }>();
  const co = existing ? { id: existing.id } : await companyFor(db, input, who);
  await updateHealth(db, co!.id, { health: text(input.health) || "tbd", ...(input.sector != null ? { sector: input.sector } : {}), ...(input.health_note != null ? { health_note: input.health_note } : {}) }, who);
  return { deal_id: co!.id, existed: Boolean(existing) };
}

/**
 * Take a row out, like deleting it from the sheet: a request logged by mistake, or a duplicate funding.
 * What it was is written to the company's history first, so nothing disappears without a trace.
 * Money already sent, approved or declined is a decision, so only approvers can remove those.
 */
export async function deleteRequest(db: Db, id: string, who: string, approvers: string[]) {
  const r = await db.prepare("SELECT * FROM capital_requests WHERE id = ?").bind(id).first<CapitalRequest>();
  if (!r) throw new CapitalError(404, "That's already gone.");
  if (["sent", "approved", "declined"].includes(r.status) && !canDecide(who, approvers)) throw new CapitalError(403, "Removing a funding or a decision is for the capital approvers.");
  await log(db, r.deal_id, who, `Removed ${r.status === "sent" ? "funding" : "capital request"}: ${r.title}, ${usd(r.status === "sent" ? r.amount_sent : r.amount) || "no amount"}${r.sent_on ? ` sent ${r.sent_on}` : ""} (${CAPITAL_LABEL[r.status]})`);
  await db.prepare("DELETE FROM capital_requests WHERE id = ?").bind(id).run();
  return r;
}

/** Every company on the desk by name, for the company picker when recording a funding. */
export const companyNames = async (db: Db) =>
  (await db.prepare("SELECT id, company, kind, stage FROM deals WHERE stage NOT IN ('rejected') ORDER BY (kind = 'capital') DESC, company LIMIT 1000").all<{ id: string; company: string; kind: string; stage: string }>()).results;
