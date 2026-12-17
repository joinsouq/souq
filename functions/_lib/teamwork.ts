// Working on a deal together: comments (with @mentions, edits and pins) and to-dos.
//
// Comments are the deal's notes. Anyone on the desk can write one and pin one; only the person who wrote a
// comment can change or delete it, and a deletion leaves a line in the history saying it happened.
// An @mention ("@Ahmad") is matched to the team by first name or email, and the people mentioned see it on
// their Today view.
//
// To-dos sit in the follow-ups table next to the ones Claude pulls from calls. A to-do added by hand has who
// it's for and when it's due; anyone can tick one off, and the person who added it can delete it.
//
// Imports nothing at runtime, so the tests can use it.

import type { Db, DealEvent } from "./deals.js";

export class TeamworkError extends Error {
  status: number; fields?: Record<string, string>;
  constructor(status: number, message: string, fields?: Record<string, string>) { super(message); this.status = status; this.fields = fields; }
}

const nowIso = () => new Date().toISOString();
const text = (v: unknown) => (v == null ? "" : String(v).trim());
const first = (email: string) => email.split("@")[0].split(/[._+-]/)[0].toLowerCase();
const isDay = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));

/** The teammates a comment @mentions, by first name ("@ahmad") or full email. Unknown names are ignored. */
export function mentionsIn(body: string, team: string[]): string[] {
  const found = new Set<string>();
  for (const m of body.matchAll(/(^|[^\w@.])@([\w.+-]+(?:@[\w-]+(?:\.[\w-]+)+)?)/g)) {
    const w = m[2].toLowerCase().replace(/[.,!?;:]+$/, "");
    const hit = team.find((e) => e.toLowerCase() === w || first(e) === w);
    if (hit) found.add(hit.toLowerCase());
  }
  return [...found];
}

const touch = (db: Db, dealId: string, at: string) => db.prepare("UPDATE deals SET updated_at = ? WHERE id = ?").bind(at, dealId);
const history = async (db: Db, dealId: string) =>
  (await db.prepare("SELECT * FROM deal_events WHERE deal_id = ? ORDER BY at DESC, id DESC").bind(dealId).all<DealEvent>()).results;

function cleanBody(v: unknown) {
  const body = text(v);
  if (!body) throw new TeamworkError(400, "Write the comment first.");
  if (body.length > 4000) throw new TeamworkError(400, "Keep comments under 4,000 characters.");
  return body;
}

export async function addComment(db: Db, dealId: string, v: unknown, who: string, team: string[]) {
  const body = cleanBody(v);
  if (!(await db.prepare("SELECT 1 AS ok FROM deals WHERE id = ?").bind(dealId).first())) throw new TeamworkError(404, "That deal doesn't exist any more.");
  const at = nowIso();
  const mentions = mentionsIn(body, team).filter((e) => e !== who.toLowerCase());
  await db.batch([
    db.prepare("INSERT INTO deal_events (deal_id, at, who, kind, text, mentions) VALUES (?, ?, ?, 'note', ?, ?)").bind(dealId, at, who, body, mentions.join(",") || null),
    touch(db, dealId, at),
  ]);
  return history(db, dealId);
}

async function ownComment(db: Db, dealId: string, id: number, who: string, act: string) {
  const ev = await db.prepare("SELECT * FROM deal_events WHERE id = ? AND deal_id = ? AND kind = 'note'").bind(id, dealId).first<DealEvent>();
  if (!ev) throw new TeamworkError(404, "That comment isn't there any more.");
  if (act !== "pin" && ev.who.toLowerCase() !== who.toLowerCase()) throw new TeamworkError(403, `Only ${ev.who.includes("@") ? ev.who.split("@")[0] : ev.who} can ${act} this comment.`);
  return ev;
}

export async function editComment(db: Db, dealId: string, id: number, v: unknown, who: string, team: string[]) {
  const ev = await ownComment(db, dealId, id, who, "change");
  const body = cleanBody(v);
  if (body === ev.text) return history(db, dealId);
  const mentions = mentionsIn(body, team).filter((e) => e !== who.toLowerCase());
  await db.prepare("UPDATE deal_events SET text = ?, edited_at = ?, mentions = ? WHERE id = ?").bind(body, nowIso(), mentions.join(",") || null, id).run();
  return history(db, dealId);
}

export async function deleteComment(db: Db, dealId: string, id: number, who: string) {
  await ownComment(db, dealId, id, who, "delete");
  const at = nowIso();
  await db.batch([
    db.prepare("DELETE FROM deal_events WHERE id = ?").bind(id),
    db.prepare("INSERT INTO deal_events (deal_id, at, who, kind, text) VALUES (?, ?, ?, 'change', 'Deleted a comment')").bind(dealId, at, who),
  ]);
  return history(db, dealId);
}

export async function pinComment(db: Db, dealId: string, id: number, pinned: boolean, who: string) {
  await ownComment(db, dealId, id, who, "pin");
  await db.prepare("UPDATE deal_events SET pinned = ? WHERE id = ?").bind(pinned ? 1 : 0, id).run();
  return history(db, dealId);
}

/** Comments that mention this person in the last few weeks, newest first, for their Today view. */
export async function mentionsFor(db: Db, me: string, days = 14) {
  const since = new Date(Date.now() - days * 86400000).toISOString();
  return (await db.prepare(
    "SELECT e.id, e.deal_id, d.company, e.at, e.who, e.text FROM deal_events e JOIN deals d ON d.id = e.deal_id " +
    "WHERE e.kind = 'note' AND e.mentions IS NOT NULL AND (',' || e.mentions || ',') LIKE ? AND e.at >= ? ORDER BY e.at DESC LIMIT 30",
  ).bind(`%,${me.toLowerCase()},%`, since).all<{ id: number; deal_id: string; company: string; at: string; who: string; text: string }>()).results;
}

// ---- To-dos ------------------------------------------------------------------------------------

export type Todo = {
  id: number; deal_id: string; source: string; text: string; owner: string | null; due: string | null; side: string;
  created_at: string; done_at: string | null; done_by: string | null; title: string | null; held_at: string | null;
};

function cleanTodo(input: { text?: unknown; owner?: unknown; due?: unknown }, team: string[], partial: boolean) {
  const out: Partial<Pick<Todo, "text" | "owner" | "due">> = {};
  const errors: Record<string, string> = {};
  if (!partial || "text" in input) {
    const t = text(input.text);
    if (!t) errors.text = "Say what needs doing.";
    else if (t.length > 500) errors.text = "Keep it under 500 characters.";
    else out.text = t;
  }
  if ("owner" in input) {
    const o = text(input.owner).toLowerCase();
    if (o && !team.includes(o)) errors.owner = "Pick someone on the desk.";
    else out.owner = o || null;
  }
  if ("due" in input) {
    const d = text(input.due);
    if (d && !isDay(d)) errors.due = "Use a date like 2026-12-31.";
    else out.due = d || null;
  }
  if (Object.keys(errors).length) throw new TeamworkError(400, "Check the highlighted fields.", errors);
  return out;
}

export const dealTodos = async (db: Db, dealId: string) =>
  (await db.prepare("SELECT * FROM followups WHERE deal_id = ? ORDER BY done_at IS NOT NULL, (due IS NULL), due, held_at DESC, id LIMIT 100").bind(dealId).all<Todo>()).results;

export async function addTodo(db: Db, dealId: string, input: { text?: unknown; owner?: unknown; due?: unknown }, who: string, team: string[]) {
  const t = cleanTodo(input, team, false);
  if (!(await db.prepare("SELECT 1 AS ok FROM deals WHERE id = ?").bind(dealId).first())) throw new TeamworkError(404, "That deal doesn't exist any more.");
  const at = nowIso();
  await db.batch([
    db.prepare("INSERT INTO followups (deal_id, source, source_id, title, held_at, owner, text, side, created_at, due) VALUES (?, 'manual', ?, NULL, NULL, ?, ?, 'us', ?, ?)")
      .bind(dealId, who, t.owner ?? null, t.text, at, t.due ?? null),
    touch(db, dealId, at),
  ]);
  return dealTodos(db, dealId);
}

/** Change a to-do's words, who it's for, its due date, or tick it off. Anyone on the desk can. */
export async function updateTodo(db: Db, id: number, input: { text?: unknown; owner?: unknown; due?: unknown; done?: unknown }, who: string, team: string[]) {
  const row = await db.prepare("SELECT * FROM followups WHERE id = ?").bind(id).first<Todo>();
  if (!row) throw new TeamworkError(404, "That to-do isn't there any more.");
  const t = cleanTodo(input, team, true);
  const sets: string[] = [], vals: unknown[] = [];
  for (const [k, v] of Object.entries(t)) { sets.push(`${k} = ?`); vals.push(v); }
  if ("done" in input) { sets.push("done_at = ?", "done_by = ?"); vals.push(input.done ? nowIso() : null, input.done ? who : null); }
  if (sets.length) await db.prepare(`UPDATE followups SET ${sets.join(", ")} WHERE id = ?`).bind(...vals, id).run();
  // Ticking one off is on the deal's history, so the team can see what got done and by whom.
  if (input.done && !row.done_at) {
    await db.prepare("INSERT INTO deal_events (deal_id, at, who, kind, text) VALUES (?, ?, ?, 'change', ?)").bind(row.deal_id, nowIso(), who, `Done: ${(t.text ?? row.text).slice(0, 480)}`).run();
  }
  return dealTodos(db, row.deal_id);
}

/** Only to-dos added by hand can be deleted (ones from calls come back when the call is read again), and only by whoever added them. */
export async function deleteTodo(db: Db, id: number, who: string) {
  const row = await db.prepare("SELECT * FROM followups WHERE id = ?").bind(id).first<Todo & { source_id: string | null }>();
  if (!row) throw new TeamworkError(404, "That to-do isn't there any more.");
  if (row.source !== "manual") throw new TeamworkError(400, "This came from a call. Tick it off instead.");
  if ((row.source_id || "").toLowerCase() !== who.toLowerCase()) throw new TeamworkError(403, "Only the person who added this to-do can delete it. Tick it off instead.");
  await db.prepare("DELETE FROM followups WHERE id = ?").bind(id).run();
  return dealTodos(db, row.deal_id);
}

/** Open to-dos for one person across every deal, overdue and soonest first. */
export const todosFor = async (db: Db, me: string) =>
  (await db.prepare(
    "SELECT f.*, d.company FROM followups f JOIN deals d ON d.id = f.deal_id WHERE f.done_at IS NULL AND lower(f.owner) = ? AND f.source = 'manual' " +
    "ORDER BY (f.due IS NULL), f.due, f.created_at LIMIT 100",
  ).bind(me.toLowerCase()).all<Todo & { company: string }>()).results;

/** For the Board: comments and open to-dos on each deal, and the soonest due to-do. */
export async function activityCounts(db: Db) {
  const rows = (await db.prepare(
    "SELECT d.id, (SELECT COUNT(*) FROM deal_events e WHERE e.deal_id = d.id AND e.kind = 'note') AS comments, " +
    "(SELECT COUNT(*) FROM followups f WHERE f.deal_id = d.id AND f.done_at IS NULL) AS todos, " +
    "(SELECT MIN(f.due) FROM followups f WHERE f.deal_id = d.id AND f.done_at IS NULL AND f.due IS NOT NULL) AS todo_due FROM deals d",
  ).all<{ id: string; comments: number; todos: number; todo_due: string | null }>()).results;
  return Object.fromEntries(rows.map((r) => [r.id, { comments: Number(r.comments), todos: Number(r.todos), todo_due: r.todo_due }]));
}
