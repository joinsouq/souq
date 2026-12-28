// joinsouq.com/admin: the Deal Desk. Team only (Sign in with Google).
// Every deal, where it stands, whose move it is, and what's due.
// The data comes from /api/admin (functions/api/admin).
//
// How it's meant to be used: the list answers "what needs me today"; one
// click flips whose move it is; opening a deal shows everything about it and
// saves as you go (no Save button).

import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import SouqLogo from "@/components/SouqLogo";
import "@/styles/admin.css";
import { capitalDrop } from "@/lib/capitalDrop";

// ---- Shapes (mirrors functions/_lib/deals.ts) --------------------------------

// In the order of the Asana Customer Pipeline columns, with the same names.
const STAGES = ["new", "intro", "documents", "underwriting", "proposal", "closing", "live", "passed", "rejected"] as const;
type Stage = (typeof STAGES)[number];
const STAGE_LABEL: Record<Stage, string> = {
  new: "New", intro: "Intro call", documents: "Documents requested", underwriting: "Diligence", proposal: "Proposal",
  closing: "Signing", live: "Live", passed: "Parked", rejected: "Rejected",
};
/** Parked (not now) and Rejected: deals we're no longer working. */
const isClosedStage = (s: Stage) => s === "passed" || s === "rejected";
const KIND_LABEL = { capital: "Capital", accelerator: "Accelerator", "3pl": "3PL", services: "Services", other: "Other" } as const;
type Kind = keyof typeof KIND_LABEL;

type Deal = {
  id: string; company: string; legal_name: string | null; contact_name: string | null; contact_email: string | null;
  kind: Kind; ask: string | null; amount: number | null; stage: Stage; ball: "souq" | "them"; owner: string | null; due: string | null;
  next_step: string | null; summary: string | null; source: string; asana_gid: string | null; asana_url: string | null;
  drive_url: string | null; created_at: string; updated_at: string;
  /** From the deals list: comments, open to-dos, and the soonest due to-do. */
  comments?: number; todos?: number; todo_due?: string | null;
  /** The founder's private upload page, and when the desk emailed it to them. */
  upload_link?: string | null; docs_sent_at?: string | null;
};
type DealEvent = { id: number; at: string; who: string; kind: "note" | "change" | "created"; text: string; edited_at?: string | null; pinned?: number; mentions?: string | null };
type MailStatus = { ready: boolean; connected: boolean; reconnect?: boolean; synced_at?: string | null; inbox: number; team: { email: string; connected: boolean }[] };
type Me = { email: string; team: string[]; mail?: MailStatus; calls?: boolean };
/** Something someone said they'd do on a call, kept on the deal until it's ticked off. */
type Followup = {
  id: number; deal_id: string; source: "call" | "pasted" | "manual"; source_id?: string | null; title: string | null; held_at: string | null; text: string; side: "us" | "them";
  done_at: string | null; done_by: string | null; owner?: string | null; due?: string | null; created_at?: string;
};
const DOCS_SAID: Record<string, string> = {
  emailed: " Their upload link was emailed to them.",
  sent: "",
  "no-link": " No upload link on this deal, so nothing was emailed: send the request by hand.",
  "no-email": " No contact email on this deal, so the upload link wasn't emailed: add one, or send it by hand.",
  failed: " The upload link email didn't go out. Send it by hand.",
  asana: "",
};
type Setup = { status: "ready" | "closed" | "one-doc" | "outside" | "no-asana" | "failed"; made: string[] };
/** Why a deal has no upload page after trying to set one up. */
const SETUP_SAID: Record<Setup["status"], string> = {
  ready: "",
  closed: "This deal is closed. Reopen it first.",
  "one-doc": "This deal links to one document, not a folder. Under Details, link their Drive folder or clear the link, then try again.",
  outside: "Their linked folder isn't in the Souq Clients drive, so uploads can't go there. Move it there, or clear the link under Details to get a new one.",
  "no-asana": "The Drive folder is there, but Asana isn't connected on this site and the upload page needs its card.",
  failed: "Drive or Asana didn't answer. Try again: it carries on from where it stopped.",
};
/** The kinds of deal that get an upload page. */
const UPLOAD_KINDS: Kind[] = ["capital", "accelerator", "3pl"];
/** Moving this deal to Documents requested will email the founder. */
const asksForDocs = (d: Deal) => !d.docs_sent_at && Boolean(d.asana_gid || (UPLOAD_KINDS.includes(d.kind) && d.contact_email));
const NO_MAIL: MailStatus = { ready: false, connected: false, inbox: 0, team: [] };
type Patch = Partial<Record<keyof Deal, string | number | null>>;
type FieldErrors = Record<string, string>;

// ---- Small helpers -------------------------------------------------------------

class ApiError extends Error {
  status: number;
  data: Record<string, any>;
  constructor(status: number, data: Record<string, any>) {
    super(data.error || "Something went wrong. Try again.");
    this.status = status;
    this.data = data;
  }
}

async function api<T = any>(path: string, method = "GET", body?: unknown): Promise<T> {
  let r: Response;
  try {
    r = await fetch(`/api/admin/${path}`, {
      method,
      credentials: "same-origin",
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, { error: "Can't reach the Deal Desk. Check your connection." });
  }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new ApiError(r.status, data);
  return data as T;
}

const firstName = (email: string | null) => {
  if (!email) return "Unassigned";
  const n = email.split("@")[0].split(/[._-]/)[0];
  return n.charAt(0).toUpperCase() + n.slice(1);
};
const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const today = () => ymd(new Date());
const inDays = (n: number) => { const d = new Date(); d.setDate(d.getDate() + n); return ymd(d); };
const shortDate = (s: string) => new Date(`${s}T12:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric" });
const when = (iso: string) => new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const daysSince = (iso: string) => Math.floor((Date.now() - new Date(iso).getTime()) / 86_400_000);
const isOpen = (d: Deal) => !isClosedStage(d.stage) && d.stage !== "live";
const isOverdue = (d: Deal) => Boolean(d.due) && isOpen(d) && d.due! < today();
/** Open deals nobody has touched in a week. */
const isQuiet = (d: Deal) => isOpen(d) && daysSince(d.updated_at) >= 7;

/** 75000 -> "$75K", 1200000 -> "$1.2M" */
const money = (n: number | null | undefined) => {
  if (n == null) return "";
  if (n >= 1e6) return `$${(n / 1e6).toFixed(n % 1e6 === 0 ? 0 : 1)}M`;
  if (n >= 1e3) return `$${(n / 1e3).toFixed(n % 1e3 === 0 || n >= 1e5 ? 0 : 1)}K`;
  return `$${n}`;
};
const total = (ds: Deal[]) => ds.reduce((s, d) => s + (d.amount || 0), 0);
const OPEN_STAGES = STAGES.slice(0, 6);
/** 3 -> "3 days", 16 -> "2 weeks", 75 -> "2 months" */
const span = (days: number) => {
  const say = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`;
  return days < 14 ? say(days, "day") : days < 60 ? say(Math.round(days / 7), "week") : say(Math.round(days / 30), "month");
};
const dayDiff = (s: string) => Math.round((new Date(`${s}T12:00:00`).getTime() - new Date(`${today()}T12:00:00`).getTime()) / 86_400_000);
/** A deadline in plain words: "Overdue by 5 weeks", "Due tomorrow", "Due Friday", "Due Jan 4". */
const dueWords = (d: Deal) => {
  if (!d.due) return "";
  const n = dayDiff(d.due);
  if (d.stage === "passed") return n <= 0 ? "Time to revisit" : `Revisit ${shortDate(d.due)}`;
  if (n < 0) return `Overdue by ${span(-n)}`;
  if (n === 0) return "Due today";
  if (n === 1) return "Due tomorrow";
  if (n <= 6) return `Due ${new Date(`${d.due}T12:00:00`).toLocaleDateString("en-US", { weekday: "long" })}`;
  return `Due ${shortDate(d.due)}`;
};
const typing = (t: EventTarget | null) => t instanceof HTMLElement && (["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName) || t.isContentEditable);

async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  }
}

// ---- Page ----------------------------------------------------------------------

type Gate =
  | { state: "loading" }
  | { state: "setup"; missing: string[] }
  | { state: "signedOut"; clientId: string }
  | { state: "error"; message: string }
  | { state: "ready"; me: Me };

export default function Admin() {
  const [gate, setGate] = useState<Gate>({ state: "loading" });
  const [theme, toggleTheme] = useTheme();

  const check = useCallback(async () => {
    try {
      setGate({ state: "ready", me: await api<Me>("me") });
    } catch (e) {
      const err = e as ApiError;
      if (err.status === 401) setGate({ state: "signedOut", clientId: err.data.clientId });
      else if (err.status === 503) setGate({ state: "setup", missing: err.data.missing || [] });
      else setGate({ state: "error", message: err.message });
    }
  }, []);
  const signedIn = useCallback((me: Me) => setGate({ state: "ready", me }), []);

  useEffect(() => {
    document.title = "Deal Desk · Souq";
    const meta = document.createElement("meta");
    meta.name = "robots";
    meta.content = "noindex, nofollow";
    document.head.appendChild(meta);
    check();
    return () => { meta.remove(); document.title = "Souq"; };
  }, [check]);

  if (gate.state === "ready") return <Desk me={gate.me} onSignedOut={check} theme={theme} onTheme={toggleTheme} />;
  return (
    <div className="dd dd-gate" data-theme={theme}>
      <div className="dd-gate-card">
        <SouqLogo variant={theme === "dark" ? "white" : "black"} className="dd-logo" />
        <h1>Deal Desk</h1>
        {gate.state === "loading" && <p className="dd-muted">Loading…</p>}
        {gate.state === "signedOut" && <SignIn clientId={gate.clientId} onDone={signedIn} />}
        {gate.state === "error" && (<><p className="dd-alert">{gate.message}</p><button className="dd-btn" onClick={check}>Try again</button></>)}
        {gate.state === "setup" && (
          <>
            <p className="dd-muted">Almost there. The site is still missing:</p>
            <ul className="dd-missing">{gate.missing.map((m) => <li key={m}>{m}</li>)}</ul>
            <p className="dd-muted">The steps are in DEPLOY.md under "Deal Desk".</p>
          </>
        )}
      </div>
    </div>
  );
}

// ---- Sign in with Google ---------------------------------------------------------

declare global {
  interface Window { google?: { accounts: { id: { initialize(o: Record<string, unknown>): void; renderButton(el: HTMLElement, o: Record<string, unknown>): void } } } }
}

function SignIn({ clientId, onDone }: { clientId: string; onDone: (me: Me) => void }) {
  const holder = useRef<HTMLDivElement>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const start = () => {
      if (cancelled || !window.google || !holder.current) return;
      window.google.accounts.id.initialize({
        client_id: clientId,
        callback: async (res: { credential?: string }) => {
          setBusy(true);
          setError("");
          try {
            onDone(await api<Me>("session", "POST", { credential: res.credential }));
          } catch (e) {
            setError((e as Error).message);
            setBusy(false);
          }
        },
      });
      window.google.accounts.id.renderButton(holder.current, { theme: document.querySelector(".dd")?.getAttribute("data-theme") === "light" ? "outline" : "filled_black", size: "large", shape: "pill", text: "signin_with", width: 260 });
    };
    if (window.google) start();
    else {
      const s = document.createElement("script");
      s.src = "https://accounts.google.com/gsi/client";
      s.async = true;
      s.onload = start;
      s.onerror = () => setError("Couldn't load Google sign-in. Check your connection or ad blocker.");
      document.head.appendChild(s);
    }
    return () => { cancelled = true; };
  }, [clientId, onDone]);

  return (
    <>
      <p className="dd-muted">Sign in with your Souq email.</p>
      <div ref={holder} className="dd-google" aria-busy={busy} />
      {busy && <p className="dd-muted">Signing you in…</p>}
      {error && <p className="dd-alert" role="alert">{error}</p>}
    </>
  );
}

// ---- The desk --------------------------------------------------------------------

type Filter = "open" | "needs" | "waiting" | "all" | Stage;
type Sort = "due" | "recent" | "amount" | "name";
const SORTS: Record<Sort, string> = { due: "Deadline first", recent: "Recently updated", amount: "Largest first", name: "Company A to Z" };

function sortDeals(ds: Deal[], sort: Sort) {
  const byRecent = (a: Deal, b: Deal) => b.updated_at.localeCompare(a.updated_at);
  return [...ds].sort(
    sort === "recent" ? byRecent
    : sort === "amount" ? (a, b) => (b.amount || 0) - (a.amount || 0) || byRecent(a, b)
    : sort === "name" ? (a, b) => a.company.localeCompare(b.company)
    // Deadline first: overdue at the top, then by date, then the ones with no date.
    : (a, b) => (a.due && b.due ? a.due.localeCompare(b.due) : a.due ? -1 : b.due ? 1 : byRecent(a, b)),
  );
}

/** Plain-text rundown for the weekly deal review: paste into Slack, an email or a doc. */
function agendaText(deals: Deal[]) {
  const open = deals.filter(isOpen);
  const line = (d: Deal) =>
    [`- ${d.company}`, [money(d.amount), d.ask].filter(Boolean).join(" "), STAGE_LABEL[d.stage], d.due && dueWords(d), firstName(d.owner)].filter(Boolean).join(" · ") +
    (d.next_step ? `\n  Next: ${d.next_step}` : "");
  const block = (title: string, ds: Deal[]) => (ds.length ? `\n${title} (${ds.length})\n${sortDeals(ds, "due").map(line).join("\n")}\n` : "");
  const overdue = open.filter(isOverdue);
  const rest = open.filter((d) => !isOverdue(d));
  const revisit = deals.filter((d) => d.stage === "passed" && d.due && d.due <= inDays(14));
  return (
    `Souq deal review · ${new Date().toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" })}\n` +
    `${open.length} open${total(open) ? ` · ${money(total(open))}` : ""}\n` +
    block("OVERDUE", overdue) +
    block("NEEDS OUR REPLY", rest.filter((d) => d.ball === "souq")) +
    block("WAITING ON THEM", rest.filter((d) => d.ball === "them")) +
    block("TIME TO REVISIT", revisit)
  ).trim();
}

function downloadCsv(deals: Deal[]) {
  const cols: (keyof Deal)[] = ["company", "legal_name", "kind", "ask", "amount", "stage", "ball", "owner", "due", "next_step", "contact_name", "contact_email", "source", "created_at", "updated_at"];
  const cell = (v: unknown) => {
    let s = v == null ? "" : String(v);
    if (/^[=+\-@]/.test(s)) s = `'${s}`; // keep spreadsheets from reading a value as a formula
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const csv = [cols.join(","), ...deals.map((d) => cols.map((c) => cell(d[c])).join(","))].join("\n");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
  a.download = `souq-deals-${today()}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ---- Light and dark ---------------------------------------------------------------

type Theme = "light" | "dark";
function useTheme(): [Theme, () => void] {
  const [theme, setTheme] = useState<Theme>(() => {
    try {
      const saved = localStorage.getItem("souq-desk-theme");
      if (saved === "light" || saved === "dark") return saved;
    } catch { /* private mode */ }
    return window.matchMedia?.("(prefers-color-scheme: light)").matches ? "light" : "dark";
  });
  const toggle = useCallback(() => {
    setTheme((t) => {
      const next = t === "dark" ? "light" : "dark";
      try { localStorage.setItem("souq-desk-theme", next); } catch { /* private mode */ }
      return next;
    });
  }, []);
  return [theme, toggle];
}

// ---- Small display pieces -----------------------------------------------------------

const AVATAR_HUES = [18, 205, 150, 280, 55, 330];
function Avatar({ email }: { email: string | null }) {
  if (!email) return <span className="dd-av dd-av-none" title="No owner yet" aria-label="No owner yet">?</span>;
  const hue = AVATAR_HUES[[...email].reduce((s, c) => s + c.charCodeAt(0), 0) % AVATAR_HUES.length];
  return <span className="dd-av" style={{ ["--av" as string]: String(hue) }} title={firstName(email)} aria-label={`Owner: ${firstName(email)}`}>{firstName(email).slice(0, 2)}</span>;
}

/** How far along a deal is, as a row of dots with the stage's name. */
function Progress({ stage }: { stage: Stage }) {
  if (isClosedStage(stage) || stage === "live") return <em className={`dd-tag dd-s-${stage}`}>{STAGE_LABEL[stage]}</em>;
  const at = OPEN_STAGES.indexOf(stage);
  return (
    <span className="dd-progress" title={`Step ${at + 1} of ${OPEN_STAGES.length}: ${STAGE_LABEL[stage]}`}>
      <span className="dd-dots" aria-hidden="true">{OPEN_STAGES.map((s, i) => <i key={s} className={i <= at ? "on" : undefined} />)}</span>
      {STAGE_LABEL[stage]}
    </span>
  );
}

type CardKind = "reply" | "chase" | "quiet" | "revisit";

function DealCard({ deal: d, kind, onOpen, onFlip, onDraft }: { deal: Deal; kind: CardKind; onOpen: () => void; onFlip: () => void; onDraft: () => void }) {
  const stop = (fn: () => void) => (e: { stopPropagation(): void }) => { e.stopPropagation(); fn(); };
  const fresh = daysSince(d.created_at) <= 3;
  const quiet = daysSince(d.updated_at);
  return (
    <article className="dd-card" onClick={onOpen}>
      <header>
        <h3><button type="button" className="dd-open" onClick={stop(onOpen)}>{d.company}</button>{fresh && <em className="dd-new">New</em>}</h3>
        <Avatar email={d.owner} />
      </header>
      <p className="dd-card-ask">{[money(d.amount), d.ask].filter(Boolean).join(" ") || <span className="dd-muted">No amount or ask yet</span>}</p>
      <p className="dd-card-meta">
        <Progress stage={d.stage} />
        {d.due && <span className={isOverdue(d) ? "dd-late" : undefined}>{dueWords(d)}</span>}
        {kind !== "revisit" && quiet >= 7 && <span className="dd-muted">Quiet for {span(quiet)}</span>}
      </p>
      <p className="dd-card-next">{d.next_step ? <><span className="dd-muted">Next:</span> {d.next_step}</> : <span className="dd-muted">No next step yet</span>}</p>
      <footer>
        {kind === "reply" && <button type="button" className="dd-btn dd-btn-primary" onClick={stop(onFlip)}>Mark as replied</button>}
        {(kind === "chase" || kind === "quiet") && <button type="button" className="dd-btn dd-btn-primary" onClick={stop(onDraft)}>Draft a nudge</button>}
        {kind === "reply" && <button type="button" className="dd-btn" onClick={stop(onDraft)}>Draft a reply</button>}
        {(kind === "chase" || kind === "quiet") && <button type="button" className="dd-btn" onClick={stop(onFlip)}>They replied</button>}
        {kind === "revisit" && <button type="button" className="dd-btn dd-btn-primary" onClick={stop(onOpen)}>Take another look</button>}
      </footer>
    </article>
  );
}

/** The home view: what needs doing today, in plain words, most urgent first. */
// ---- The brief: what Claude found in the emails ---------------------------------------

type BriefItem = {
  kind: "owe" | "replied" | "new" | "about" | "chase"; text: string; detail: string | null;
  deal_id: string | null; company: string; thread_id: string; mailbox: string; at: string | null; mine: boolean; followup_id?: number;
};
const BRIEF_TAG: Record<BriefItem["kind"], string> = { owe: "You owe", replied: "They replied", new: "New company", about: "Not linked yet", chase: "Chase" };

function Brief({ stamp, onOpen, onDraft, onInbox, onFail }: {
  /** Changes whenever email is checked or a deal changes, so the list is fetched again. */
  stamp: string; onOpen: (id: string) => void; onDraft: (id: string) => void; onInbox: () => void; onFail: (e: unknown) => void;
}) {
  const [items, setItems] = useState<BriefItem[] | null>(null);
  useEffect(() => {
    let live = true;
    api<{ items: BriefItem[] }>("brief").then((r) => { if (live) setItems(r.items); }).catch(() => { if (live) setItems([]); });
    return () => { live = false; };
  }, [stamp]);
  if (!items || items.length === 0) return null;

  async function done(it: BriefItem) {
    setItems((all) => (all || []).filter((x) => x !== it));
    try {
      if (it.followup_id) await api(`followups/${it.followup_id}/done`, "POST", {});
      else await api(`threads/${it.thread_id}/done`, "POST", { mailbox: it.mailbox });
    } catch (e) { onFail(e); }
  }
  return (
    <section className="dd-brief" aria-label="From your emails and calls">
      <h2>From your emails and calls <span className="dd-group-n">{items.length}</span></h2>
      <p className="dd-muted dd-small">What Claude found reading the last two weeks of deal email and call notes.</p>
      <ul>
        {items.map((it) => (
          <li key={`${it.kind}:${it.mailbox}:${it.thread_id}`} className={`dd-brief-item dd-brief-${it.kind}`}>
            <span className="dd-brief-tag">{it.followup_id ? (it.kind === "owe" ? "From a call" : "Chase") : it.kind === "owe" && !it.mine ? "Owed" : BRIEF_TAG[it.kind]}</span>
            <div className="dd-brief-body">
              <p>{it.text}</p>
              {it.detail && <p className="dd-muted dd-small">{it.detail}</p>}
            </div>
            <div className="dd-brief-actions">
              {it.deal_id && it.kind !== "about" && <button type="button" className="dd-btn dd-btn-primary" onClick={() => onDraft(it.deal_id!)}>{it.kind === "chase" ? "Draft a nudge" : "Draft the reply"}</button>}
              {it.deal_id && it.kind !== "about" && <button type="button" className="dd-btn" onClick={() => onOpen(it.deal_id!)}>Open deal</button>}
              {(it.kind === "new" || it.kind === "about") && <button type="button" className="dd-btn dd-btn-primary" onClick={onInbox}>{it.kind === "new" ? "Add it from Inbox" : "Link it from Inbox"}</button>}
              {(it.kind === "owe" || it.kind === "chase") && <button type="button" className="dd-link" onClick={() => done(it)}>Already done</button>}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Today({ deals, me, mine, onOpen, onFlip, onDraft, onAdd, onSee, brief }: {
  deals: Deal[]; me: Me; mine: boolean; onOpen: (id: string) => void; onFlip: (d: Deal) => void; onDraft: (id: string) => void;
  onAdd: () => void; onSee: (f: Filter) => void; brief?: ReactNode;
}) {
  const open = deals.filter(isOpen);
  const longestWaiting = (a: Deal, b: Deal) => a.updated_at.localeCompare(b.updated_at);
  const byDue = (a: Deal, b: Deal) => (a.due && b.due ? a.due.localeCompare(b.due) : a.due ? -1 : b.due ? 1 : longestWaiting(a, b));

  const reply = open.filter((d) => d.ball === "souq").sort(byDue);
  const theirs = open.filter((d) => d.ball === "them");
  const chase = theirs.filter((d) => d.due && d.due <= inDays(7)).sort(byDue);
  const quiet = theirs.filter((d) => !chase.includes(d) && daysSince(d.updated_at) >= 7).sort(longestWaiting);
  const onTrack = theirs.filter((d) => !chase.includes(d) && !quiet.includes(d)).sort(byDue);
  const revisit = deals.filter((d) => d.stage === "passed" && d.due && d.due <= inDays(14)).sort(byDue);
  const overdue = open.filter(isOverdue).length;

  const hour = new Date().getHours();
  const hello = hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
  const whose = mine ? "your" : "our";
  const section = (title: string, hint: string, kind: CardKind, list: Deal[]) =>
    list.length > 0 && (
      <section className="dd-group" key={kind}>
        <h2>{title} <span className="dd-group-n">{list.length}</span></h2>
        <p className="dd-muted">{hint}</p>
        <div className="dd-cards">
          {list.map((d) => <DealCard key={d.id} deal={d} kind={kind} onOpen={() => onOpen(d.id)} onFlip={() => onFlip(d)} onDraft={() => onDraft(d.id)} />)}
        </div>
      </section>
    );
  const nothingToDo = !reply.length && !chase.length && !quiet.length && !revisit.length;

  return (
    <>
      <section className="dd-hero">
        <div>
          <h1>{hello}, {firstName(me.email)}.</h1>
          <p className="dd-muted">
            {open.length === 0
              ? "No open deals right now."
              : nothingToDo
                ? `All caught up. ${open.length} open ${open.length === 1 ? "deal is" : "deals are"} moving and nothing needs you today.`
                : [
                    reply.length && `${reply.length} ${reply.length === 1 ? "deal needs" : "deals need"} ${whose} reply`,
                    overdue && `${overdue} ${overdue === 1 ? "is" : "are"} overdue`,
                    quiet.length && `${quiet.length} ${quiet.length === 1 ? "has" : "have"} gone quiet`,
                  ].filter(Boolean).join(", ") + "."}
          </p>
        </div>
        <div className="dd-stats">
          <button type="button" onClick={() => onSee("open")}><strong>{open.length}</strong><span>Open{total(open) > 0 && <> · {money(total(open))}</>}</span></button>
          <button type="button" onClick={() => onSee("needs")}><strong>{reply.length}</strong><span>Need {whose} reply</span></button>
          <button type="button" onClick={() => onSee("waiting")}><strong>{theirs.length}</strong><span>Waiting on them</span></button>
          <button type="button" className={overdue ? "dd-stat-late" : undefined} onClick={() => onSee("open")}><strong>{overdue}</strong><span>Overdue</span></button>
        </div>
      </section>

      {brief}

      {deals.length === 0 && (
        <div className="dd-empty">
          <p>No deals on the desk yet.</p>
          <p className="dd-muted">New website applications show up here on their own. You can also add one by hand.</p>
          <p className="dd-empty-actions"><button type="button" className="dd-btn dd-btn-primary" onClick={onAdd}>Add deal</button></p>
        </div>
      )}

      {section(mine ? "Reply to these" : "We owe a reply", "The move is ours. Mark each one as replied once it's sent.", "reply", reply)}
      {section("Chase these", "We're waiting on them and the deadline has passed or lands this week.", "chase", chase)}
      {section("Gone quiet", "We're waiting on them and nothing has happened for a week or more.", "quiet", quiet)}
      {section("Time to revisit", "We passed on these and said we'd look again around now.", "revisit", revisit)}

      {onTrack.length > 0 && (
        <details className="dd-ontrack">
          <summary>On track, waiting on them <span className="dd-group-n">{onTrack.length}</span></summary>
          <ul>
            {onTrack.map((d) => (
              <li key={d.id}>
                <button type="button" onClick={() => onOpen(d.id)}>
                  <strong>{d.company}</strong>
                  <span className="dd-muted">{[money(d.amount), d.ask].filter(Boolean).join(" ")}</span>
                  <Progress stage={d.stage} />
                  {d.due && <span className="dd-muted">{dueWords(d)}</span>}
                </button>
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}

// ---- Email: the Inbox tab -------------------------------------------------------------

type MailThread = {
  id: string; mailbox: string; subject: string | null; from_name: string | null; from_email: string | null; snippet: string | null;
  last_at: string | null; last_from_me: boolean; messages: number; guess: "deal" | "existing" | "not" | null; guess_company: string | null; guess_why: string | null;
  guess_deal_id?: string | null; place?: "reply" | "waiting" | "hidden"; hidden_why?: string | null;
  gist?: string | null; owe?: string | null; owe_side?: "us" | "them" | null;
};
type Seed = { thread: MailThread; company: string };

const ago = (iso: string | null) => {
  if (!iso) return "";
  const mins = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  return mins < 1 ? "just now" : mins < 60 ? `${mins} min ago` : mins < 1440 ? `${Math.round(mins / 60)} hr ago` : `${span(Math.round(mins / 1440))} ago`;
};
const gmailLink = (t: MailThread) => `https://mail.google.com/mail/?authuser=${encodeURIComponent(t.mailbox)}#all/${t.id}`;
/** "riaz@hearthyfoods.com" -> "Hearthyfoods"; a guess to start the company name from. */
const companyFrom = (t: MailThread) => {
  if (t.guess_company) return t.guess_company;
  const domain = (t.from_email || "").split("@")[1] || "";
  if (!domain || /^(gmail|googlemail|yahoo|hotmail|outlook|live|icloud|me|aol|proton|protonmail|msn)\./i.test(domain)) return t.from_name || "";
  const name = domain.split(".")[0];
  return name.charAt(0).toUpperCase() + name.slice(1);
};

function ConnectMail({ mail }: { mail: MailStatus }) {
  return (
    <section className="dd-connect">
      <h1>{mail.reconnect ? "Gmail needs connecting again" : "Bring your deal emails in"}</h1>
      <p className="dd-muted">{mail.reconnect ? "Google asked for the connection to be renewed. Your linked emails are still here." : "Connect your Gmail and the desk keeps up with your inbox for you."}</p>
      <ul>
        <li><strong>Finds deals in your inbox.</strong> Emails from a deal's contact attach to that deal on their own. Anything else a person wrote to you waits in this tab, sorted by whether it needs your reply.</li>
        <li><strong>Leaves the noise out.</strong> Newsletters, receipts, security notices and daily reports never show up here.</li>
        <li><strong>Keeps "whose move" honest.</strong> When they reply, the deal flips to "We owe a reply". When you answer, it flips back.</li>
        <li><strong>Saves drafts, never sends.</strong> A drafted reply lands in your Gmail drafts, on the right thread, for you to send.</li>
        <li><strong>This tab is private to you.</strong> The team only sees an email once it's linked to a deal, and then only who it's with, the subject and a one-line preview.</li>
        <li><strong>Claude reads your recent email.</strong> For the last two weeks of email that people wrote to you, and email on your deals, the text goes to Claude to work out what it's about, whether it needs a reply, and what is still owed. Newsletters, receipts and reports are skipped. The text itself is never stored on the desk: only Claude's one-line notes are, and the notes on a deal's emails are shown to the team.</li>
      </ul>
      {mail.ready
        ? <a className="dd-btn dd-btn-primary" href="/api/admin/gmail/start">{mail.reconnect ? "Reconnect Gmail" : "Connect Gmail"}</a>
        : <p className="dd-alert">Email isn't switched on for this site yet. The last setup step is in DEPLOY.md under "Email".</p>}
      {mail.team.length > 0 && <p className="dd-muted dd-small">Connected so far: {mail.team.filter((t) => t.connected).map((t) => firstName(t.email)).join(", ") || "nobody"}.</p>}
    </section>
  );
}

function Inbox({ mail, deals, checking, onCheck, onAdd, onChanged, onFail }: {
  mail: MailStatus; deals: Deal[]; checking: boolean; onCheck: () => void; onAdd: (seed: Seed) => void; onChanged: (opened?: string) => void; onFail: (e: unknown) => void;
}) {
  const [threads, setThreads] = useState<MailThread[] | null>(null);
  const [linking, setLinking] = useState<string | null>(null);

  const load = useCallback(async () => {
    try { setThreads((await api<{ threads: MailThread[] }>("inbox")).threads); } catch (e) { onFail(e); }
  }, [onFail]);
  // Reload whenever a check finishes or the count changes.
  useEffect(() => { if (mail.connected) load(); }, [mail.connected, mail.synced_at, mail.inbox, load]);

  if (!mail.connected) return <ConnectMail mail={mail} />;

  const drop = (id: string) => setThreads((all) => (all || []).filter((t) => t.id !== id));
  async function ignore(t: MailThread) {
    drop(t.id);
    try { await api(`threads/${t.id}/ignore`, "POST", {}); onChanged(); } catch (e) { onFail(e); load(); }
  }
  async function mute(t: MailThread) {
    setThreads((all) => (all || []).filter((x) => x.from_email !== t.from_email));
    try { await api(`threads/${t.id}/mute`, "POST", {}); onChanged(); } catch (e) { onFail(e); load(); }
  }
  async function link(t: MailThread, dealId: string) {
    setLinking(null);
    try { await api(`threads/${t.id}/deal`, "POST", { deal_id: dealId }); await load(); onChanged(dealId); } catch (e) { onFail(e); }
  }

  const all = threads || [];
  const reply = all.filter((t) => (t.place || "reply") === "reply");
  const waiting = all.filter((t) => t.place === "waiting");
  const hidden = all.filter((t) => t.place === "hidden");
  const openDeals = deals.filter(isOpen).sort((a, b) => a.company.localeCompare(b.company));

  const row = (t: MailThread) => {
    // Claude's pick of the deal this belongs to, when it's still an open one.
    const suggested = t.guess === "existing" ? openDeals.find((d) => d.id === t.guess_deal_id) : undefined;
    // What's kept out of the way gets one slim row: who, why it's hidden, the subject, and plain links.
    if (t.place === "hidden") return (
      <li key={t.id} className="dd-mail dd-mail-quiet">
        <div className="dd-mail-top">
          <strong>{t.from_name || t.from_email}</strong>
          {t.hidden_why && <em className="dd-why">{t.hidden_why}</em>}
          <span className="dd-mail-when dd-muted">{ago(t.last_at)}</span>
        </div>
        <p className="dd-mail-subject">{t.subject || "(no subject)"}</p>
        <div className="dd-mail-links">
          <button type="button" className="dd-link" onClick={() => onAdd({ thread: t, company: companyFrom(t) })}>Add as a deal</button>
          {linking === t.id ? (
            <select className="dd-input dd-sort" autoFocus aria-label="Link to which deal" defaultValue="" onChange={(e) => e.target.value && link(t, e.target.value)} onBlur={() => setLinking(null)}>
              <option value="" disabled>Choose the deal…</option>
              {openDeals.map((d) => <option key={d.id} value={d.id}>{d.company}</option>)}
            </select>
          ) : openDeals.length > 0 && <button type="button" className="dd-link" onClick={() => setLinking(t.id)}>Link to a deal</button>}
          {t.from_email && <button type="button" className="dd-link" title={`Never show email from ${t.from_email} here`} onClick={() => mute(t)}>Hide this sender</button>}
          <a className="dd-link" href={gmailLink(t)} target="_blank" rel="noreferrer">Open in Gmail</a>
        </div>
      </li>
    );
    return (
      <li key={t.id} className="dd-mail">
        <div className="dd-mail-top">
          <strong>{t.from_name || t.from_email}</strong>
          {t.from_name && <span className="dd-muted">{t.from_email}</span>}
          {suggested ? <em className="dd-new">About {suggested.company}</em> : t.guess === "deal" ? <em className="dd-new">Looks like a new deal</em> : null}
          <span className="dd-mail-when dd-muted">{ago(t.last_at)}{t.messages > 1 ? ` · ${t.messages} messages` : ""}</span>
        </div>
        <p className="dd-mail-subject">{t.subject || "(no subject)"}</p>
        {t.snippet && <p className="dd-mail-snippet dd-muted">{t.last_from_me ? "You: " : ""}{t.snippet}</p>}
        <div className="dd-actions">
          {suggested && <button type="button" className="dd-btn dd-btn-primary" onClick={() => link(t, suggested.id)}>Link to {suggested.company}</button>}
          <button type="button" className={`dd-btn${suggested ? "" : " dd-btn-primary"}`} onClick={() => onAdd({ thread: t, company: companyFrom(t) })}>Add as a deal</button>
          {linking === t.id ? (
            <select className="dd-input dd-sort" autoFocus aria-label="Link to which deal" defaultValue="" onChange={(e) => e.target.value && link(t, e.target.value)} onBlur={() => setLinking(null)}>
              <option value="" disabled>Choose the deal…</option>
              {openDeals.map((d) => <option key={d.id} value={d.id}>{d.company}</option>)}
            </select>
          ) : <button type="button" className="dd-btn" onClick={() => setLinking(t.id)} disabled={!openDeals.length}>{suggested ? "Another deal" : "Link to a deal"}</button>}
          <button type="button" className="dd-link" onClick={() => ignore(t)}>Not a deal</button>
          {t.from_email && <button type="button" className="dd-link" title={`Never show email from ${t.from_email} here`} onClick={() => mute(t)}>Hide this sender</button>}
          <a className="dd-link" href={gmailLink(t)} target="_blank" rel="noreferrer">Open in Gmail</a>
        </div>
      </li>
    );
  };

  return (
    <>
      <section className="dd-hero">
        <div>
          <h1>Your inbox</h1>
          <p className="dd-muted">Emails people wrote to you that aren't on a deal yet. Newsletters, receipts and reports are left out. Only you see this list. {mail.synced_at ? `Checked ${ago(mail.synced_at)}.` : "Not checked yet."}</p>
        </div>
        <button type="button" className="dd-btn" onClick={onCheck} disabled={checking}>{checking ? "Checking your email…" : "Check email now"}</button>
      </section>
      {threads === null && <p className="dd-muted dd-empty">Loading…</p>}
      {threads && reply.length === 0 && waiting.length === 0 && (
        <div className="dd-empty"><p>You're caught up.</p><p className="dd-muted">Nobody is waiting on a reply from you, and every deal email is on its deal.</p></div>
      )}
      {reply.length > 0 && (
        <section className="dd-mailgroup">
          <h2>Needs your reply <span className="dd-group-n">{reply.length}</span></h2>
          <ul className="dd-mails">{reply.map(row)}</ul>
        </section>
      )}
      {waiting.length > 0 && (
        <section className="dd-mailgroup">
          <h2>Waiting on them <span className="dd-group-n">{waiting.length}</span></h2>
          <p className="dd-muted dd-small">You wrote last, or there's nothing to answer.</p>
          <ul className="dd-mails">{waiting.map(row)}</ul>
        </section>
      )}
      {hidden.length > 0 && (
        <details className="dd-ontrack">
          <summary>Kept out of your way <span className="dd-group-n">{hidden.length}</span></summary>
          <p className="dd-muted dd-small">Reports, mail you're only copied on, and emails that aren't about a deal. Nothing here counts toward the Inbox badge.</p>
          <ul className="dd-mails dd-mails-tight">{hidden.map(row)}</ul>
        </details>
      )}
    </>
  );
}

// ---- Capital: every request for money, from the ask to the wire ---------------------------

type CapStatus = "requested" | "docs" | "diligence" | "approved" | "sent" | "declined";
type CapRequest = {
  id: string; deal_id: string; company: string; kind: "application" | "draw"; purpose: "inventory" | "services" | "other"; title: string;
  amount: number | null; status: CapStatus; amount_approved: number | null; decided_at: string | null; decided_by: string | null; decline_reason: string | null;
  amount_sent: number | null; sent_on: string | null; sent_by: string | null; sheet_url: string | null; notes: string | null; source: string;
  requested_at: string; created_by: string; updated_at: string;
  structure?: "one_time" | "revolver"; agreement?: number; ucc_filed?: number;
};
type MoneyAsk = { mailbox: string; thread_id: string; deal_id: string; company: string; subject: string | null; from_name: string | null; last_at: string | null; amount: number | null; what: string; gist: string | null };
type ClientEmail = { mailbox: string; thread_id: string; subject: string | null; from_name: string | null; last_at: string | null; gist: string | null; owe: string | null; owe_side: string | null };
type CapData = {
  requests: CapRequest[]; can_decide: boolean; approvers: string[]; asks?: MoneyAsk[];
  totals: Record<"requested" | "docs" | "diligence" | "approved", { count: number; amount: number }> & { sent: { count: number; amount: number; year: number }; waiting: number };
  unstarted: { id: string; company: string; amount: number | null; stage: Stage; ask: string | null }[];
};
type CapSeed = { deal_id?: string; title?: string; amount?: number | null; from?: { mailbox: string; thread_id: string } };
const CAP_STEPS: CapStatus[] = ["requested", "docs", "diligence", "approved", "sent"];
const CAP_LABEL: Record<CapStatus, string> = { requested: "Requested", docs: "Docs requested", diligence: "Due diligence", approved: "Approved", sent: "Money sent", declined: "Declined" };
const CAP_HINT: Record<CapStatus, string> = { requested: "Asked for, not looked at yet", docs: "Waiting on their upload", diligence: "Being checked", approved: "Approved, waiting on the wire", sent: "Went out in the last 60 days", declined: "" };
const PURPOSE_LABEL = { inventory: "Inventory", services: "Services or payroll", other: "Other" } as const;
/** Exact dollars. A wire of $78,371 should never read as $78.4K. */
const usd = (n: number | null | undefined) => (n == null ? "" : `$${n.toLocaleString("en-US")}`);
/** Short dollars for the big totals, where the eye wants the size, not the cents. */
const usdShort = (n: number) => (n >= 1e6 ? `$${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1).replace(/\.0$/, "")}M` : n >= 1e4 ? `$${Math.round(n / 1e3)}K` : usd(n));
const capAmount = (r: CapRequest) => (r.status === "sent" ? r.amount_sent : r.status === "approved" ? r.amount_approved : r.amount);
const daysIn = (iso: string) => Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 86400000));
/** A request that has sat in Requested or Due diligence this long gets flagged. */
const STALE_DAYS = 7;
const hueOf = (s: string) => [...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7);
const monogram = (s: string) => s.replace(/[^A-Za-z0-9 ]/g, "").split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join("").toUpperCase() || "?";

function Mono({ name, big }: { name: string; big?: boolean }) {
  return <span className={big ? "dd-mono dd-mono-big" : "dd-mono"} style={{ ["--h" as string]: String(hueOf(name)) }} aria-hidden="true">{monogram(name)}</span>;
}
/** Four small bars: how far along a request is. */
function Track({ status }: { status: CapStatus }) {
  const at = CAP_STEPS.indexOf(status);
  return (
    <span className={`dd-track${status === "declined" ? " dd-track-off" : ""}`} aria-label={CAP_LABEL[status]}>
      {CAP_STEPS.map((s, i) => <i key={s} className={i <= at ? `dd-track-on dd-track-${CAP_STEPS[Math.max(at, 0)]}` : undefined} />)}
    </span>
  );
}

function Capital({ me, deals, onOpenDeal, onAsk, onAuth, onDeal }: { me: Me; deals: Deal[]; onDeal: (d: Deal) => void; onOpenDeal: (id: string) => void; onAsk: (id: string) => void; onAuth: (clientId?: string) => void }) {
  const [data, setData] = useState<CapData | null>(null);
  const [error, setError] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);
  const [adding, setAdding] = useState<CapSeed | null>(null);
  const [mode, setMode] = useState<"pipeline" | "clients" | "portfolio">("pipeline");
  // Dragging a card to another column. One move at a time: a drop can email a founder, so it must not go twice.
  const [dragging, setDragging] = useState<string | null>(null);
  const [over, setOver] = useState<CapStatus | null>(null);
  const [moving, setMoving] = useState<{ id: string; to: CapStatus } | null>(null);
  const [startForm, setStartForm] = useState<"approve" | "sent" | null>(null);
  const [said, setSaid] = useState("");
  const fail = useCallback((e: unknown) => { const err = e as ApiError; if (err.status === 401) onAuth(err.data?.clientId); else setError(err.data?.error || "That didn't go through. Try again."); }, [onAuth]);
  const load = useCallback(async () => { try { setData(await api<CapData>("capital")); setError(""); } catch (e) { fail(e); } }, [fail]);
  // Reload when the deals change too (a deal moved in its panel moves its request), so this never shows an old step.
  useEffect(() => { load(); }, [load, deals]);

  if (!data) return <p className="dd-muted dd-empty">{error || "Loading…"}</p>;
  const open = data.requests.find((r) => r.id === openId) || null;
  const t = data.totals;
  const asks = data.asks || [];
  const by = (s: CapStatus) => data.requests.filter((r) => r.status === s).sort((a, b) => a.updated_at.localeCompare(b.updated_at));
  // Money sent shows the last 60 days by the day it went out; everything older is in Portfolio.
  const recent = (r: CapRequest) => daysIn(r.sent_on ? `${r.sent_on}T12:00:00Z` : r.updated_at) <= 60;
  const history = by("declined").sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  const inMotion = t.requested.amount + (t.docs?.amount ?? 0) + t.diligence.amount + t.approved.amount;
  const stale = [...by("requested"), ...by("docs"), ...by("diligence")].filter((r) => daysIn(r.updated_at) >= STALE_DAYS);
  const mailOn = me.mail?.connected;
  const asksFor = new Set(asks.map((a) => a.deal_id));
  const flow: { s: CapStatus; amount: number; count: number }[] = [
    { s: "requested", amount: t.requested.amount, count: t.requested.count },
    { s: "docs", amount: t.docs?.amount ?? 0, count: t.docs?.count ?? 0 },
    { s: "diligence", amount: t.diligence.amount, count: t.diligence.count },
    { s: "approved", amount: t.approved.amount, count: t.approved.count },
    { s: "sent", amount: t.sent.amount, count: t.sent.count },
  ];
  const flowTotal = flow.reduce((n, f) => n + f.amount, 0);

  const show = (id: string, form: "approve" | "sent" | null = null) => { setStartForm(form); setOpenId(id); };

  async function drop(to: CapStatus) {
    const r = data?.requests.find((x) => x.id === dragging);
    setOver(null); setDragging(null);
    if (!r || moving) return;
    const deal = deals.find((d) => d.id === r.deal_id);
    const what = capitalDrop(r.status, to, {
      company: r.company, kind: r.kind, canDecide: Boolean(data?.can_decide), linkSent: Boolean(deal?.docs_sent_at),
      contactName: deal?.contact_name ?? null, contactEmail: deal?.contact_email ?? null,
    });
    if (!what) return;
    setSaid(what.do === "no" ? what.say : "");
    if (what.do === "no") return;
    if (what.do === "form") return show(r.id, what.form);
    if (what.do === "ask" && !window.confirm(what.say)) return;
    setMoving({ id: r.id, to });
    try {
      const out = await api<{ docs?: string | null }>(`capital/${r.id}`, "PATCH", { status: to });
      setSaid(`${r.company} moved to ${CAP_LABEL[to]}. ${out.docs ? CAP_DOCS_SAID[out.docs] || "" : ""}`.trim());
      // The move can also move the deal, set up its upload page and mark the link as sent.
      await api<{ deal: Deal }>(`deals/${r.deal_id}`).then((x) => onDeal(x.deal)).catch(() => {});
      await load();
    } catch (e) { fail(e); }
    setMoving(null);
  }

  async function skip(a: MoneyAsk) {
    try { await api("capital/skip", "POST", { mailbox: a.mailbox, thread_id: a.thread_id }); await load(); } catch (e) { fail(e); }
  }

  return (
    <div className="dd-cap">
      <section className="dd-cap-head">
        <div>
          <p className="dd-eyebrow">Souq Capital</p>
          <h1>Capital</h1>
          <p className="dd-muted">Every request for money, from the ask to the wire.</p>
        </div>
        <div className="dd-cap-head-tools">
          <div className="dd-seg-toggle" role="group" aria-label="View">
            <button type="button" aria-pressed={mode === "pipeline"} onClick={() => setMode("pipeline")}>Pipeline</button>
            <button type="button" aria-pressed={mode === "clients"} onClick={() => setMode("clients")}>By client</button>
            <button type="button" aria-pressed={mode === "portfolio"} onClick={() => setMode("portfolio")}>Portfolio</button>
          </div>
          <button type="button" className="dd-btn dd-btn-primary" onClick={() => setAdding({})}>New request</button>
        </div>
      </section>
      {error && <p className="dd-error" role="alert">{error}</p>}

      {mode !== "portfolio" && <section className="dd-cap-hero" aria-label="Where the money is">
        <div className="dd-cap-hero-nums">
          <div>
            <span className="dd-cap-label">In motion</span>
            <strong className="dd-cap-big">{usdShort(inMotion)}</strong>
            <span className="dd-muted dd-small">{t.waiting} open request{t.waiting === 1 ? "" : "s"}</span>
          </div>
          <div>
            <span className="dd-cap-label">Sent in {t.sent.year}</span>
            <strong className="dd-cap-big dd-cap-big-ok">{usdShort(t.sent.amount)}</strong>
            <span className="dd-muted dd-small">{t.sent.count} wire{t.sent.count === 1 ? "" : "s"}</span>
          </div>
        </div>
        <div className="dd-flow" aria-hidden="true">
          {flowTotal === 0 ? <i className="dd-flow-empty" /> : flow.filter((f) => f.amount > 0).map((f) => <i key={f.s} className={`dd-flow-${f.s}`} style={{ flexGrow: f.amount }} />)}
        </div>
        <ul className="dd-flow-key">
          {flow.map((f) => (
            <li key={f.s}>
              <span className={`dd-dot dd-flow-${f.s}`} />
              <span><b>{usd(f.amount) || "$0"}</b> <span className="dd-muted">{CAP_LABEL[f.s].toLowerCase()}{f.s === "sent" ? ` in ${t.sent.year}` : ""} · {f.count}</span></span>
            </li>
          ))}
        </ul>
      </section>}

      {mode !== "portfolio" && (asks.length > 0 || !mailOn || by("approved").length > 0 || stale.length > 0 || data.unstarted.length > 0) && (
        <section className="dd-cap-next" aria-label="Up next">
          <div className="dd-cap-box">
            <header><h2>Spotted in email</h2>{asks.length > 0 && <span className="dd-group-n">{asks.length}</span>}</header>
            {asks.length > 0 ? (
              <ul className="dd-cap-asks">
                {asks.map((a) => (
                  <li key={`${a.mailbox}/${a.thread_id}`}>
                    <Mono name={a.company} />
                    <div className="dd-cap-ask-body">
                      <p><strong>{a.company}</strong> <span className="dd-muted">asked for</span> <strong>{usd(a.amount) || "funding"}</strong></p>
                      <p className="dd-small dd-muted">{a.what}{a.last_at ? ` · ${ago(a.last_at)}` : ""}</p>
                      <div className="dd-cap-ask-tools">
                        <button type="button" className="dd-btn dd-btn-sm dd-btn-primary" onClick={() => setAdding({ deal_id: a.deal_id, title: a.what, amount: a.amount, from: { mailbox: a.mailbox, thread_id: a.thread_id } })}>Log as request</button>
                        <a className="dd-link dd-small" href={`https://mail.google.com/mail/?authuser=${encodeURIComponent(a.mailbox)}#all/${a.thread_id}`} target="_blank" rel="noreferrer">Open email</a>
                        <button type="button" className="dd-link dd-small" onClick={() => skip(a)}>Not a request</button>
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            ) : mailOn ? (
              <p className="dd-small dd-muted dd-cap-quiet">Nothing new. Claude reads client emails every hour and puts any ask for money here, like a draw against a purchase order.</p>
            ) : (
              <div className="dd-cap-connect">
                <p className="dd-small">Connect your Gmail and Claude will catch money asks from clients, like "can we draw $40K for the spring PO", and put them here to log in one click.</p>
                <a className="dd-btn dd-btn-sm dd-btn-primary" href="/api/admin/gmail/start">{me.mail?.reconnect ? "Reconnect Gmail" : "Connect Gmail"}</a>
              </div>
            )}
          </div>

          <div className="dd-cap-box">
            <header><h2>Needs a move</h2></header>
            <ul className="dd-cap-todo">
              {by("approved").map((r) => (
                <li key={r.id}><button type="button" onClick={() => setOpenId(r.id)}>
                  <span className="dd-dot dd-flow-approved" /><span><b>{r.company}</b> approved for {usd(r.amount_approved)}, not sent yet</span><span className="dd-muted dd-small">{daysIn(r.updated_at)}d</span>
                </button></li>
              ))}
              {stale.map((r) => (
                <li key={r.id}><button type="button" onClick={() => setOpenId(r.id)}>
                  <span className="dd-dot dd-dot-late" /><span><b>{r.company}</b> in {CAP_LABEL[r.status].toLowerCase()} for {daysIn(r.updated_at)} days</span><span className="dd-muted dd-small">{usd(r.amount)}</span>
                </button></li>
              ))}
              {data.unstarted.map((d) => (
                <li key={d.id}><button type="button" onClick={() => setAdding({ deal_id: d.id, title: d.ask || "", amount: d.amount })}>
                  <span className="dd-dot" /><span><b>{d.company}</b> is a funding deal with no request logged</span><span className="dd-link dd-small">Log it</span>
                </button></li>
              ))}
              {by("approved").length + stale.length + data.unstarted.length === 0 && <li className="dd-small dd-muted dd-cap-quiet">All clear.</li>}
            </ul>
          </div>
        </section>
      )}

      {mode === "pipeline" && (
        <>
        <p className="dd-small dd-muted dd-cap-hint">Drag a card to move it. Dropping one on Docs requested emails the founder their upload link, after asking you.</p>
        {(moving || said) && <p className="dd-small dd-cap-said" role="status">{moving ? `Moving ${data.requests.find((r) => r.id === moving.id)?.company || "it"} to ${CAP_LABEL[moving.to]}…` : said}</p>}
        <div className="dd-cap-board">
          {CAP_STEPS.map((step) => {
            const here = step === "sent" ? by("sent").filter(recent).reverse() : by(step);
            // A card being moved sits in its new column while the server works.
            const list = [...here.filter((r) => r.id !== moving?.id), ...(moving?.to === step ? data.requests.filter((r) => r.id === moving.id) : [])];
            const sum = list.reduce((n, r) => n + (capAmount(r) ?? 0), 0);
            return (
              <section
                key={step} className={`dd-cap-col dd-cap-col-${step}${over === step ? " dd-cap-col-over" : ""}`} aria-label={CAP_LABEL[step]}
                onDragOver={(e) => { if (dragging) { e.preventDefault(); setOver(step); } }}
                onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver((o) => (o === step ? null : o)); }}
                onDrop={(e) => { e.preventDefault(); void drop(step); }}
              >
                <header>
                  <h2><span className={`dd-dot dd-flow-${step}`} />{CAP_LABEL[step]} <span className="dd-group-n">{list.length}</span></h2>
                  <p className="dd-small dd-muted">{sum ? `${usd(sum)} · ` : ""}{CAP_HINT[step]}</p>
                </header>
                {list.map((r) => {
                  const late = (step === "requested" || step === "docs" || step === "diligence") && daysIn(r.updated_at) >= STALE_DAYS;
                  return (
                    <article
                      key={r.id} className={`dd-cap-card${step === "approved" ? " dd-cap-card-due" : ""}${dragging === r.id || moving?.id === r.id ? " dd-cap-card-drag" : ""}`}
                      draggable={!moving} onDragStart={(e) => { e.dataTransfer.setData("text/plain", r.id); e.dataTransfer.effectAllowed = "move"; setDragging(r.id); }}
                      onDragEnd={() => { setDragging(null); setOver(null); }} onClick={() => show(r.id)}
                    >
                      <span className="dd-cap-card-top">
                        <Mono name={r.company} />
                        <span className="dd-cap-card-who"><button type="button" className="dd-open" onClick={(e) => { e.stopPropagation(); show(r.id); }}>{r.company}</button><span className="dd-small dd-muted">{r.kind === "application" ? "First round" : "Draw"} · {PURPOSE_LABEL[r.purpose]}</span></span>
                        {asksFor.has(r.deal_id) && <span className="dd-cap-mail" title="New money ask in email">✉</span>}
                      </span>
                      <span className="dd-cap-what">{r.title}</span>
                      <span className="dd-cap-money">{usd(capAmount(r)) || "No amount"}{(step === "approved" || step === "sent") && r.amount != null && capAmount(r) !== r.amount ? <em> of {usd(r.amount)}</em> : null}</span>
                      <span className="dd-cap-card-foot">
                        <Track status={r.status} />
                        <span className={late ? "dd-small dd-late" : "dd-small dd-muted"}>{step === "sent" ? `Sent ${r.sent_on ? shortDate(r.sent_on) : ""}` : `${daysIn(r.updated_at)}d here`}</span>
                      </span>
                    </article>
                  );
                })}
                {list.length === 0 && (
                  <p className="dd-small dd-muted dd-cap-none">
                    {step === "requested" && data.requests.length === 0 ? "New funding applications from the website land here on their own. Log anything else with New request." : dragging ? "Drop here" : "Nothing here."}
                  </p>
                )}
              </section>
            );
          })}
        </div>
        </>
      )}

      {mode === "portfolio" && <Portfolio canDecide={data.can_decide} onDeal={onOpenDeal} onFail={fail} />}

      {mode === "clients" && <CapitalClients requests={data.requests} asks={asks} onOpen={setOpenId} onDeal={onOpenDeal} />}

      {mode !== "portfolio" && history.length > 0 && (
        <details className="dd-cap-history">
          <summary>Declined <span className="dd-group-n">{history.length}</span></summary>
          <ul>
            {history.map((r) => (
              <li key={r.id}><button type="button" onClick={() => setOpenId(r.id)}>
                <Mono name={r.company} />
                <span><b>{r.company}</b> <span className="dd-muted">{r.title}</span></span>
                <span className={r.status === "sent" ? "dd-cap-hist-ok" : "dd-muted"}>{r.status === "sent" ? `${usd(r.amount_sent)} sent ${r.sent_on ? shortDate(r.sent_on) : ""}` : `Declined: ${r.decline_reason || ""}`}</span>
              </button></li>
            ))}
          </ul>
        </details>
      )}
      {!data.can_decide && <p className="dd-small dd-muted">You can log requests and start due diligence. Approving, declining and marking money sent are for {data.approvers.map(firstName).join(" and ") || "the capital approvers"}.</p>}

      {open && (
        <CapitalPanel
          key={open.id} startForm={startForm} r={open} deal={deals.find((d) => d.id === open.deal_id)} onDeal={onDeal} onAuth={onAuth} canDecide={data.can_decide} onClose={() => { setOpenId(null); setStartForm(null); }} onChanged={load} onFail={fail}
          onOpenDeal={() => { setOpenId(null); onOpenDeal(open.deal_id); }} onAsk={() => { setOpenId(null); onAsk(open.deal_id); }}
        />
      )}
      {adding && <CapitalForm deals={deals} seed={adding} onClose={() => setAdding(null)} onAdded={(id) => { setAdding(null); load().then(() => setOpenId(id)); }} onAuth={onAuth} />}
    </div>
  );
}

/** Every client with money in play: what they've asked for, what was approved and sent, and what's open. */
function CapitalClients({ requests, asks, onOpen, onDeal }: { requests: CapRequest[]; asks: MoneyAsk[]; onOpen: (id: string) => void; onDeal: (id: string) => void }) {
  const clients = [...new Set(requests.map((r) => r.deal_id))].map((id) => {
    const list = requests.filter((r) => r.deal_id === id).sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    const sum = (f: (r: CapRequest) => number | null) => list.reduce((n, r) => n + (f(r) ?? 0), 0);
    return {
      id, company: list[0].company, list, last: list[0].updated_at, mail: asks.some((a) => a.deal_id === id),
      asked: sum((r) => (r.status === "declined" ? null : r.amount)), approved: sum((r) => (r.status === "approved" || r.status === "sent" ? r.amount_approved : null)), sent: sum((r) => (r.status === "sent" ? r.amount_sent : null)),
      open: list.filter((r) => r.status !== "sent" && r.status !== "declined"),
    };
  }).sort((a, b) => b.last.localeCompare(a.last));
  if (!clients.length) return <div className="dd-empty"><p>No capital requests yet.</p></div>;
  return (
    <div className="dd-cap-clients">
      {clients.map((c) => (
        <article key={c.id} className="dd-cap-client">
          <header>
            <Mono name={c.company} big />
            <div><h3><button type="button" className="dd-link-plain" onClick={() => onDeal(c.id)}>{c.company}</button>{c.mail && <span className="dd-cap-mail" title="New money ask in email">✉</span>}</h3><p className="dd-small dd-muted">{c.list.length} request{c.list.length === 1 ? "" : "s"} · last moved {ago(c.last)}</p></div>
          </header>
          <dl className="dd-cap-client-nums">
            <div><dt>Asked</dt><dd>{usd(c.asked) || "$0"}</dd></div>
            <div><dt>Approved</dt><dd>{usd(c.approved) || "$0"}</dd></div>
            <div><dt>Sent</dt><dd className="dd-cap-hist-ok">{usd(c.sent) || "$0"}</dd></div>
          </dl>
          <ul>
            {c.list.map((r) => (
              <li key={r.id}><button type="button" onClick={() => onOpen(r.id)}>
                <span className="dd-cap-client-title">{r.title}</span>
                <span className="dd-cap-client-amt">{usd(capAmount(r)) || "–"}</span>
                <span className={`dd-pill dd-pill-${r.status}`}>{CAP_LABEL[r.status]}</span>
              </button></li>
            ))}
          </ul>
        </article>
      ))}
    </div>
  );
}

/**
 * The founder's private upload page: copy the link to send yourself, or have
 * the desk email it. A deal without one gets it here, with its Drive folder and
 * Asana card if those are missing too.
 */
function UploadPage({ deal, onDeal, onAuth }: { deal: Deal; onDeal: (d: Deal, r: { events: DealEvent[]; capital?: CapRequest[] }) => void; onAuth: () => void }) {
  const [busy, setBusy] = useState<"" | "setup" | "send">("");
  const [said, setSaid] = useState("");
  if (!UPLOAD_KINDS.includes(deal.kind) || deal.stage === "passed" || deal.stage === "rejected") return null;
  const canSend = !deal.docs_sent_at && deal.stage !== "live";

  async function go(send: boolean) {
    if (send && !window.confirm(`Email ${deal.contact_name || deal.company} (${deal.contact_email}) their document upload link?`)) return;
    setBusy(send ? "send" : "setup"); setSaid("");
    try {
      const r = await api<{ deal: Deal; events: DealEvent[]; capital?: CapRequest[]; setup: Setup; docs: string | null }>(`deals/${deal.id}/upload-page`, "POST", { send });
      onDeal(r.deal, r);
      setSaid(SETUP_SAID[r.setup.status] || (send && r.docs ? CAP_DOCS_SAID[r.docs] || "" : ""));
    } catch (e) { const err = e as ApiError; if (err.status === 401) onAuth(); else setSaid(err.message); }
    setBusy("");
  }

  return (
    <div className="dd-block">
      <span className="dd-label">Document upload page</span>
      <div className="dd-actions">
        {deal.upload_link ? (
          <button type="button" className="dd-btn" onClick={async () => setSaid((await copyText(deal.upload_link!)) ? "Link copied. Only paste it to them: it's their private page." : "Couldn't copy. Try again.")}>Copy upload link</button>
        ) : (
          <button type="button" className="dd-btn" onClick={() => go(false)} disabled={Boolean(busy)}>{busy === "setup" ? "Setting up…" : "Set up upload page"}</button>
        )}
        {deal.upload_link && canSend && deal.contact_email && <button type="button" className="dd-btn" onClick={() => go(true)} disabled={Boolean(busy)}>{busy === "send" ? "Sending…" : "Email it to them"}</button>}
      </div>
      <p className="dd-small dd-muted">
        {!deal.upload_link ? "Makes their Drive folder, Asana card and private upload link. Nothing is emailed."
          : !deal.contact_email ? "Add their contact email under Details before you send this. The page emails a code to that address."
          : deal.docs_sent_at ? `Emailed to them ${when(deal.docs_sent_at)}.`
          : `Not emailed from the desk yet. The page sends a code to ${deal.contact_email} to open it.`}
      </p>
      {said && <p className="dd-small" role="status">{said}</p>}
    </div>
  );
}

/** One request: what it is, where it stands, the next move, and the client's emails. */
/** What moving a request did beyond the request itself, in plain words. */
const CAP_DOCS_SAID: Record<string, string> = {
  emailed: "Upload link emailed to the founder.",
  sent: "Their upload link was already emailed before, so it wasn't sent again.",
  asana: "Asana will email the founder their upload link.",
  "no-link": "No upload link on file for this client, so nothing was emailed. Send it from the deal once it has one.",
  "no-email": "No contact email on the deal, so nothing was emailed. Add one on the deal and move it again.",
  "no-email-service": "Email isn't set up on this site, so nothing was emailed.",
  failed: "The upload link email didn't go through. Try again, or send it from the deal.",
};

function CapitalPanel({ r, startForm = null, deal, canDecide, onClose, onChanged, onFail, onOpenDeal, onAsk, onDeal, onAuth }: {
  deal?: Deal; onDeal: (d: Deal) => void; onAuth: () => void;
  /** Opens straight on this form, when a card was dropped on a column that needs an amount. */
  startForm?: "approve" | "sent" | null;
  r: CapRequest; canDecide: boolean; onClose: () => void; onChanged: () => Promise<void> | void; onFail: (e: unknown) => void; onOpenDeal: () => void; onAsk: () => void;
}) {
  const [form, setForm] = useState<null | "approve" | "decline" | "sent" | "edit">(startForm);
  const [f, setF] = useState({ amount_approved: String(r.amount_approved ?? r.amount ?? ""), decline_reason: "", amount_sent: String(r.amount_sent ?? r.amount_approved ?? ""), sent_on: today(), title: r.title, amount: r.amount == null ? "" : String(r.amount), purpose: r.purpose, sheet_url: r.sheet_url || "", notes: r.notes || "" });
  const [errors, setErrors] = useState<FieldErrors>({});
  const [busy, setBusy] = useState(false);
  const [emails, setEmails] = useState<ClientEmail[] | null>(null);
  const [said, setSaid] = useState("");
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  useEffect(() => {
    let live = true;
    api<{ emails: ClientEmail[] }>(`capital/${r.id}/emails`).then((x) => live && setEmails(x.emails)).catch(() => live && setEmails([]));
    return () => { live = false; };
  }, [r.id]);

  async function send(patch: Record<string, unknown>) {
    setBusy(true); setErrors({});
    setSaid("");
    try {
      const out = await api<{ docs?: string | null; asana?: string | null }>(`capital/${r.id}`, "PATCH", patch);
      setForm(null);
      setSaid([out.docs ? CAP_DOCS_SAID[out.docs] || "" : "", out.asana === "updated" ? "The deal and its Asana card moved too." : ""].filter(Boolean).join(" "));
      // Moving a request can move its deal, set up its upload page and email the founder: show the deal as it is now.
      if (deal && patch.status) await api<{ deal: Deal }>(`deals/${deal.id}`).then((x) => onDeal(x.deal)).catch(() => {});
      await onChanged();
    }
    catch (e) { const err = e as ApiError; if (err.status === 400 && err.data?.errors) setErrors(err.data.errors); else onFail(e); }
    setBusy(false);
  }
  const open = (which: typeof form) => {
    setErrors({});
    setF({ ...f, amount_approved: String(r.amount_approved ?? r.amount ?? ""), amount_sent: String(r.amount_sent ?? r.amount_approved ?? ""), sent_on: r.sent_on || today(), decline_reason: r.decline_reason || "" });
    setForm(which);
  };
  const locked = !canDecide;
  const at = CAP_STEPS.indexOf(r.status);

  return (
    <Panel title={r.company} tools={<button type="button" className="dd-link" onClick={onOpenDeal}>Open the deal</button>} onClose={onClose}>
      <div className="dd-cap-panel">
        <div className="dd-cap-panel-hero">
          <Mono name={r.company} big />
          <div>
            <p className="dd-cap-label">{r.kind === "application" ? "First round" : "Draw on a funded brand"} · {PURPOSE_LABEL[r.purpose]}</p>
            <p className="dd-cap-lede">{r.title}</p>
          </div>
          <strong className="dd-cap-panel-amt">{usd(capAmount(r)) || "No amount"}</strong>
        </div>

        <ol className={`dd-stepper${r.status === "declined" ? " dd-stepper-off" : ""}`} aria-label="Where this request stands">
          {CAP_STEPS.map((s, i) => (
            <li key={s} className={i < at ? "dd-step-done" : i === at ? "dd-step-now" : undefined} aria-current={i === at ? "step" : undefined}>
              <span className="dd-step-dot">{i < at ? "✓" : i + 1}</span><span>{CAP_LABEL[s]}</span>
            </li>
          ))}
        </ol>
        {r.status === "declined" && <p className="dd-cap-declined"><b>Declined.</b> {r.decline_reason}{r.decided_by ? ` (${firstName(r.decided_by)})` : ""}</p>}

        {form === null && (
          <div className="dd-actions">
            {r.status === "requested" && <button type="button" className="dd-btn dd-btn-primary" onClick={() => window.confirm(`Email ${r.company} their document upload link?`) && send({ status: "docs" })} disabled={busy}>Request documents</button>}
            {r.status === "requested" && <button type="button" className="dd-btn" onClick={() => send({ status: "diligence" })} disabled={busy}>Skip to due diligence</button>}
            {r.status === "docs" && <button type="button" className="dd-btn dd-btn-primary" onClick={() => send({ status: "diligence" })} disabled={busy}>Docs are in: start due diligence</button>}
            {r.status === "diligence" && <button type="button" className="dd-btn" onClick={onAsk}>Run due diligence in Ask</button>}
            {r.status === "diligence" && <button type="button" className="dd-btn dd-btn-primary" onClick={() => open("approve")} disabled={locked}>Approve</button>}
            {(r.status === "requested" || r.status === "docs" || r.status === "diligence") && <button type="button" className="dd-btn" onClick={() => open("decline")} disabled={locked}>Decline</button>}
            {r.status === "approved" && <button type="button" className="dd-btn dd-btn-primary" onClick={() => open("sent")} disabled={locked}>Mark money sent</button>}
            {(r.status === "docs" || r.status === "diligence") && <button type="button" className="dd-link" onClick={() => send({ status: "requested" })} disabled={busy}>Back to Requested</button>}
            {r.status === "approved" && <button type="button" className="dd-link" onClick={() => send({ status: "diligence" })} disabled={busy || locked}>Take back the approval</button>}
            {r.status === "sent" && <button type="button" className="dd-link" onClick={() => send({ status: "approved" })} disabled={busy || locked}>Not sent after all</button>}
            {r.status === "declined" && <button type="button" className="dd-link" onClick={() => send({ status: "diligence" })} disabled={busy || locked}>Reopen</button>}
            <button type="button" className="dd-link" onClick={() => open("edit")}>Edit details</button>
          </div>
        )}
        {said && <p className="dd-small dd-cap-said" role="status">{said}</p>}
        {r.status === "docs" && form === null && <p className="dd-small dd-muted">When they press "Send to Souq" on their upload page, this moves to due diligence and Claude drafts the underwriting on its own.</p>}
        {deal && form === null && (r.status === "requested" || r.status === "docs") && <UploadPage key={deal.id} deal={deal} onDeal={(d) => { onDeal(d); void onChanged(); }} onAuth={onAuth} />}
        {locked && form === null && r.status !== "sent" && r.status !== "declined" && <p className="dd-small dd-muted">Approving, declining and marking money sent are for the capital approvers.</p>}

        {form === "approve" && (
          <form className="dd-form dd-cap-form" onSubmit={(e) => { e.preventDefault(); send({ status: "approved", amount_approved: f.amount_approved }); }}>
            <Field label="Amount approved" error={errors.amount_approved}><input className="dd-input" autoFocus inputMode="decimal" value={f.amount_approved} onChange={set("amount_approved")} placeholder="75,000 or 75k" /></Field>
            <div className="dd-actions dd-wide"><button type="submit" className="dd-btn dd-btn-primary" disabled={busy}>Approve</button><button type="button" className="dd-link" onClick={() => setForm(null)}>Cancel</button></div>
          </form>
        )}
        {form === "decline" && (
          <form className="dd-form dd-cap-form" onSubmit={(e) => { e.preventDefault(); send({ status: "declined", decline_reason: f.decline_reason }); }}>
            <Field label="Why it's declined" error={errors.decline_reason} wide><textarea className="dd-input" autoFocus rows={2} value={f.decline_reason} onChange={set("decline_reason")} placeholder="One line the team will see" /></Field>
            <div className="dd-actions dd-wide"><button type="submit" className="dd-btn dd-btn-primary" disabled={busy}>Decline</button><button type="button" className="dd-link" onClick={() => setForm(null)}>Cancel</button></div>
          </form>
        )}
        {form === "sent" && (
          <form className="dd-form dd-cap-form" onSubmit={(e) => { e.preventDefault(); send({ status: "sent", amount_sent: f.amount_sent, sent_on: f.sent_on }); }}>
            <p className="dd-small dd-muted dd-wide">This records that the money went out. The desk doesn't send any money itself.</p>
            <Field label="Amount sent" error={errors.amount_sent}><input className="dd-input" autoFocus inputMode="decimal" value={f.amount_sent} onChange={set("amount_sent")} /></Field>
            <Field label="Date it went out" error={errors.sent_on}><input className="dd-input" type="date" max={today()} value={f.sent_on} onChange={set("sent_on")} /></Field>
            <div className="dd-actions dd-wide"><button type="submit" className="dd-btn dd-btn-primary" disabled={busy}>Mark money sent</button><button type="button" className="dd-link" onClick={() => setForm(null)}>Cancel</button></div>
          </form>
        )}
        {form === "edit" && (
          <form className="dd-form dd-cap-form" onSubmit={(e) => { e.preventDefault(); send({ title: f.title, amount: f.amount, purpose: f.purpose, sheet_url: f.sheet_url, notes: f.notes }); }}>
            <Field label="What it's for" error={errors.title} wide><input className="dd-input" autoFocus value={f.title} onChange={set("title")} /></Field>
            <Field label="Amount asked for" error={errors.amount}><input className="dd-input" inputMode="decimal" value={f.amount} onChange={set("amount")} placeholder="75,000 or 75k" /></Field>
            <Field label="Funding for"><select className="dd-input" value={f.purpose} onChange={set("purpose")}>{(Object.keys(PURPOSE_LABEL) as (keyof typeof PURPOSE_LABEL)[]).map((p) => <option key={p} value={p}>{PURPOSE_LABEL[p]}</option>)}</select></Field>
            <Field label="Link to their request sheet" error={errors.sheet_url} wide><input className="dd-input" type="url" value={f.sheet_url} onChange={set("sheet_url")} placeholder="https://docs.google.com/spreadsheets/…" /></Field>
            <Field label="Notes" wide><textarea className="dd-input" rows={3} value={f.notes} onChange={set("notes")} /></Field>
            <div className="dd-actions dd-wide"><button type="submit" className="dd-btn dd-btn-primary" disabled={busy}>Save</button><button type="button" className="dd-link" onClick={() => setForm(null)}>Cancel</button></div>
          </form>
        )}

        <dl className="dd-cap-facts">
          <div><dt>Asked for</dt><dd>{usd(r.amount) || "No amount given"}</dd></div>
          {r.amount_approved != null && <div><dt>Approved</dt><dd>{usd(r.amount_approved)}{r.decided_by ? ` by ${firstName(r.decided_by)}` : ""}</dd></div>}
          {r.status === "sent" && <div><dt>Sent</dt><dd>{usd(r.amount_sent)} on {r.sent_on ? shortDate(r.sent_on) : ""}{r.sent_by ? `, recorded by ${firstName(r.sent_by)}` : ""}</dd></div>}
          <div><dt>Logged</dt><dd>{ago(r.requested_at)}{r.source === "website" ? ", from the website form" : ` by ${firstName(r.created_by)}`}</dd></div>
          {r.sheet_url && <div><dt>Workbook</dt><dd><a className="dd-link" href={r.sheet_url} target="_blank" rel="noreferrer">Open the request sheet</a></dd></div>}
          {r.notes && <div><dt>Notes</dt><dd className="dd-cap-notes">{r.notes}</dd></div>}
        </dl>

        <section className="dd-cap-emails">
          <h3>Emails with {r.company}</h3>
          {emails === null && <p className="dd-small dd-muted">Loading…</p>}
          {emails && emails.length === 0 && <p className="dd-small dd-muted">No emails linked to {r.company} yet. They show up here once someone with a connected Gmail has them in their inbox.</p>}
          {emails && emails.length > 0 && (
            <ul>
              {emails.map((m) => (
                <li key={`${m.mailbox}/${m.thread_id}`}>
                  <a href={`https://mail.google.com/mail/?authuser=${encodeURIComponent(m.mailbox)}#all/${m.thread_id}`} target="_blank" rel="noreferrer">
                    <span className="dd-cap-email-top"><b>{m.subject || "(no subject)"}</b><span className="dd-small dd-muted">{m.last_at ? ago(m.last_at) : ""}</span></span>
                    {m.gist && <span className="dd-small dd-muted">{m.gist}</span>}
                    {m.owe && <span className={`dd-small ${m.owe_side === "us" ? "dd-late" : "dd-muted"}`}>{m.owe_side === "us" ? "We owe: " : "They owe: "}{m.owe}</span>}
                  </a>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </Panel>
  );
}

function CapitalForm({ deals, seed, onClose, onAdded, onAuth }: {
  deals: Deal[]; seed: CapSeed; onClose: () => void; onAdded: (id: string) => void; onAuth: (clientId?: string) => void;
}) {
  const [f, setF] = useState({ deal_id: seed.deal_id || "", title: seed.title || "", amount: seed.amount == null ? "" : String(seed.amount), purpose: "inventory", sheet_url: "", notes: "" });
  const [errors, setErrors] = useState<FieldErrors>({});
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const clients = deals.filter((d) => !isClosedStage(d.stage)).sort((a, b) => a.company.localeCompare(b.company));
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setErrors({}); setError("");
    try { onAdded((await api<{ request: CapRequest }>("capital", "POST", { ...f, from_thread: seed.from })).request.id); }
    catch (x) { const err = x as ApiError; if (err.status === 401) onAuth(err.data?.clientId); else if (err.data?.errors) setErrors(err.data.errors); else setError(err.data?.error || "That didn't save. Try again."); }
    setBusy(false);
  }
  return (
    <Panel title="New capital request" onClose={onClose}>
      <form className="dd-form" onSubmit={submit}>
        {seed.from && <p className="dd-small dd-muted dd-wide">From an email. Check the amount and what it's for before you log it.</p>}
        <Field label="Client" error={errors.deal_id} wide hint={<small className="dd-muted">Not listed? Add them as a deal first, then log the request.</small>}>
          <select className="dd-input" value={f.deal_id} onChange={set("deal_id")} autoFocus={!seed.deal_id}>
            <option value="">Choose the client…</option>
            {clients.map((d) => <option key={d.id} value={d.id}>{d.company}{d.stage === "live" ? " (live)" : ""}</option>)}
          </select>
        </Field>
        <Field label="What it's for" error={errors.title} wide><input className="dd-input" value={f.title} onChange={set("title")} placeholder="Spring production run, or Nov to Dec payroll" autoFocus={Boolean(seed.deal_id)} /></Field>
        <Field label="Amount asked for" error={errors.amount}><input className="dd-input" inputMode="decimal" value={f.amount} onChange={set("amount")} placeholder="75,000 or 75k" /></Field>
        <Field label="Funding for"><select className="dd-input" value={f.purpose} onChange={set("purpose")}>{(Object.keys(PURPOSE_LABEL) as (keyof typeof PURPOSE_LABEL)[]).map((p) => <option key={p} value={p}>{PURPOSE_LABEL[p]}</option>)}</select></Field>
        <Field label="Link to their request sheet" error={errors.sheet_url} wide><input className="dd-input" type="url" value={f.sheet_url} onChange={set("sheet_url")} placeholder="https://docs.google.com/spreadsheets/… (optional)" /></Field>
        <Field label="Notes" wide><textarea className="dd-input" rows={3} value={f.notes} onChange={set("notes")} placeholder="Optional" /></Field>
        {error && <p className="dd-error dd-wide" role="alert">{error}</p>}
        <div className="dd-actions dd-wide"><button type="submit" className="dd-btn dd-btn-primary" disabled={busy}>{busy ? "Saving…" : "Log request"}</button><button type="button" className="dd-link" onClick={onClose}>Cancel</button></div>
      </form>
    </Panel>
  );
}

// ---- Portfolio: every company Souq has funded, and how it's doing -------------------------------

type Health = "maintain" | "monitor" | "at_risk" | "sunset" | "tbd";
type Access = "yes" | "no" | "na" | null;
type AccessKey = "access_shopify" | "access_qb" | "access_bank" | "access_accountant";
type PortfolioCompany = {
  deal_id: string; company: string; stage: Stage; sector: string | null; health: Health | null; health_note: string | null;
  access: Record<AccessKey, Access>; funded: number; fundings: number; revolver: number; one_time: number;
  first_on: string | null; last_on: string | null; open: number; missing_paperwork: number;
};
type CompanyName = { id: string; company: string; kind: string; stage: string };
const HEALTH_LABEL: Record<Health, string> = { maintain: "Maintain", monitor: "Monitor closely", at_risk: "At risk", sunset: "Sunset", tbd: "To decide" };
/** "Sep 15, 2025": portfolio dates span years, so they always carry one. */
const dayYear = (iso: string) => new Date(`${iso.slice(0, 10)}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const HEALTH_ORDER: Health[] = ["at_risk", "monitor", "tbd", "maintain", "sunset"];
const ACCESS_KEYS: { k: AccessKey; label: string }[] = [
  { k: "access_shopify", label: "Shopify" }, { k: "access_qb", label: "QuickBooks" }, { k: "access_bank", label: "Bank" }, { k: "access_accountant", label: "Accountant" },
];
const ACCESS_NEXT: Record<string, Access> = { null: "yes", yes: "no", no: "na", na: null };
const ACCESS_SAY: Record<string, string> = { yes: "yes", no: "no", na: "not needed", null: "not set" };
const SECTORS = ["Apparel", "B2B", "Construction", "Consumer Goods", "Food", "Medical", "Supplements"];

function Portfolio({ canDecide, onDeal, onFail }: { canDecide: boolean; onDeal: (id: string) => void; onFail: (e: unknown) => void }) {
  const [list, setList] = useState<PortfolioCompany[] | null>(null);
  const [filter, setFilter] = useState<Health | "all" | "none">("all");
  const [open, setOpen] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [adding, setAdding] = useState<null | { company?: string; structure?: "one_time" | "revolver" }>(null);
  const [addingCo, setAddingCo] = useState(false);
  const [toast, setToast] = useState("");
  const [rev, setRev] = useState(0);
  const load = useCallback(async () => { try { setList((await api<{ companies: PortfolioCompany[] }>("capital/portfolio")).companies); setRev((n) => n + 1); } catch (e) { onFail(e); } }, [onFail]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { if (!toast) return; const t = setTimeout(() => setToast(""), 4000); return () => clearTimeout(t); }, [toast]);
  if (!list) return <p className="dd-muted dd-empty">Loading…</p>;

  const total = list.reduce((n, c) => n + c.funded, 0);
  const revolver = list.reduce((n, c) => n + c.revolver, 0);
  const count = (h: Health) => list.filter((c) => c.health === h).length;
  const paperwork = list.reduce((n, c) => n + c.missing_paperwork, 0);
  const shown = list
    .filter((c) => filter === "all" || (filter === "none" ? !c.health : c.health === filter))
    .filter((c) => !q.trim() || `${c.company} ${c.sector || ""} ${c.health_note || ""}`.toLowerCase().includes(q.trim().toLowerCase()))
    .sort((a, b) => HEALTH_ORDER.indexOf(a.health ?? "tbd") - HEALTH_ORDER.indexOf(b.health ?? "tbd") || (b.last_on || "").localeCompare(a.last_on || ""));

  async function save(c: PortfolioCompany, patch: Record<string, unknown>) {
    setList((l) => l && l.map((x) => (x.deal_id === c.deal_id ? { ...x, ...patch, access: { ...x.access, ...Object.fromEntries(Object.entries(patch).filter(([k]) => k.startsWith("access_"))) } } as PortfolioCompany : x)));
    try { await api(`capital/company/${c.deal_id}`, "PATCH", patch); } catch (e) { onFail(e); load(); }
  }

  return (
    <div className="dd-port">
      <div className="dd-port-stats">
        <div><span className="dd-cap-label">Deployed, all time</span><strong>{usd(total)}</strong><span className="dd-small dd-muted">{list.reduce((n, c) => n + c.fundings, 0)} fundings · {list.filter((c) => c.fundings).length} companies</span></div>
        <div><span className="dd-cap-label">Revolving lines</span><strong>{usd(revolver)}</strong><span className="dd-small dd-muted">{usd(total - revolver)} one-time</span></div>
        <div className={count("at_risk") ? "dd-port-warn" : undefined}><span className="dd-cap-label">Watch list</span><strong>{count("at_risk") + count("monitor")}</strong><span className="dd-small dd-muted">{count("at_risk")} at risk · {count("monitor")} monitor</span></div>
        <div><span className="dd-cap-label">Paperwork missing</span><strong>{paperwork}</strong><span className="dd-small dd-muted">fundings without a signed agreement or UCC filing marked</span></div>
      </div>

      <div className="dd-port-tools">
        <div className="dd-port-actions">
          <button type="button" className="dd-btn dd-btn-primary" onClick={() => setAdding({})} disabled={!canDecide} title={canDecide ? undefined : "Recording money sent is for the capital approvers"}>+ Record a funding</button>
          <button type="button" className="dd-btn" onClick={() => setAddingCo(true)}>+ Add company</button>
          <a className="dd-btn" href="/api/admin/capital/export" download>Export to spreadsheet</a>
        </div>
        <input className="dd-input dd-port-search" type="search" placeholder="Search companies" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      <div className="dd-port-chips" role="group" aria-label="Filter by health">
        {(["all", ...HEALTH_ORDER, "none"] as const).map((h) => {
          const n = h === "all" ? list.length : h === "none" ? list.filter((c) => !c.health).length : count(h);
          if (h !== "all" && !n) return null;
          return <button key={h} type="button" aria-pressed={filter === h} onClick={() => setFilter(h)}>{h === "all" ? "All" : h === "none" ? "Not set" : HEALTH_LABEL[h]} <span>{n}</span></button>;
        })}
      </div>
      {toast && <p className="dd-cap-said dd-small" role="status">{toast}</p>}

      <div className="dd-port-list">
        {shown.map((c) => (
          <article key={c.deal_id} className={`dd-port-row${open === c.deal_id ? " dd-port-open" : ""}`}>
            <div className="dd-port-main">
              <button type="button" className="dd-port-name" onClick={() => setOpen(open === c.deal_id ? null : c.deal_id)} aria-expanded={open === c.deal_id}>
                <span className={`dd-port-caret${open === c.deal_id ? " dd-port-caret-open" : ""}`} aria-hidden="true">›</span>
                <Mono name={c.company} />
                <span><strong>{c.company}</strong><span className="dd-small dd-muted">{[c.sector, c.fundings ? `${c.fundings} funding${c.fundings === 1 ? "" : "s"}` : "No fundings yet", c.last_on ? `last ${dayYear(c.last_on)}` : null].filter(Boolean).join(" · ")}</span></span>
              </button>
              <div className="dd-port-money"><strong>{usd(c.funded) || "$0"}</strong>{c.revolver > 0 && <span className="dd-small dd-muted">{c.revolver === c.funded ? "revolver" : `${usd(c.revolver)} revolver`}</span>}</div>
              <div className="dd-port-health">
                <select className={`dd-health dd-health-${c.health || "none"}`} value={c.health || ""} onChange={(e) => save(c, { health: e.target.value || null })} aria-label={`Health of ${c.company}`}>
                  <option value="">Not set</option>
                  {HEALTH_ORDER.map((h) => <option key={h} value={h}>{HEALTH_LABEL[h]}</option>)}
                </select>
                <CellText value={c.health_note} placeholder="Add a note" label={`Note on ${c.company}`} onSave={(v) => save(c, { health_note: v })} />
              </div>
              <div className="dd-port-access" aria-label="Access">
                {ACCESS_KEYS.map(({ k, label }) => {
                  const v = c.access[k];
                  return (
                    <button key={k} type="button" className={`dd-acc dd-acc-${v || "unset"}`} title={`${label}: ${ACCESS_SAY[String(v)]}. Click to change.`} onClick={() => save(c, { [k]: ACCESS_NEXT[String(v)] })}>
                      <span aria-hidden="true">{v === "yes" ? "✓" : v === "no" ? "✕" : v === "na" ? "–" : "?"}</span>{label}
                    </button>
                  );
                })}
              </div>
            </div>
            {c.missing_paperwork > 0 && open !== c.deal_id && <p className="dd-small dd-muted dd-port-flag">Paperwork: {c.missing_paperwork} of {c.fundings} funding{c.fundings === 1 ? "" : "s"} not marked as signed and UCC filed</p>}
            {open === c.deal_id && (
              <Fundings key={`${c.deal_id}-${rev}`} company={c} canDecide={canDecide} onDeal={() => onDeal(c.deal_id)} onFail={onFail} onChanged={load}
                onAdd={(structure) => setAdding({ company: c.company, structure })} onSaveCompany={(patch) => save(c, patch)} onSaid={setToast} />
            )}
          </article>
        ))}
        {shown.length === 0 && <p className="dd-muted dd-empty">No companies match.</p>}
      </div>
      <p className="dd-small dd-muted">Click a company to see and edit its fundings. Changes save as you go, and every change is kept in the company's history.</p>

      {adding && (
        <FundingForm seed={adding} onClose={() => setAdding(null)} onFail={onFail}
          onSaved={(r, again) => { setToast(`Saved: ${r.company} · ${usd(r.amount)} on ${dayYear(r.sent_on)}`); load(); if (!again) setAdding(null); }} />
      )}
      {addingCo && <CompanyForm onClose={() => setAddingCo(false)} onFail={onFail} onSaved={(name, existed) => { setAddingCo(false); setToast(existed ? `${name} was already on the desk: it's in the portfolio now.` : `${name} added.`); load(); }} />}
    </div>
  );
}

/** A text cell like the sheet's: edit, then Enter or click away to save, Escape to undo. */
function CellText({ value, onSave, label, placeholder, className, inputMode, disabled, title }: {
  value: string | null; onSave: (v: string) => Promise<unknown> | void; label: string; placeholder?: string; className?: string;
  inputMode?: "decimal"; disabled?: boolean; title?: string;
}) {
  const [v, setV] = useState(value || "");
  const [state, setState] = useState<"" | "saving" | "saved" | "error">("");
  useEffect(() => setV(value || ""), [value]);
  async function commit() {
    if (v === (value || "")) return;
    setState("saving");
    try { await onSave(v); setState("saved"); setTimeout(() => setState(""), 1500); } catch { setState("error"); setV(value || ""); }
  }
  return (
    <input className={`dd-input dd-cell ${className || ""} ${state ? `dd-cell-${state}` : ""}`} value={v} placeholder={placeholder} aria-label={label}
      inputMode={inputMode} disabled={disabled} title={title} onChange={(e) => setV(e.target.value)} onBlur={commit}
      onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); if (e.key === "Escape") { setV(value || ""); (e.target as HTMLInputElement).blur(); } }} />
  );
}

function Fundings({ company, canDecide, onDeal, onFail, onChanged, onAdd, onSaveCompany, onSaid }: {
  company: PortfolioCompany; canDecide: boolean; onDeal: () => void; onFail: (e: unknown) => void; onChanged: () => void;
  onAdd: (structure?: "one_time" | "revolver") => void; onSaveCompany: (patch: Record<string, unknown>) => void; onSaid: (s: string) => void;
}) {
  const [rows, setRows] = useState<CapRequest[] | null>(null);
  const [errs, setErrs] = useState<Record<string, string>>({});
  const load = useCallback(() => api<{ fundings: CapRequest[] }>(`capital/portfolio/${company.deal_id}`).then((x) => setRows(x.fundings)).catch(onFail), [company.deal_id, onFail]);
  useEffect(() => { load(); }, [load]);
  const locked = canDecide ? undefined : "Changing an amount or date sent is for the capital approvers";

  async function patch(r: CapRequest, p: Record<string, unknown>, instant = false) {
    setErrs((e) => ({ ...e, [r.id]: "" }));
    // Ticks and the type show at once, like a sheet; if the save fails they go back.
    if (instant) setRows((l) => l && l.map((x) => (x.id === r.id ? ({ ...x, ...p } as CapRequest) : x)));
    try {
      const out = await api<{ request: CapRequest }>(`capital/${r.id}`, "PATCH", p);
      setRows((l) => l && l.map((x) => (x.id === r.id ? out.request : x)));
      onChanged();
    } catch (e) {
      const err = e as ApiError;
      setErrs((x) => ({ ...x, [r.id]: Object.values(err.data?.errors || {})[0] as string || err.data?.error || "That didn't save." }));
      if (instant) setRows((l) => l && l.map((x) => (x.id === r.id ? r : x)));
      if (err.status !== 400) onFail(e);
      throw e;
    }
  }
  async function remove(r: CapRequest) {
    if (!window.confirm(`Remove "${r.title}", ${usd(r.amount_sent)} sent ${r.sent_on ? dayYear(r.sent_on) : ""}?\n\nIt's written to ${company.company}'s history first, so there's a record of what it was.`)) return;
    try { await api(`capital/${r.id}`, "DELETE", {}); setRows((l) => l && l.filter((x) => x.id !== r.id)); onSaid(`Removed ${r.title}, ${usd(r.amount_sent)}.`); onChanged(); } catch (e) { onFail(e); }
  }

  return (
    <div className="dd-port-sub">
      <div className="dd-port-company">
        <label><span className="dd-cap-label">Company name</span><CellText value={company.company} label="Company name" onSave={(v) => onSaveCompany({ company: v })} /></label>
        <label><span className="dd-cap-label">Sector</span>
          <select className="dd-input dd-cell" value={company.sector || ""} onChange={(e) => onSaveCompany({ sector: e.target.value })}>
            <option value="">Not set</option>
            {[...new Set([...SECTORS, ...(company.sector ? [company.sector] : [])])].sort().map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
        </label>
        <button type="button" className="dd-link dd-small" onClick={onDeal}>Open the full deal</button>
      </div>

      {!rows ? <p className="dd-small dd-muted">Loading…</p> : (
        <div className="dd-port-tablewrap">
          <table className="dd-port-table">
            <thead><tr><th>Date sent</th><th>Funding</th><th className="dd-num">Amount</th><th>Type</th><th title="Signed agreement on file">Agreement</th><th title="UCC filing done">UCC</th><th>Notes</th><th><span className="dd-sr">Remove</span></th></tr></thead>
            <tbody>
              {rows.map((r) => (
                <Fragment key={r.id}>
                  <tr className={errs[r.id] ? "dd-row-err" : undefined}>
                    <td><input className="dd-input dd-cell dd-cell-date" type="date" max={today()} value={r.sent_on || ""} disabled={!canDecide} title={locked} aria-label="Date sent"
                      onChange={(e) => e.target.value && e.target.value !== r.sent_on && patch(r, { sent_on: e.target.value }).catch(() => {})} /></td>
                    <td><CellText value={r.title} label="Funding name" onSave={(v) => patch(r, { title: v })} /></td>
                    <td className="dd-num"><CellText className="dd-cell-num" value={r.amount_sent == null ? "" : `$${r.amount_sent.toLocaleString("en-US")}`} label="Amount sent" inputMode="decimal" disabled={!canDecide} title={locked}
                      onSave={(v) => patch(r, { amount_sent: v })} /></td>
                    <td><select className="dd-input dd-cell" value={r.structure || "one_time"} aria-label="Type" onChange={(e) => patch(r, { structure: e.target.value }, true).catch(() => {})}>
                      <option value="one_time">One-time</option><option value="revolver">Revolver</option></select></td>
                    <td className="dd-center"><input type="checkbox" className="dd-tick" checked={!!r.agreement} aria-label="Signed agreement on file" onChange={() => patch(r, { agreement: r.agreement ? 0 : 1 }, true).catch(() => {})} /></td>
                    <td className="dd-center"><input type="checkbox" className="dd-tick" checked={!!r.ucc_filed} aria-label="UCC filed" onChange={() => patch(r, { ucc_filed: r.ucc_filed ? 0 : 1 }, true).catch(() => {})} /></td>
                    <td><CellText className="dd-cell-notes" value={(r.notes || "").split("\n").filter((l) => !l.startsWith("Imported from")).join(" · ")} placeholder="Add a note" label="Notes"
                      onSave={(v) => patch(r, { notes: [v, ...(r.notes || "").split("\n").filter((l) => l.startsWith("Imported from"))].filter(Boolean).join("\n") })} /></td>
                    <td><button type="button" className="dd-x" aria-label={`Remove ${r.title}`} title={canDecide ? "Remove this funding" : "Removing a funding is for the capital approvers"} disabled={!canDecide} onClick={() => remove(r)}>✕</button></td>
                  </tr>
                  {errs[r.id] && <tr className="dd-row-errmsg"><td colSpan={8} role="alert">{errs[r.id]}</td></tr>}
                </Fragment>
              ))}
              {rows.length === 0 && <tr><td colSpan={8} className="dd-muted dd-small">No fundings recorded for {company.company} yet.</td></tr>}
            </tbody>
          </table>
        </div>
      )}
      {canDecide && (
        <div className="dd-port-addrow">
          <button type="button" className="dd-link" onClick={() => onAdd("one_time")}>+ Add a funding for {company.company}</button>
          <button type="button" className="dd-link" onClick={() => onAdd("revolver")}>+ Add a revolver draw</button>
        </div>
      )}
    </div>
  );
}

/** Record money that already went out, in one step, the way you'd type a row into the sheet. */
function FundingForm({ seed, onClose, onSaved, onFail }: {
  seed: { company?: string; structure?: "one_time" | "revolver" }; onClose: () => void; onFail: (e: unknown) => void;
  onSaved: (r: { company: string; amount: number; sent_on: string }, again: boolean) => void;
}) {
  const blank = { company: seed.company || "", sent_on: today(), amount: "", structure: seed.structure || "one_time", title: "", agreement: false, ucc_filed: false, notes: "" };
  const [f, setF] = useState(blank);
  const [names, setNames] = useState<CompanyName[]>([]);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [busy, setBusy] = useState(false);
  const [count, setCount] = useState(0);
  const amountRef = useRef<HTMLInputElement>(null);
  useEffect(() => { api<{ companies: CompanyName[] }>("capital/companies").then((x) => setNames(x.companies)).catch(() => {}); }, []);
  const known = names.find((n) => n.company.toLowerCase() === f.company.trim().toLowerCase());
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });

  async function submit(again: boolean) {
    setBusy(true); setErrors({});
    try {
      const out = await api<{ request: CapRequest }>("capital/funding", "POST", { ...f, deal_id: known?.id });
      onSaved({ company: known?.company || f.company.trim(), amount: out.request.amount_sent ?? 0, sent_on: out.request.sent_on || f.sent_on }, again);
      if (again) { setCount((n) => n + 1); setF({ ...blank, company: f.company, structure: f.structure, sent_on: f.sent_on }); setTimeout(() => amountRef.current?.focus(), 0); }
    } catch (e) { const err = e as ApiError; if (err.data?.errors) setErrors(err.data.errors); else onFail(e); }
    setBusy(false);
  }
  return (
    <Panel title="Record a funding" onClose={onClose}>
      <form className="dd-form" onSubmit={(e) => { e.preventDefault(); submit(false); }}>
        <p className="dd-small dd-muted dd-wide">For money that already went out. It goes straight into the portfolio{count ? ` (${count} saved so far)` : ""}. For a new ask that still needs a decision, use New request on the Pipeline.</p>
        <Field label="Company" error={errors.company} wide hint={f.company.trim() && !known ? <small className="dd-muted">New company: it'll be added to the portfolio.</small> : undefined}>
          <input className="dd-input" list="dd-company-names" value={f.company} onChange={set("company")} placeholder="Start typing, like Veiled" autoFocus={!seed.company} autoComplete="off" />
          <datalist id="dd-company-names">{names.map((n) => <option key={n.id} value={n.company} />)}</datalist>
        </Field>
        <Field label="Date sent" error={errors.sent_on}><input className="dd-input" type="date" max={today()} value={f.sent_on} onChange={set("sent_on")} /></Field>
        <Field label="Amount" error={errors.amount}><input ref={amountRef} className="dd-input" inputMode="decimal" value={f.amount} onChange={set("amount")} placeholder="500,000 or 500k" autoFocus={Boolean(seed.company)} /></Field>
        <Field label="Type" wide>
          <div className="dd-seg-toggle" role="group" aria-label="Type">
            <button type="button" aria-pressed={f.structure === "one_time"} onClick={() => setF({ ...f, structure: "one_time" })}>One-time</button>
            <button type="button" aria-pressed={f.structure === "revolver"} onClick={() => setF({ ...f, structure: "revolver" })}>Revolver draw</button>
          </div>
        </Field>
        <Field label="Name (optional)" wide><input className="dd-input" value={f.title} onChange={set("title")} placeholder={f.structure === "revolver" ? "Revolver draw" : f.company ? `${f.company.trim()} II, or what it paid for` : "What it paid for"} /></Field>
        <div className="dd-wide dd-port-ticks">
          <label className="dd-check"><input type="checkbox" checked={f.agreement} onChange={(e) => setF({ ...f, agreement: e.target.checked })} /> Signed agreement on file</label>
          <label className="dd-check"><input type="checkbox" checked={f.ucc_filed} onChange={(e) => setF({ ...f, ucc_filed: e.target.checked })} /> UCC filed</label>
        </div>
        <Field label="Notes" wide><textarea className="dd-input" rows={2} value={f.notes} onChange={set("notes")} placeholder="Optional, like Still owes $5K" /></Field>
        <div className="dd-actions dd-wide">
          <button type="submit" className="dd-btn dd-btn-primary" disabled={busy}>{busy ? "Saving…" : "Save"}</button>
          <button type="button" className="dd-btn" disabled={busy} onClick={() => submit(true)}>Save and add another</button>
          <button type="button" className="dd-link" onClick={onClose}>{count ? "Done" : "Cancel"}</button>
        </div>
      </form>
    </Panel>
  );
}

function CompanyForm({ onClose, onSaved, onFail }: { onClose: () => void; onSaved: (name: string, existed: boolean) => void; onFail: (e: unknown) => void }) {
  const [f, setF] = useState({ company: "", sector: "", health: "maintain", health_note: "" });
  const [errors, setErrors] = useState<FieldErrors>({});
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  async function submit(e: FormEvent) {
    e.preventDefault(); setBusy(true); setErrors({});
    try { const out = await api<{ existed: boolean }>("capital/company", "POST", f); onSaved(f.company.trim(), out.existed); }
    catch (x) { const err = x as ApiError; if (err.data?.errors) setErrors(err.data.errors); else onFail(x); }
    setBusy(false);
  }
  return (
    <Panel title="Add a company" onClose={onClose}>
      <form className="dd-form" onSubmit={submit}>
        <p className="dd-small dd-muted dd-wide">A funded company to track, even before its first funding is recorded here.</p>
        <Field label="Company" error={errors.company} wide><input className="dd-input" value={f.company} onChange={set("company")} autoFocus /></Field>
        <Field label="Sector"><select className="dd-input" value={f.sector} onChange={set("sector")}><option value="">Not set</option>{SECTORS.map((s) => <option key={s}>{s}</option>)}</select></Field>
        <Field label="Health"><select className="dd-input" value={f.health} onChange={set("health")}>{HEALTH_ORDER.map((h) => <option key={h} value={h}>{HEALTH_LABEL[h]}</option>)}</select></Field>
        <Field label="Note" wide><input className="dd-input" value={f.health_note} onChange={set("health_note")} placeholder="Optional, like $8K due" /></Field>
        <div className="dd-actions dd-wide"><button type="submit" className="dd-btn dd-btn-primary" disabled={busy}>{busy ? "Saving…" : "Add company"}</button><button type="button" className="dd-link" onClick={onClose}>Cancel</button></div>
      </form>
    </Panel>
  );
}

// ---- Fill in the blanks: Claude suggests what each deal is missing ------------------------

type TidyField = "owner" | "contact_name" | "contact_email" | "legal_name" | "ask" | "amount" | "next_step" | "due";
const TIDY_LABEL: Record<TidyField, string> = { owner: "Owner", contact_name: "Contact", contact_email: "Contact email", legal_name: "Legal name", ask: "Ask", amount: "Amount", next_step: "Next step", due: "Deadline" };
const TIDY_COUNTED: TidyField[] = ["owner", "contact_name", "contact_email", "ask", "amount", "next_step", "due"];
/** The same rule the server uses: what an open deal is missing. */
const missingOn = (d: Deal): TidyField[] =>
  isClosedStage(d.stage) ? [] : TIDY_COUNTED.filter((f) => (d[f] == null || d[f] === "") && !(f === "due" && d.stage === "live"));
type TidyResult = {
  missing: TidyField[]; problem: string | null;
  suggestions: { field: TidyField; value: string | number; why: string }[];
  folders: { id: string; name: string; url: string; why: string }[];
};
/** Pipeline order with New first; live clients come after the open pipeline. */
const stageRank = (s: Stage) => { const n = ASK_STAGES.indexOf(s); return n < 0 ? ASK_STAGES.length : n; };
const hasFolder = (d: Deal) => /drive\.google\.com\/drive\/(u\/\d+\/)?folders\//.test(d.drive_url || "");

function Tidy({ deals, me, onClose, onSaved, onOpen, onAuth }: {
  deals: Deal[]; me: Me; onClose: () => void; onSaved: (d: Deal) => void; onOpen: (id: string) => void; onAuth: (clientId?: string) => void;
}) {
  // The list is fixed when the screen opens, so rows don't jump about as they're filled in.
  const [rows] = useState(() => deals.filter((d) => missingOn(d).length > 0 || (!isClosedStage(d.stage) && !hasFolder(d)))
    .sort((a, b) => stageRank(a.stage) - stageRank(b.stage) || a.company.localeCompare(b.company)).map((d) => d.id));
  const [got, setGot] = useState<Record<string, TidyResult | "loading" | "failed">>({});
  const [skipped, setSkipped] = useState<Record<string, boolean>>({});
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const stop = useRef(false);
  useEffect(() => () => { stop.current = true; }, []);
  const byId = (id: string) => deals.find((d) => d.id === id);
  const fail = (e: unknown) => { const err = e as ApiError; if (err.status === 401) onAuth(err.data?.clientId); else setError(err.data?.error || "That didn't save. Try again."); };

  const suggest = useCallback(async (id: string) => {
    setGot((all) => ({ ...all, [id]: "loading" }));
    try { const r = await api<TidyResult>(`deals/${id}/suggest`, "POST", {}); setGot((all) => ({ ...all, [id]: r })); }
    catch { setGot((all) => ({ ...all, [id]: "failed" })); }
  }, []);
  async function suggestAll() {
    setRunning(true);
    // Two at a time: quick enough, and gentle on Claude and Drive.
    const queue = rows.filter((id) => !got[id] || got[id] === "failed");
    const worker = async () => { for (let id = queue.shift(); id && !stop.current; id = queue.shift()) await suggest(id); };
    await Promise.all([worker(), worker()]);
    setRunning(false);
  }
  async function accept(d: Deal, patch: Record<string, string | number>, keys: string[]) {
    setError("");
    try {
      const r = await api<{ deal: Deal }>(`deals/${d.id}`, "PATCH", patch);
      onSaved(r.deal);
      setSkipped((all) => ({ ...all, ...Object.fromEntries(keys.map((k) => [`${d.id}:${k}`, true])) }));
    } catch (e) { fail(e); }
  }
  const shown = (v: string | number, f: TidyField) => (f === "amount" && typeof v === "number" ? money(v) : f === "owner" ? firstName(String(v)) : String(v));
  const done = rows.filter((id) => got[id] && got[id] !== "loading").length;

  return (
    <Panel title="Fill in missing details" onClose={onClose}>
      <div className="dd-tidy">
        <p className="dd-muted">
          Claude reads each deal's Asana card, emails, call follow-ups and application, and suggests what's blank. Nothing is saved until you accept it, and it leaves a detail empty when it can't find support for one.
        </p>
        <div className="dd-actions">
          <button type="button" className="dd-btn dd-btn-primary" onClick={suggestAll} disabled={running || done === rows.length}>
            {running ? `Reading… ${done} of ${rows.length}` : done === rows.length && rows.length > 0 ? "All read" : `Suggest for all ${rows.length}`}
          </button>
          {running && <button type="button" className="dd-link" onClick={() => { stop.current = true; setRunning(false); }}>Stop</button>}
        </div>
        {error && <p className="dd-error" role="alert">{error}</p>}
        {rows.length === 0 && <div className="dd-empty"><p>Nothing to fill in.</p><p className="dd-muted">Every open deal has its details and a Drive folder.</p></div>}
        <ul className="dd-tidy-list">
          {rows.map((id) => {
            const d = byId(id);
            if (!d) return null;
            const r = got[id];
            const res = r && typeof r === "object" ? r : null;
            const left = missingOn(d);
            const offers = (res?.suggestions || []).filter((s) => (d[s.field] == null || d[s.field] === "") && !skipped[`${id}:${s.field}`]);
            const folders = !hasFolder(d) ? (res?.folders || []).filter((f) => !skipped[`${id}:folder:${f.id}`]) : [];
            return (
              <li key={id} className="dd-tidy-row">
                <div className="dd-tidy-head">
                  <button type="button" className="dd-link dd-tidy-name" onClick={() => onOpen(id)}>{d.company}</button>
                  <span className="dd-muted dd-small">{STAGE_LABEL[d.stage]}</span>
                  {!r && <button type="button" className="dd-btn" onClick={() => suggest(id)} disabled={running}>Suggest</button>}
                  {r === "loading" && <span className="dd-muted dd-small">Reading…</span>}
                  {r === "failed" && <button type="button" className="dd-btn" onClick={() => suggest(id)}>Try again</button>}
                  {offers.length > 1 && <button type="button" className="dd-btn" onClick={() => accept(d, Object.fromEntries(offers.map((s) => [s.field, s.value])), offers.map((s) => s.field))}>Accept all {offers.length}</button>}
                </div>
                <p className="dd-small dd-muted">
                  {left.length ? `Missing: ${left.map((f) => TIDY_LABEL[f].toLowerCase()).join(", ")}` : "Details complete"}{!hasFolder(d) ? `${left.length ? " · " : ""}${d.drive_url ? "links to one document, not their folder" : "no Drive folder linked"}` : ""}
                </p>
                {res?.problem && <p className="dd-small dd-ask-warn">{res.problem}</p>}
                {offers.map((s) => (
                  <div key={s.field} className="dd-tidy-offer">
                    <span className="dd-tidy-field">{TIDY_LABEL[s.field]}</span>
                    <span className="dd-tidy-value"><strong>{shown(s.value, s.field)}</strong>{s.why && <em className="dd-muted"> from {s.why}</em>}</span>
                    <span className="dd-tidy-acts">
                      <button type="button" className="dd-btn dd-btn-primary" onClick={() => accept(d, { [s.field]: s.value }, [s.field])}>Accept</button>
                      <button type="button" className="dd-link" onClick={() => setSkipped((all) => ({ ...all, [`${id}:${s.field}`]: true }))}>Skip</button>
                    </span>
                  </div>
                ))}
                {folders.map((f) => (
                  <div key={f.id} className="dd-tidy-offer">
                    <span className="dd-tidy-field">Drive folder</span>
                    <span className="dd-tidy-value"><a className="dd-link" href={f.url} target="_blank" rel="noreferrer">{f.name}</a><em className="dd-muted"> {f.why.toLowerCase()}</em></span>
                    <span className="dd-tidy-acts">
                      <button type="button" className="dd-btn dd-btn-primary" onClick={() => accept(d, { drive_url: f.url }, folders.map((x) => `folder:${x.id}`))}>Use this</button>
                      <button type="button" className="dd-link" onClick={() => setSkipped((all) => ({ ...all, [`${id}:folder:${f.id}`]: true }))}>Skip</button>
                    </span>
                  </div>
                ))}
                {res && !res.problem && offers.length === 0 && folders.length === 0 && (left.length > 0 || !hasFolder(d)) && (
                  <p className="dd-small dd-muted">Nothing more Claude can support from what's on file. Open the deal to fill the rest in by hand.</p>
                )}
              </li>
            );
          })}
        </ul>
        <p className="dd-small dd-muted">Signed in as {me.email}. Accepted changes show in each deal's history under your name.</p>
      </div>
    </Panel>
  );
}

// ---- Ask: a chat with Claude, one client at a time --------------------------------------

type AskTurn = { saved?: string; role: "user" | "assistant"; content: string; opened?: { id: string; path: string }[]; skipped?: string[]; failed?: boolean; skill?: { name: string; label: string } | null };
type AskSources = {
  drive: { url: string | null; kind: "folder" | "file" | null; problem: string | null; files: { id: string; path: string; readable: boolean }[]; candidates: { id: string; name: string; url: string }[] };
  asana: string | null; emails: number; notes: number;
};
const ALL = ""; // the "All clients" conversation
const STARTERS_ONE = ["Where does this deal stand, and what's next?", "What documents are still missing?", "Run the due diligence checklist on what's on file.", "Underwrite this deal from their documents.", "What have we promised them, and what have they promised us?"];
// The pipeline in order, so the newest stage sits at the top of the client list.
const ASK_STAGES: Stage[] = ["new", "intro", "documents", "underwriting", "proposal", "closing"];
const STARTERS_ALL = ["What needs attention this week?", "Which clients are waiting on us?", "Who has gone quiet?"];

function Ask({ deals, start, onOpenDeal, onLinked, onFail }: {
  deals: Deal[]; start: string | null; onOpenDeal: (id: string) => void; onLinked: (d: Deal) => void; onFail: (e: unknown) => void;
}) {
  const [client, setClient] = useState<string>(start || ALL);
  const [find, setFind] = useState("");
  // Conversations live in this tab only: switching clients keeps each one, closing the desk clears them all.
  const [talks, setTalks] = useState<Record<string, AskTurn[]>>({});
  const [sources, setSources] = useState<Record<string, AskSources | "loading" | "failed">>({});
  const [text, setText] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const end = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);

  useEffect(() => { if (start) setClient(start); }, [start]);
  const deal = deals.find((d) => d.id === client);
  const turns = talks[client] || [];

  const loadSources = useCallback(async (id: string) => {
    setSources((all) => ({ ...all, [id]: "loading" }));
    try { const got = await api<AskSources>("chat/sources", "POST", { deal_id: id }); setSources((all) => ({ ...all, [id]: got })); }
    catch { setSources((all) => ({ ...all, [id]: "failed" })); }
  }, []);
  useEffect(() => { if (client && !sources[client]) loadSources(client); }, [client, sources, loadSources]);
  useEffect(() => { end.current?.scrollIntoView({ block: "end" }); }, [turns.length, busy]);
  useEffect(() => { box.current?.focus(); }, [client]);

  async function ask(question: string) {
    const q = question.trim();
    if (!q || busy) return;
    const id = client;
    const next = [...(talks[id] || []), { role: "user" as const, content: q }];
    setTalks((all) => ({ ...all, [id]: next }));
    setText(""); setBusy(id);
    const say = (turn: AskTurn) => setTalks((all) => ({ ...all, [id]: [...(all[id] || []), turn] }));
    try {
      const sent = next.filter((t) => !t.failed).map((t) => ({ role: t.role, content: t.content }));
      // Files opened earlier in this conversation stay open, so follow-up questions don't lose them.
      const keep = [...new Set(next.flatMap((t) => (t.opened || []).map((f) => f.id)))];
      // So does one of Souq's skills, once a question has brought it in.
      const skill = [...next].reverse().find((t) => t.skill)?.skill?.name || null;
      const r = await api<{ reply: string; opened: { id: string; path: string }[]; skipped: string[]; skill: AskTurn["skill"] }>("chat", "POST", { deal_id: id || null, messages: sent, keep, skill });
      say({ role: "assistant", content: r.reply, opened: r.opened, skipped: r.skipped, skill: r.skill });
    } catch (e) {
      const err = e as ApiError;
      if (err.status === 401) onFail(e);
      say({ role: "assistant", content: err.data?.error || "That didn't go through. Try again.", failed: true });
    }
    setBusy(null);
  }
  /** Keeps an answer: as a note on the deal, or as a Google Doc in the client's Drive folder. */
  async function keep(n: number, to: "notes" | "drive") {
    const id = client;
    const turn = (talks[id] || [])[n];
    const asked = [...(talks[id] || []).slice(0, n)].reverse().find((t) => t.role === "user")?.content || "";
    const mark = (saved: string) => setTalks((all) => ({ ...all, [id]: (all[id] || []).map((t, i) => (i === n ? { ...t, saved } : t)) }));
    mark("Saving…");
    try {
      const r = await api<{ url?: string; cut?: boolean }>("chat/save", "POST", { deal_id: id, to, text: turn.content, title: asked });
      mark(to === "drive" ? `Saved to their Drive folder|${r.url || ""}` : r.cut ? "Saved to the deal's notes (the first 4,000 characters; save long ones to Drive)" : "Saved to the deal's notes");
    } catch (e) {
      const err = e as ApiError;
      if (err.status === 401) onFail(e);
      mark(err.data?.error || "Couldn't save that. Try again.");
    }
  }
  async function useFolder(c: { url: string }) {
    if (!deal) return;
    try {
      const r = await api<{ deal: Deal }>(`deals/${deal.id}`, "PATCH", { drive_url: c.url });
      onLinked(r.deal); loadSources(deal.id);
    } catch (e) { onFail(e); }
  }

  const match = (d: Deal) => !find.trim() || d.company.toLowerCase().includes(find.trim().toLowerCase());
  const byName = (a: Deal, b: Deal) => a.company.localeCompare(b.company);
  // Open clients run in pipeline order with New on top, and the most recently added first within each stage.
  const newestFirst = (a: Deal, b: Deal) => b.created_at.localeCompare(a.created_at) || byName(a, b);
  const open = deals.filter((d) => isOpen(d) && match(d)).sort((a, b) => ASK_STAGES.indexOf(a.stage) - ASK_STAGES.indexOf(b.stage) || newestFirst(a, b));
  const live = deals.filter((d) => d.stage === "live" && match(d)).sort(byName);
  const shut = deals.filter((d) => isClosedStage(d.stage) && match(d)).sort(byName);
  const pick = (d: Deal) => (
    <li key={d.id}>
      <button type="button" role="tab" aria-selected={client === d.id} onClick={() => setClient(d.id)}>
        <strong>{d.company}</strong>{(isClosedStage(d.stage) || talks[d.id]?.length) ? <span className="dd-muted">{[isClosedStage(d.stage) && STAGE_LABEL[d.stage], talks[d.id]?.length && "in progress"].filter(Boolean).join(" · ")}</span> : null}
      </button>
    </li>
  );
  const src = client ? sources[client] : undefined;
  const got = src && typeof src === "object" ? src : null;
  const canRead = got ? got.drive.files.filter((f) => f.readable).length : 0;

  return (
    <div className="dd-ask">
      <aside className="dd-ask-clients" aria-label="Clients">
        <input className="dd-input" type="search" placeholder="Find a client" value={find} onChange={(e) => setFind(e.target.value)} aria-label="Find a client" />
        <select className="dd-input dd-ask-select" value={client} onChange={(e) => setClient(e.target.value)} aria-label="Client">
          <option value={ALL}>All clients</option>
          {[...open, ...live, ...shut].map((d) => <option key={d.id} value={d.id}>{d.company} ({STAGE_LABEL[d.stage]})</option>)}
        </select>
        <ul role="tablist" aria-orientation="vertical">
          <li><button type="button" role="tab" aria-selected={client === ALL} onClick={() => setClient(ALL)}><strong>All clients</strong><span className="dd-muted">Desk records only</span></button></li>
          {ASK_STAGES.map((stage) => {
            const here = open.filter((d) => d.stage === stage);
            return here.length > 0 && [<li key={`label-${stage}`} className="dd-ask-label">{STAGE_LABEL[stage]}</li>, ...here.map(pick)];
          })}
          {live.length > 0 && <li className="dd-ask-label">Live</li>}
          {live.map(pick)}
          {shut.length > 0 && <li className="dd-ask-label">Parked and rejected</li>}
          {shut.map(pick)}
        </ul>
      </aside>

      <section className="dd-ask-chat" aria-label={deal ? `Ask about ${deal.company}` : "Ask about all clients"}>
        <header className="dd-ask-head">
          <div>
            <h1>{deal ? deal.company : "All clients"}</h1>
            <p className="dd-muted dd-small">
              {deal ? `Claude only looks at ${deal.company} here: their Drive folder, Asana card, emails and desk notes. It brings in Souq's underwriting, due diligence and proposal skills when you ask for that kind of work.` : "Across every client, from the desk's records and email notes. Pick a client to bring in their documents."}
            </p>
          </div>
          {deal && <button type="button" className="dd-btn" onClick={() => onOpenDeal(deal.id)}>Open deal</button>}
        </header>

        {deal && (
          <div className="dd-ask-sources">
            {src === "loading" && <span className="dd-muted dd-small">Checking what's on file…</span>}
            {src === "failed" && <span className="dd-muted dd-small">Couldn't check what's on file. <button type="button" className="dd-link" onClick={() => loadSources(deal.id)}>Try again</button></span>}
            {got && (
              <>
                {got.drive.url
                  ? <a className="dd-src" href={got.drive.url} target="_blank" rel="noreferrer">Drive: {got.drive.problem ? "can't open" : got.drive.kind === "file" ? "1 document" : `${canRead} ${canRead === 1 ? "file" : "files"}`}</a>
                  : <span className="dd-src dd-src-off">Drive: no folder linked</span>}
                {got.asana ? <a className="dd-src" href={got.asana} target="_blank" rel="noreferrer">Asana card</a> : <span className="dd-src dd-src-off">No Asana card</span>}
                <span className={`dd-src${got.emails ? "" : " dd-src-off"}`}>{got.emails} {got.emails === 1 ? "email thread" : "email threads"}</span>
                <span className={`dd-src${got.notes ? "" : " dd-src-off"}`}>{got.notes} {got.notes === 1 ? "note" : "notes"}</span>
                {got.drive.problem && <p className="dd-small dd-ask-warn">{got.drive.problem}</p>}
                {got.drive.kind !== "folder" && got.drive.candidates.length > 0 && (
                  <p className="dd-small dd-ask-warn">
                    {got.drive.url ? "This deal links to one document, so that's all Claude can read. Is this their whole folder? " : "Is one of these their folder? "}{got.drive.candidates.map((c) => (
                      <span key={c.id} className="dd-ask-cand"><a className="dd-link" href={c.url} target="_blank" rel="noreferrer">{c.name}</a> <button type="button" className="dd-btn" onClick={() => useFolder(c)}>Use this</button></span>
                    ))}
                  </p>
                )}
                {!got.drive.url && got.drive.candidates.length === 0 && <p className="dd-small dd-ask-warn">No folder with their name in the Souq Clients drive. Paste their folder link into "Drive link" on the deal and Claude can read it.</p>}
              </>
            )}
          </div>
        )}

        <div className="dd-ask-log" aria-live="polite">
          {turns.length === 0 && (
            <div className="dd-ask-start">
              <p className="dd-muted">{deal ? `Ask anything about ${deal.company}.` : "Ask anything across the desk."}</p>
              <div>{(deal ? STARTERS_ONE : STARTERS_ALL).map((q) => <button key={q} type="button" className="dd-btn" onClick={() => ask(q)} disabled={Boolean(busy)}>{q}</button>)}</div>
            </div>
          )}
          {turns.map((t, n) => (
            <div key={n} className={`dd-turn dd-turn-${t.role}${t.failed ? " dd-turn-failed" : ""}`}>
              <p>{t.content}</p>
              {t.skill && <p className="dd-small dd-muted">Used Souq's {t.skill.label.toLowerCase()} skill</p>}
              {t.opened && t.opened.length > 0 && <p className="dd-small dd-muted">Read: {t.opened.map((f) => f.path).join(", ")}</p>}
              {t.skipped && t.skipped.length > 0 && <p className="dd-small dd-ask-warn">Not read: {t.skipped.join("; ")}</p>}
              {deal && t.role === "assistant" && !t.failed && (
                <p className="dd-small dd-turn-keep">
                  {t.saved
                    ? <span className="dd-muted" role="status">{t.saved.split("|")[0]}{t.saved.split("|")[1] && <> · <a className="dd-link" href={t.saved.split("|")[1]} target="_blank" rel="noreferrer">Open it</a></>}</span>
                    : <>
                        <button type="button" className="dd-link" onClick={() => keep(n, "notes")}>Save to deal notes</button>
                        {got?.drive.kind === "folder" && !got.drive.problem && <button type="button" className="dd-link" onClick={() => keep(n, "drive")}>Save to their Drive folder</button>}
                      </>}
                </p>
              )}
            </div>
          ))}
          {busy === client && <div className="dd-turn dd-turn-assistant dd-turn-wait"><p className="dd-muted">{deal ? "Reading their file…" : "Thinking…"}</p></div>}
          <div ref={end} />
        </div>

        <form className="dd-ask-form" onSubmit={(e) => { e.preventDefault(); ask(text); }}>
          <textarea
            ref={box} className="dd-input" rows={2} value={text} placeholder={deal ? `Ask about ${deal.company}` : "Ask about all clients"} aria-label="Your question"
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); ask(text); } }}
          />
          <button type="submit" className="dd-btn dd-btn-primary" disabled={!text.trim() || Boolean(busy)}>{busy ? "Asking…" : "Ask"}</button>
        </form>
        <p className="dd-small dd-muted dd-ask-foot">Claude can read here but can't send or change anything. Conversations clear when you close the desk, so save the answers you want to keep.{turns.length > 0 && <> <button type="button" className="dd-link" onClick={() => setTalks((all) => ({ ...all, [client]: [] }))} disabled={Boolean(busy)}>Start over</button></>}</p>
      </section>
    </div>
  );
}

// ---- The board: one column per stage, like the Asana pipeline -----------------------

const boardOrder = (a: Deal, b: Deal) =>
  (a.ball === b.ball ? 0 : a.ball === "souq" ? -1 : 1) ||
  (a.due && b.due ? a.due.localeCompare(b.due) : a.due ? -1 : b.due ? 1 : b.updated_at.localeCompare(a.updated_at));

function Board({ deals, onOpen, onMove, onFlip, onAdd }: { deals: Deal[]; onOpen: (id: string) => void; onMove: (d: Deal, to: Stage) => void; onFlip: (d: Deal) => void; onAdd: (stage: Stage) => void }) {
  const [over, setOver] = useState<Stage | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  // Parked and Rejected start folded away so the live pipeline is what you read first.
  const [unfolded, setUnfolded] = useState<Partial<Record<Stage, boolean>>>({});

  const drop = (to: Stage) => {
    const d = deals.find((x) => x.id === dragging);
    setOver(null);
    setDragging(null);
    if (d && d.stage !== to) onMove(d, to);
  };

  return (
    <div className="dd-board" role="list" aria-label="Deals by stage">
      {STAGES.map((stage) => {
        const list = deals.filter((d) => d.stage === stage).sort(boardOrder);
        const folded = isClosedStage(stage) && !unfolded[stage];
        // Asana has no Signing column until a deal reaches it, so it only shows when it's in use (or while dragging).
        if (stage === "closing" && !list.length && !dragging) return null;
        const dropProps = {
          onDragOver: (e: { preventDefault(): void }) => { if (dragging) { e.preventDefault(); setOver(stage); } },
          onDragLeave: () => setOver((o) => (o === stage ? null : o)),
          onDrop: (e: { preventDefault(): void }) => { e.preventDefault(); drop(stage); },
        };
        if (folded) {
          return (
            <button key={stage} type="button" role="listitem" className={over === stage ? "dd-col dd-col-folded dd-col-over" : "dd-col dd-col-folded"} onClick={() => setUnfolded({ ...unfolded, [stage]: true })} title={`Show ${STAGE_LABEL[stage]}`} {...dropProps}>
              <span className="dd-col-n">{list.length}</span>
              <span className="dd-col-name">{STAGE_LABEL[stage]}</span>
            </button>
          );
        }
        return (
          <section key={stage} role="listitem" className={`dd-col${over === stage ? " dd-col-over" : ""}${isClosedStage(stage) || stage === "live" ? " dd-col-quiet" : ""}`} {...dropProps}>
            <header className="dd-col-head">
              <h2>{STAGE_LABEL[stage]}</h2>
              <span className="dd-col-n">{list.length}</span>
              {total(list) > 0 && <span className="dd-muted">{money(total(list))}</span>}
              {isClosedStage(stage) && <button type="button" className="dd-link" onClick={() => setUnfolded({ ...unfolded, [stage]: false })}>Hide</button>}
            </header>
            {list.length === 0 && <p className="dd-col-empty">{dragging ? "Drop here" : "Nothing here"}</p>}
            {list.map((d) => (
              <article
                key={d.id} className={`dd-bcard${isOpen(d) && d.ball === "souq" ? " dd-bcard-ours" : ""}${dragging === d.id ? " dd-bcard-drag" : ""}`}
                draggable onDragStart={(e) => { e.dataTransfer.setData("text/plain", d.id); e.dataTransfer.effectAllowed = "move"; setDragging(d.id); }}
                onDragEnd={() => { setDragging(null); setOver(null); }} onClick={() => onOpen(d.id)}
              >
                <h3><button type="button" className="dd-open" onClick={(e) => { e.stopPropagation(); onOpen(d.id); }}>{d.company}</button></h3>
                {(d.contact_name || d.kind !== "other") && <p className="dd-bcard-sub">{[d.contact_name, d.kind !== "other" && KIND_LABEL[d.kind]].filter(Boolean).join(" · ")}</p>}
                {(d.amount != null || d.ask) && <p className="dd-bcard-ask">{[money(d.amount), d.ask].filter(Boolean).join(" ")}</p>}
                {d.next_step && <p className="dd-bcard-next"><span className="dd-muted">Next:</span> {d.next_step}</p>}
                <footer>
                  {isOpen(d) && (
                    <button
                      type="button" className={`dd-ball dd-ball-${d.ball}`} title={d.ball === "souq" ? "Click once we've replied" : "Click when they've come back to us"}
                      onClick={(e) => { e.stopPropagation(); onFlip(d); }}
                    >
                      {d.ball === "souq" ? "We owe a reply" : "Waiting on them"}
                    </button>
                  )}
                  {d.due && <span className={isOverdue(d) ? "dd-late" : "dd-muted"}>{dueWords(d)}</span>}
                  <span className="dd-bcard-owner">
                    {(d.todos ?? 0) > 0 && <span className={`dd-bcount${d.todo_due && d.todo_due < today() ? " dd-late" : ""}`} title={`${d.todos} open to-do${d.todos === 1 ? "" : "s"}${d.todo_due ? `, next due ${shortDate(d.todo_due)}` : ""}`}>☐ {d.todos}</span>}
                    {(d.comments ?? 0) > 0 && <span className="dd-bcount" title={`${d.comments} comment${d.comments === 1 ? "" : "s"}`}>💬 {d.comments}</span>}
                    <Avatar email={d.owner} />
                  </span>
                </footer>
              </article>
            ))}
            {!isClosedStage(stage) && <button type="button" className="dd-col-add" onClick={() => onAdd(stage)}>+ Add a deal</button>}
          </section>
        );
      })}
    </div>
  );
}

// ---- The desk --------------------------------------------------------------------

type View = "board" | "today" | "all" | "inbox" | "ask" | "capital";
type Undo = { id: string; patch: Patch };

function Desk({ me, onSignedOut, theme, onTheme }: { me: Me; onSignedOut: () => void; theme: Theme; onTheme: () => void }) {
  const [deals, setDeals] = useState<Deal[] | null>(null);
  const [error, setError] = useState("");
  const [view, setView] = useState<View>("board");
  const [askAbout, setAskAbout] = useState<string | null>(null);
  const [tidying, setTidying] = useState(false);
  const [filter, setFilter] = useState<Filter>("open");
  const [sort, setSort] = useState<Sort>("due");
  const [mine, setMine] = useState(false);
  const [q, setQ] = useState("");
  const [openId, setOpenId] = useState<string | null>(() => new URLSearchParams(window.location.search).get("deal"));
  const [draftFor, setDraftFor] = useState<string | null>(null);
  const [adding, setAdding] = useState<false | { kind?: Kind; stage?: Stage }>(false);
  const [boardKind, setBoardKind] = useState<Kind | "all">("all");
  const [notice, setNotice] = useState("");
  const [undo, setUndo] = useState<Undo | null>(null);
  const [pulling, setPulling] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const menu = useRef<HTMLDetailsElement>(null);

  const fail = useCallback((e: unknown) => {
    const err = e as ApiError;
    if (err.status === 401) onSignedOut();
    else setError(err.message);
  }, [onSignedOut]);

  const load = useCallback(async () => {
    try {
      setDeals((await api<{ deals: Deal[] }>("deals")).deals);
      setError("");
    } catch (e) { fail(e); }
  }, [fail]);
  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => { setNotice(""); setUndo(null); }, 8000);
    return () => clearTimeout(t);
  }, [notice]);

  // The open deal is in the address, so a deal can be shared as a link.
  useEffect(() => {
    const u = new URL(window.location.href);
    openId ? u.searchParams.set("deal", openId) : u.searchParams.delete("deal");
    window.history.replaceState(null, "", u);
  }, [openId]);

  // "/" jumps to search, "n" starts a new deal.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (openId || adding || typing(e.target) || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "/") { e.preventDefault(); setView((v) => (v === "today" ? "board" : v)); setTimeout(() => search.current?.focus(), 0); }
      if (e.key === "n") { e.preventDefault(); setAdding({}); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [openId, adding]);

  const scoped = useMemo(() => (deals || []).filter((d) => !mine || d.owner === me.email), [deals, mine, me.email]);
  const counts = useMemo(() => {
    const c: Record<string, number> = { all: scoped.length, open: 0, needs: 0, waiting: 0 };
    for (const s of STAGES) c[s] = 0;
    for (const d of scoped) {
      c[d.stage]++;
      if (isOpen(d)) { c.open++; d.ball === "souq" ? c.needs++ : c.waiting++; }
    }
    return c;
  }, [scoped]);

  const shown = useMemo(() => {
    const term = q.trim().toLowerCase();
    return sortDeals(
      scoped
        .filter((d) =>
          filter === "all" ? true
          : filter === "open" ? isOpen(d)
          : filter === "needs" ? isOpen(d) && d.ball === "souq"
          : filter === "waiting" ? isOpen(d) && d.ball === "them"
          : d.stage === filter)
        .filter((d) => !term || [d.company, d.legal_name, d.contact_name, d.contact_email, d.ask, d.next_step].some((v) => v?.toLowerCase().includes(term))),
      sort,
    );
  }, [scoped, filter, q, sort]);

  const put = useCallback((d: Deal) => setDeals((all) => (all || []).map((x) => (x.id === d.id ? d : x))), []);

  /** A quick change made straight from the list or the board, with a few seconds to undo a slip. */
  async function change(d: Deal, patch: Patch, said: string, isUndo = false) {
    put({ ...d, ...patch } as Deal);
    try {
      const r = await api<{ deal: Deal; asana: string; docs?: string | null }>(`deals/${d.id}`, "PATCH", patch);
      put(r.deal);
      said += r.docs ? (DOCS_SAID[r.docs] || "").replace(/^ /, ". ").replace(/\.$/, "") : "";
      setUndo(isUndo ? null : { id: d.id, patch: Object.fromEntries(Object.keys(patch).map((k) => [k, d[k as keyof Deal]])) as Patch });
      setNotice(`${d.company}: ${isUndo ? "put back" : said}.${r.asana === "failed" ? " The Asana card didn't update." : ""}`);
    } catch (e) { put(d); fail(e); }
  }
  /** Hands the move to the other side. */
  const flip = (d: Deal) =>
    change(d, { ball: d.ball === "souq" ? "them" : "souq" }, d.ball === "souq" ? "marked as replied, now waiting on them" : "back with us, needs a reply");
  /** Moves a deal to another column. */
  function move(d: Deal, to: Stage) {
    // While Asana is in use, moving a card to "Documents requested" emails the founder their upload link.
    if (to === "documents" && asksForDocs(d) && !window.confirm(`Moving ${d.company} to Documents requested emails the founder their document upload link. Send it now?`)) return;
    change(d, { stage: to }, `moved to ${STAGE_LABEL[to]}`);
  }
  function undoLast() {
    const u = undo;
    const d = u && (deals || []).find((x) => x.id === u.id);
    setUndo(null);
    if (u && d) change(d, u.patch, "", true);
  }

  // The desk keeps itself in line with the Asana board: once when it opens, and from the More menu.
  const syncAsana = useCallback(async (quiet: boolean) => {
    if (!quiet) setPulling(true);
    try {
      const { added, updated } = await api<{ added: number; updated: number }>("import-asana", "POST", {});
      if (added || updated) {
        await load();
        setUndo(null);
        setNotice(`In line with Asana: ${[added && `${added} added`, updated && `${updated} updated`].filter(Boolean).join(", ")}.`);
      } else if (!quiet) { setUndo(null); setNotice("Already in line with Asana."); }
    } catch (e) { if (!quiet) fail(e); }
    if (!quiet) setPulling(false);
  }, [load, fail]);
  const synced = useRef(false);
  useEffect(() => {
    if (synced.current) return;
    synced.current = true;
    syncAsana(true);
  }, [syncAsana]);
  const pull = () => syncAsana(false);

  // Email. Each person's mailbox is checked when they open the desk and on demand.
  const [mail, setMail] = useState<MailStatus>(me.mail || NO_MAIL);
  const [checking, setChecking] = useState(false);
  const [seed, setSeed] = useState<Seed | null>(null);
  const [mailProblem, setMailProblem] = useState("");
  const checkMail = useCallback(async (quiet: boolean) => {
    if (!quiet) setChecking(true);
    try {
      let queued = 0, linked = 0, moved = 0, waitingOn = 0;
      // A long backlog comes in batches; a few rounds catches most of it.
      for (let round = 0; round < 6; round++) {
        const r = await api<{ queued: number; linked: number; moved: number; more: boolean; mail: MailStatus }>("gmail/sync", "POST", {});
        queued += r.queued; linked += r.linked; moved += r.moved;
        setMail(r.mail);
        waitingOn = r.mail.inbox;
        if (!r.more) break;
      }
      if (linked || moved) await load();
      const said = [queued > 0 && waitingOn > 0 && `${waitingOn} waiting on your reply`, linked && `${linked} linked to deals`, moved && `${moved} ${moved === 1 ? "deal" : "deals"} updated`].filter(Boolean).join(", ");
      if (said || !quiet) { setUndo(null); setNotice(said ? `Email checked: ${said}.` : "Email checked. Nothing new."); }
    } catch (e) {
      const err = e as ApiError;
      if (err.data?.connect) setMail((m) => ({ ...m, connected: false, reconnect: true }));
      if (!quiet || err.data?.connect) fail(e);
    }
    if (!quiet) setChecking(false);
  }, [load, fail]);
  const refreshMail = useCallback(async () => {
    try { setMail((await api<Me>("me")).mail || NO_MAIL); } catch { /* the badge can wait */ }
  }, []);
  async function disconnectMail() {
    if (!window.confirm("Disconnect your Gmail? Your emails come off the desk, including the ones linked to deals. The deals themselves stay.")) return;
    try { setMail((await api<{ mail: MailStatus }>("gmail/disconnect", "POST", {})).mail); setUndo(null); setNotice("Gmail disconnected."); } catch (e) { fail(e); }
  }
  // Back from Google's consent screen: say how it went, then check the mailbox straight away.
  const mailChecked = useRef(false);
  useEffect(() => {
    if (mailChecked.current) return;
    mailChecked.current = true;
    const u = new URL(window.location.href);
    const result = u.searchParams.get("mail");
    if (result) {
      u.searchParams.delete("mail");
      window.history.replaceState(null, "", u);
      setView("inbox");
      const said: Record<string, string> = {
        connected: "Gmail connected. Checking your inbox now…",
        cancelled: "Gmail wasn't connected: the Google screen was closed before finishing.",
        "wrong-account": `That was a different Google account. Connect the one you're signed in with here (${me.email}).`,
        setup: "Email isn't switched on for this site yet.",
        failed: "Gmail didn't connect. Try again, and if it keeps failing the reason is in the site's logs.",
      };
      result === "connected" ? setNotice(said.connected) : setMailProblem(said[result] || said.failed);
      if (result === "connected") { refreshMail().then(() => checkMail(false)); return; }
    }
    if (me.mail?.connected) checkMail(true);
    // New calls are read every hour in the background; opening the desk also asks, quietly.
    if (me.calls) api("calls/sync", "POST", {}).catch(() => {});
  }, [me, checkMail, refreshMail]);

  async function signOut() {
    await api("logout", "POST", {}).catch(() => {});
    onSignedOut();
  }
  const closeMenu = () => menu.current?.removeAttribute("open");
  useEffect(() => {
    const away = (e: MouseEvent) => { if (menu.current?.open && !menu.current.contains(e.target as Node)) closeMenu(); };
    window.addEventListener("mousedown", away);
    return () => window.removeEventListener("mousedown", away);
  }, []);

  const chip = (key: Filter, label: string) => (
    <button key={key} type="button" className="dd-src" aria-pressed={filter === key} onClick={() => setFilter(key)}>
      <span className="dd-chip-n">{counts[key] ?? 0}</span>{label}
    </button>
  );
  const shownIds = shown.map((d) => d.id);
  const boardDeals = useMemo(() => {
    const term = q.trim().toLowerCase();
    // Funding deals live on the Capital tab; the Board is for everything else.
    return scoped.filter((d) => d.kind !== "capital").filter((d) => !term || [d.company, d.legal_name, d.contact_name, d.contact_email, d.ask, d.next_step].some((v) => v?.toLowerCase().includes(term)));
  }, [scoped, q]);
  const boardIds = useMemo(() => STAGES.flatMap((st) => boardDeals.filter((d) => d.stage === st).sort(boardOrder).map((d) => d.id)), [boardDeals]);
  const openDeal = (id: string, draft = false) => { setDraftFor(draft ? id : null); setOpenId(id); };
  // A funding deal lives on the Capital tab, not the Board: opened from a link (or the Board), show it over Capital.
  useEffect(() => {
    const d = openId && deals?.find((x) => x.id === openId);
    if (d && d.kind === "capital" && view === "board") setView("capital");
  }, [openId, deals, view]);

  return (
    <div className="dd" data-theme={theme}>
      <header className="dd-top">
        <div className="dd-brand">
          <SouqLogo variant={theme === "dark" ? "white" : "black"} className="dd-logo" /><span>Deal Desk</span>
          <nav className="dd-tabs" aria-label="Views">
            <button type="button" aria-pressed={view === "board"} onClick={() => setView("board")}>Board</button>
            <button type="button" aria-pressed={view === "today"} onClick={() => setView("today")}>Today</button>
            <button type="button" aria-pressed={view === "all"} onClick={() => setView("all")}>List</button>
            <button type="button" aria-pressed={view === "inbox"} onClick={() => setView("inbox")}>Inbox{mail.connected && mail.inbox > 0 && <span className="dd-badge">{mail.inbox}</span>}</button>
            <button type="button" aria-pressed={view === "capital"} onClick={() => setView("capital")}>Capital</button>
            <button type="button" aria-pressed={view === "ask"} onClick={() => setView("ask")}>Ask</button>
          </nav>
        </div>
        <div className="dd-user">
          <label className="dd-check"><input type="checkbox" checked={mine} onChange={(e) => setMine(e.target.checked)} />Mine only</label>
          <button type="button" className="dd-btn dd-btn-primary" onClick={() => setAdding({})}>Add deal</button>
          <details className="dd-menu" ref={menu}>
            <summary className="dd-btn dd-btn-quiet" aria-label="More options">More</summary>
            <div className="dd-menu-list">
              <button type="button" onClick={async () => { closeMenu(); setUndo(null); setNotice((await copyText(agendaText(scoped))) ? "Deal review rundown copied. Paste it anywhere." : "Couldn't copy. Try again."); }}>
                Copy deal review rundown<small>Overdue, needs reply, waiting, as text</small>
              </button>
              <button type="button" onClick={() => { closeMenu(); downloadCsv(view === "all" ? shown : scoped); }}>
                Download as a spreadsheet<small>{view === "all" ? "The deals listed now" : "Every deal on the desk"}</small>
              </button>
              <button type="button" onClick={() => { closeMenu(); setTidying(true); }}>
                Fill in missing details<small>Claude suggests owners, next steps, amounts and folders</small>
              </button>
              <button type="button" disabled={pulling} onClick={() => { closeMenu(); pull(); }}>
                {pulling ? "Checking Asana…" : "Sync with Asana"}<small>Match the Asana board: columns, waiting on, owners</small>
              </button>
              {mail.connected && (
                <button type="button" onClick={() => { closeMenu(); disconnectMail(); }}>
                  Disconnect Gmail<small>Takes your emails off the desk</small>
                </button>
              )}
              <button type="button" onClick={() => { closeMenu(); onTheme(); }}>
                {theme === "dark" ? "Switch to light" : "Switch to dark"}<small>Remembered on this device</small>
              </button>
              <button type="button" onClick={() => { closeMenu(); signOut(); }}>
                Sign out<small>{me.email}</small>
              </button>
            </div>
          </details>
        </div>
      </header>

      <main className="dd-main">
        {notice && (
          <p className="dd-notice" role="status">
            {notice} {undo && <button type="button" className="dd-link" onClick={undoLast}>Undo</button>}
          </p>
        )}
        {error && <p className="dd-alert" role="alert">{error} <button type="button" className="dd-link" onClick={load}>Reload</button></p>}
        {mailProblem && <p className="dd-alert" role="alert">{mailProblem} <button type="button" className="dd-link" onClick={() => setMailProblem("")}>Dismiss</button></p>}
        {deals === null && !error && <p className="dd-muted dd-empty">Loading deals…</p>}

        {deals && view === "board" && (
          <>
            <div className="dd-bar">
              <input ref={search} className="dd-input dd-search" type="search" placeholder="Search deals (press /)" aria-label="Search deals" value={q} onChange={(e) => setQ(e.target.value)} />
              <span className="dd-bar-space" />
              <span className="dd-count dd-muted">
                {counts.open} open{total(scoped.filter(isOpen)) > 0 && <> · <strong>{money(total(scoped.filter(isOpen)))}</strong></>} · {counts.needs} need a reply
              </span>
            </div>
            <div className="dd-kinds" role="group" aria-label="Show">
              {(["all", "accelerator", "3pl", "services", "other"] as const).map((k) => {
                const n = k === "all" ? boardDeals.length : boardDeals.filter((d) => d.kind === k).length;
                if (k !== "all" && !n) return null;
                return <button key={k} type="button" aria-pressed={boardKind === k} onClick={() => setBoardKind(k)}>{k === "all" ? "All" : KIND_LABEL[k]} <span>{n}</span></button>;
              })}
            </div>
            <Board deals={boardKind === "all" ? boardDeals : boardDeals.filter((d) => d.kind === boardKind)} onOpen={(id) => openDeal(id)} onMove={move} onFlip={flip}
              onAdd={(stage) => setAdding({ stage, kind: boardKind === "all" ? "accelerator" : boardKind })} />
            <p className="dd-hint dd-muted">Funding deals are on the Capital tab. Drag a card to another column to move it. The coral edge means we owe a reply; ☐ is open to-dos and 💬 is comments. Click a card for everything about the deal.</p>
          </>
        )}

        {deals && view === "capital" && (
          <Capital me={me} deals={deals} onDeal={put} onOpenDeal={(id) => openDeal(id)} onAsk={(id) => { setAskAbout(id); setView("ask"); }} onAuth={onSignedOut} />
        )}

        {deals && view === "ask" && (
          <Ask deals={deals} start={askAbout} onOpenDeal={(id) => openDeal(id)} onLinked={put} onFail={fail} />
        )}

        {deals && view === "inbox" && (
          <Inbox
            mail={mail} deals={deals} checking={checking} onCheck={() => checkMail(false)} onFail={fail}
            onAdd={(sd) => { setSeed(sd); setAdding({}); }}
            onChanged={(opened) => { refreshMail(); if (opened) openDeal(opened); }}
          />
        )}

        {deals && view === "today" && (
          <Today
            deals={scoped} me={me} mine={mine} onOpen={(id) => openDeal(id)} onFlip={flip} onDraft={(id) => openDeal(id, true)}
            onAdd={() => setAdding({})} onSee={(f) => { setFilter(f); setView("all"); }}
            brief={<><Yours onOpen={(id) => openDeal(id)} stamp={deals.map((d) => d.updated_at).sort().pop() || ""} />{(() => {
              const thin = scoped.filter((d) => missingOn(d).length > 0).length;
              return thin > 0 && (
                <p className="dd-tidy-nudge">
                  <span>{thin} {thin === 1 ? "deal is" : "deals are"} missing details like an owner, a next step or an amount.</span>
                  <button type="button" className="dd-btn" onClick={() => setTidying(true)}>Fill them in with Claude</button>
                </p>
              );
            })()}<Brief stamp={`${mail.synced_at}|${mail.inbox}|${deals.map((d) => d.updated_at).sort().pop() || ""}`} onOpen={(id) => openDeal(id)} onDraft={(id) => openDeal(id, true)} onInbox={() => setView("inbox")} onFail={fail} /></>}
          />
        )}

        {deals && view === "all" && (
          <>
            <div className="dd-chips" role="group" aria-label="Filter deals">
              {chip("open", "Open")}{chip("needs", "Needs reply")}{chip("waiting", "Waiting on them")}
              <span className="dd-chip-gap" aria-hidden />
              {STAGES.map((s) => chip(s, STAGE_LABEL[s]))}{chip("all", "All")}
            </div>
            <div className="dd-bar">
              <input ref={search} className="dd-input dd-search" type="search" placeholder="Search deals (press /)" aria-label="Search deals" value={q} onChange={(e) => setQ(e.target.value)} />
              <select className="dd-input dd-sort" aria-label="Sort deals" value={sort} onChange={(e) => setSort(e.target.value as Sort)}>
                {(Object.keys(SORTS) as Sort[]).map((s) => <option key={s} value={s}>{SORTS[s]}</option>)}
              </select>
              <span className="dd-bar-space" />
              {shown.length > 0 && (
                <span className="dd-count dd-muted">
                  {shown.length} {shown.length === 1 ? "deal" : "deals"}{total(shown) > 0 && <> · <strong>{money(total(shown))}</strong></>}
                </span>
              )}
            </div>

            {deals.length === 0 && (
              <div className="dd-empty">
                <p>No deals on the desk yet.</p>
                <p className="dd-muted">Add the first one, or pull the open cards in from Asana.</p>
                <p className="dd-empty-actions">
                  <button type="button" className="dd-btn dd-btn-primary" onClick={() => setAdding({})}>Add deal</button>
                  <button type="button" className="dd-btn" onClick={pull} disabled={pulling}>{pulling ? "Checking Asana…" : "Sync with Asana"}</button>
                </p>
              </div>
            )}
            {deals.length > 0 && shown.length === 0 && (
              <p className="dd-muted dd-empty">No deals match this view. <button type="button" className="dd-link" onClick={() => { setFilter("all"); setQ(""); setMine(false); }}>Show all deals</button></p>
            )}

            {shown.length > 0 && (
              <>
                <div className="dd-table">
                  <div className="dd-row dd-head" aria-hidden="true">
                    <span>Company</span><span className="dd-num">Amount</span><span>Stage</span><span>Whose move</span><span>Deadline</span><span>Owner</span><span>Next step</span>
                  </div>
                  {shown.map((d) => (
                    <div key={d.id} className="dd-row dd-deal" onClick={() => openDeal(d.id)}>
                      <span className="dd-co">
                        <button type="button" className="dd-open" onClick={(e) => { e.stopPropagation(); openDeal(d.id); }}>{d.company}</button>
                        <small>{[d.ask, KIND_LABEL[d.kind], isQuiet(d) && `quiet for ${span(daysSince(d.updated_at))}`].filter(Boolean).join(" · ")}</small>
                      </span>
                      <span className="dd-num" data-label="Amount">{d.amount != null ? money(d.amount) : <span className="dd-muted">n/a</span>}</span>
                      <span><Progress stage={d.stage} /></span>
                      <span data-label="Whose move">
                        {isOpen(d) ? (
                          <button
                            type="button" className={`dd-ball dd-ball-${d.ball}`}
                            title={d.ball === "souq" ? "Click once we've replied" : "Click when they've come back to us"}
                            onClick={(e) => { e.stopPropagation(); flip(d); }}
                          >
                            {d.ball === "souq" ? "Needs reply" : "Waiting on them"}
                          </button>
                        ) : <span className="dd-muted">n/a</span>}
                      </span>
                      <span data-label={d.stage === "passed" ? "Revisit" : "Deadline"} className={isOverdue(d) ? "dd-late" : undefined}>{d.due ? dueWords(d) : <span className="dd-muted">None</span>}</span>
                      <span data-label="Owner" className="dd-owner"><Avatar email={d.owner} />{firstName(d.owner)}</span>
                      <span data-label="Next step" className="dd-next">{d.next_step || <span className="dd-muted">Not set</span>}</span>
                    </div>
                  ))}
                </div>
                <p className="dd-hint dd-muted">Click a deal to open it. Click "Needs reply" or "Waiting on them" to hand the move to the other side.</p>
              </>
            )}
          </>
        )}
      </main>

      {openId && (
        <DealPanel
          key={openId} id={openId} me={me} ids={view === "all" ? shownIds : view === "board" ? boardIds : []} autoDraft={draftFor === openId} mailOn={mail.connected}
          onGo={(id) => { openDeal(id); load(); }} onClose={() => { setOpenId(null); setDraftFor(null); load(); }} onAuth={onSignedOut}
          onAsk={(id) => { setAskAbout(id); setView("ask"); setOpenId(null); setDraftFor(null); }}
          onCapital={() => { setView("capital"); setOpenId(null); setDraftFor(null); }}
          onSaved={(d, msg) => { put(d); if (msg) { setUndo(null); setNotice(msg); } }}
        />
      )}
      {tidying && deals && (
        <Tidy deals={deals} me={me} onClose={() => setTidying(false)} onSaved={put} onOpen={(id) => { setTidying(false); openDeal(id); }} onAuth={onSignedOut} />
      )}
      {adding && (
        <AddDeal
          me={me} deals={deals || []} seed={seed} start={{ kind: adding.kind ?? (view === "capital" ? "capital" : seed ? "capital" : "accelerator"), stage: adding.stage }} onClose={() => { setAdding(false); setSeed(null); }} onAuth={onSignedOut}
          onOpen={(id) => { setAdding(false); setSeed(null); openDeal(id); }}
          onAdded={(d) => { setDeals((all) => [d, ...(all || [])]); setAdding(false); if (seed) { setSeed(null); refreshMail(); } openDeal(d.id); }}
        />
      )}
    </div>
  );
}

// ---- Shared pieces -----------------------------------------------------------------

function Field({ label, error, wide, hint, children }: { label: string; error?: string; wide?: boolean; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className={wide ? "dd-field dd-wide" : "dd-field"}>
      <label>
        <span>{label}</span>
        {children}
      </label>
      {hint}
      {error && <small className="dd-late" role="alert">{error}</small>}
    </div>
  );
}

function Panel({ title, tools, onClose, children }: { title: string; tools?: ReactNode; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  // Set up once per panel, so re-renders (every autosave) never pull focus away from the box being typed in.
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close.current();
    window.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    if (!ref.current?.contains(document.activeElement)) ref.current?.focus();
    return () => { window.removeEventListener("keydown", onKey); document.body.style.overflow = prev; };
  }, []);
  return (
    <div className="dd-scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="dd-panel" role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} ref={ref}>
        <div className="dd-panel-top">
          <h2>{title}</h2>
          <div className="dd-panel-tools">{tools}<button type="button" className="dd-link" onClick={onClose}>Close</button></div>
        </div>
        {children}
      </div>
    </div>
  );
}

/**
 * A text box that saves itself when you leave it (or press Enter, for one-line
 * boxes). If the save is refused, the reason shows underneath and what you
 * typed stays put.
 */
function AutoText({ label, name, value, onSave, wide, type = "text", rows, placeholder, hint }: {
  label: string; name: keyof Deal; value: string | number | null; onSave: (patch: Patch) => Promise<FieldErrors | null>;
  wide?: boolean; type?: string; rows?: number; placeholder?: string; hint?: ReactNode;
}) {
  const shownValue = value == null ? "" : typeof value === "number" ? value.toLocaleString("en-US") : String(value);
  const [v, setV] = useState(shownValue);
  const [err, setErr] = useState("");
  useEffect(() => { setV(shownValue); setErr(""); }, [shownValue]);

  async function commit() {
    if (v.trim() === shownValue.trim()) return setErr("");
    const errors = await onSave({ [name]: v });
    setErr(errors ? errors[name] || errors._ || "" : "");
  }
  const common = { className: "dd-input", value: v, placeholder, onChange: (e: { target: { value: string } }) => setV(e.target.value), onBlur: commit };
  return (
    <Field label={label} error={err} wide={wide} hint={hint}>
      {rows
        ? <textarea {...common} rows={rows} />
        : <input {...common} type={type} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); (e.target as HTMLInputElement).blur(); } }} />}
    </Field>
  );
}

// ---- One deal ----------------------------------------------------------------------

// ---- Working together on a deal: comments and to-dos ---------------------------------------

/** A comment's text with @mentions of the team picked out and web links made clickable. Rendered as text, never HTML. */
function RichText({ text, team, me }: { text: string; team: string[]; me: string }) {
  const parts: ReactNode[] = [];
  const re = /(https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"])|(^|[^\w@.])@([\w.+-]+)/g;
  let last = 0, m: RegExpExecArray | null, k = 0;
  while ((m = re.exec(text))) {
    if (m[1]) {
      parts.push(text.slice(last, m.index));
      parts.push(<a key={k++} href={m[1]} target="_blank" rel="noreferrer noopener">{m[1].replace(/^https?:\/\/(www\.)?/, "").slice(0, 60)}</a>);
      last = m.index + m[1].length;
    } else {
      const word = m[3].toLowerCase().replace(/[.,!?;:]+$/, "");
      const who = team.find((e) => e.toLowerCase() === word || firstName(e).toLowerCase() === word);
      if (!who) continue;
      const at = m.index + m[2].length;
      parts.push(text.slice(last, at));
      parts.push(<span key={k++} className={`dd-mention${who === me ? " dd-mention-me" : ""}`}>@{firstName(who)}</span>);
      last = at + 1 + word.length;
    }
  }
  parts.push(text.slice(last));
  return <>{parts}</>;
}

/** A text box for comments that suggests teammates after "@". Cmd or Ctrl + Enter posts. */
function CommentBox({ team, me, value, onChange, onSubmit, placeholder, busy, submitLabel, onCancel, autoFocus }: {
  team: string[]; me: string; value: string; onChange: (v: string) => void; onSubmit: () => void; placeholder: string; busy?: boolean;
  submitLabel: string; onCancel?: () => void; autoFocus?: boolean;
}) {
  const box = useRef<HTMLTextAreaElement>(null);
  const [query, setQuery] = useState<string | null>(null);
  const [pick, setPick] = useState(0);
  const matches = query === null ? [] : team.filter((e) => e !== me && firstName(e).toLowerCase().startsWith(query.toLowerCase())).slice(0, 5);
  function onInput(v: string) {
    onChange(v);
    const caret = box.current?.selectionStart ?? v.length;
    const m = v.slice(0, caret).match(/(^|\s)@([\w.-]*)$/);
    setQuery(m ? m[2] : null); setPick(0);
  }
  function insert(email: string) {
    const el = box.current; if (!el) return;
    const caret = el.selectionStart ?? value.length;
    const before = value.slice(0, caret).replace(/@([\w.-]*)$/, `@${firstName(email)} `);
    const next = before + value.slice(caret);
    onChange(next); setQuery(null);
    requestAnimationFrame(() => { el.focus(); el.setSelectionRange(before.length, before.length); });
  }
  return (
    <div className="dd-cbox">
      <textarea
        ref={box} className="dd-input" rows={value.split("\n").length > 2 ? 4 : 2} value={value} placeholder={placeholder} aria-label={placeholder} autoFocus={autoFocus}
        onChange={(e) => onInput(e.target.value)}
        onKeyDown={(e) => {
          if (matches.length) {
            if (e.key === "ArrowDown") { e.preventDefault(); setPick((p) => (p + 1) % matches.length); return; }
            if (e.key === "ArrowUp") { e.preventDefault(); setPick((p) => (p - 1 + matches.length) % matches.length); return; }
            if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); insert(matches[pick]); return; }
            if (e.key === "Escape") { setQuery(null); return; }
          }
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); if (value.trim()) onSubmit(); }
          if (e.key === "Escape" && onCancel) onCancel();
        }}
        onBlur={() => setTimeout(() => setQuery(null), 150)}
      />
      {matches.length > 0 && (
        <ul className="dd-mention-pick" role="listbox" aria-label="Mention someone">
          {matches.map((e, i) => (
            <li key={e} role="option" aria-selected={i === pick}><button type="button" onMouseDown={(ev) => { ev.preventDefault(); insert(e); }}><Avatar email={e} /> {firstName(e)}<span className="dd-muted dd-small">{e}</span></button></li>
          ))}
        </ul>
      )}
      <div className="dd-cbox-foot">
        <span className="dd-small dd-muted">Type @ to mention someone. {navigator.platform.includes("Mac") ? "⌘" : "Ctrl"} + Enter to {submitLabel.toLowerCase()}.</span>
        {onCancel && <button type="button" className="dd-link" onClick={onCancel}>Cancel</button>}
        <button type="button" className="dd-btn dd-btn-primary dd-btn-sm" disabled={busy || !value.trim()} onClick={onSubmit}>{busy ? "Saving…" : submitLabel}</button>
      </div>
    </div>
  );
}

/** One comment, with its author, when, and what you can do with it. */
function Comment({ ev, me, team, onEdit, onDelete, onPin }: {
  ev: DealEvent; me: string; team: string[]; onEdit: (text: string) => Promise<boolean>; onDelete: () => void; onPin: (pinned: boolean) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(ev.text);
  const [busy, setBusy] = useState(false);
  const mine = ev.who.toLowerCase() === me.toLowerCase();
  const person = ev.who.includes("@") ? ev.who : null;
  return (
    <li className={`dd-comment${ev.pinned ? " dd-comment-pinned" : ""}`}>
      {person ? <Avatar email={person} /> : <span className="dd-av dd-av-bot" aria-hidden="true">✦</span>}
      <div className="dd-comment-body">
        <p className="dd-comment-head">
          <strong>{person ? firstName(person) : ev.who}</strong>
          <span className="dd-muted dd-small" title={new Date(ev.at).toLocaleString()}>{ago(ev.at)}{ev.edited_at ? " · edited" : ""}</span>
          {ev.pinned ? <span className="dd-pin-tag">Pinned</span> : null}
        </p>
        {editing ? (
          <CommentBox team={team} me={me} value={text} onChange={setText} placeholder="Change your comment" submitLabel="Save" busy={busy} autoFocus
            onCancel={() => { setEditing(false); setText(ev.text); }}
            onSubmit={async () => { setBusy(true); if (await onEdit(text)) setEditing(false); setBusy(false); }} />
        ) : (
          <p className="dd-comment-text"><RichText text={ev.text} team={team} me={me} /></p>
        )}
        {!editing && (
          <p className="dd-comment-tools">
            <button type="button" className="dd-link-quiet" onClick={() => onPin(!ev.pinned)}>{ev.pinned ? "Unpin" : "Pin to top"}</button>
            {mine && <button type="button" className="dd-link-quiet" onClick={() => { setText(ev.text); setEditing(true); }}>Edit</button>}
            {mine && <button type="button" className="dd-link-quiet" onClick={() => window.confirm("Delete this comment? The history will show that a comment was deleted.") && onDelete()}>Delete</button>}
          </p>
        )}
      </div>
    </li>
  );
}

/** The deal's to-dos: added by hand (who and when) or pulled from calls. Tick, edit, reassign, reschedule. */
function Todos({ items, me, team, dealName, onAdd, onChange, onDelete }: {
  items: Followup[]; me: string; team: string[]; dealName: string;
  onAdd: (t: { text: string; owner: string; due: string }) => Promise<boolean>;
  onChange: (t: Followup, patch: Record<string, unknown>) => void; onDelete: (t: Followup) => void;
}) {
  const [text, setText] = useState("");
  const [owner, setOwner] = useState(me);
  const [due, setDue] = useState("");
  const [busy, setBusy] = useState(false);
  const [showDone, setShowDone] = useState(false);
  const open = items.filter((t) => !t.done_at);
  const done = items.filter((t) => t.done_at);
  async function add() {
    if (!text.trim() || busy) return;
    setBusy(true);
    // Back to "Me" each time, so the next to-do doesn't quietly go to whoever the last one was for.
    if (await onAdd({ text, owner, due })) { setText(""); setDue(""); setOwner(me); }
    setBusy(false);
  }
  const row = (t: Followup) => {
    const late = !t.done_at && t.due && t.due < today();
    return (
      <li key={t.id} className={`dd-todo${t.done_at ? " dd-todo-done" : ""}`}>
        <input type="checkbox" className="dd-tick" checked={Boolean(t.done_at)} aria-label={t.done_at ? "Mark as not done" : "Mark as done"} onChange={(e) => onChange(t, { done: e.target.checked })} />
        <div className="dd-todo-main">
          {t.source === "manual" && !t.done_at
            ? <CellText value={t.text} label="To-do" onSave={(v) => { onChange(t, { text: v }); }} />
            : <span className="dd-todo-text">{t.source !== "manual" && <em className={t.side === "us" ? "dd-new" : "dd-why"}>{t.side === "us" ? "We owe" : "They owe"}</em>} {t.text}</span>}
          {t.source !== "manual" && <span className="dd-small dd-muted">From {t.title || "a call"}{t.held_at ? `, ${ago(t.held_at)}` : ""}</span>}
          {t.done_at && <span className="dd-small dd-muted">Done{t.done_by ? ` by ${firstName(t.done_by)}` : ""} {ago(t.done_at)}</span>}
        </div>
        {!t.done_at && (
          <div className="dd-todo-meta">
            <select className={`dd-input dd-cell dd-todo-who${t.owner ? "" : " dd-todo-nobody"}`} value={t.owner || ""} aria-label="Who's doing it" onChange={(e) => onChange(t, { owner: e.target.value })}>
              <option value="">Anyone</option>
              {team.map((e) => <option key={e} value={e}>{e === me ? "Me" : firstName(e)}</option>)}
            </select>
            <input className={`dd-input dd-cell dd-todo-due${late ? " dd-todo-late" : ""}`} type="date" value={t.due || ""} aria-label="Due" onChange={(e) => onChange(t, { due: e.target.value })} title={late ? "Overdue" : undefined} />
            {t.source === "manual" && (t.source_id || "").toLowerCase() === me.toLowerCase() && <button type="button" className="dd-x" aria-label={`Delete ${t.text}`} onClick={() => onDelete(t)}>✕</button>}
          </div>
        )}
      </li>
    );
  };
  return (
    <section className="dd-todos">
      <header><h3>To-dos</h3>{open.length > 0 && <span className="dd-group-n">{open.length}</span>}</header>
      <form className="dd-todo-add" onSubmit={(e) => { e.preventDefault(); add(); }}>
        <input className="dd-input" value={text} onChange={(e) => setText(e.target.value)} placeholder={`Add a to-do for ${dealName}`} aria-label="New to-do" />
        <select className="dd-input" value={owner} onChange={(e) => setOwner(e.target.value)} aria-label="For">
          <option value="">Anyone</option>
          {team.map((e) => <option key={e} value={e}>{e === me ? "Me" : firstName(e)}</option>)}
        </select>
        <input className="dd-input" type="date" value={due} onChange={(e) => setDue(e.target.value)} aria-label="Due" />
        <button type="submit" className="dd-btn" disabled={busy || !text.trim()}>Add</button>
      </form>
      {open.length > 0 ? <ul className="dd-todo-list">{open.map(row)}</ul> : <p className="dd-small dd-muted">Nothing open. Add what needs doing, who's on it and when.</p>}
      {done.length > 0 && (
        <button type="button" className="dd-link-quiet dd-small" onClick={() => setShowDone(!showDone)}>{showDone ? "Hide" : "Show"} {done.length} done</button>
      )}
      {showDone && <ul className="dd-todo-list">{done.map(row)}</ul>}
    </section>
  );
}

/** Today's personal block: your to-dos across deals, and comments that mention you. */
function Yours({ onOpen, stamp }: { onOpen: (id: string) => void; stamp: string }) {
  const [data, setData] = useState<{ todos: (Followup & { company: string })[]; mentions: { id: number; deal_id: string; company: string; at: string; who: string; text: string }[] } | null>(null);
  useEffect(() => { api("mine").then(setData).catch(() => setData({ todos: [], mentions: [] })); }, [stamp]);
  if (!data || (!data.todos.length && !data.mentions.length)) return null;
  return (
    <section className="dd-yours">
      {data.todos.length > 0 && (
        <div className="dd-yours-box">
          <h2>Your to-dos <span className="dd-group-n">{data.todos.length}</span></h2>
          <ul>
            {data.todos.slice(0, 8).map((t) => (
              <li key={t.id}><button type="button" onClick={() => onOpen(t.deal_id)}>
                <span className={t.due && t.due < today() ? "dd-late" : "dd-muted"}>{t.due ? (t.due < today() ? `Overdue ${shortDate(t.due)}` : t.due === today() ? "Today" : shortDate(t.due)) : "No date"}</span>
                <span>{t.text}</span><span className="dd-muted dd-small">{t.company}</span>
              </button></li>
            ))}
          </ul>
        </div>
      )}
      {data.mentions.length > 0 && (
        <div className="dd-yours-box">
          <h2>Mentioned you <span className="dd-group-n">{data.mentions.length}</span></h2>
          <ul>
            {data.mentions.slice(0, 6).map((m) => (
              <li key={m.id}><button type="button" onClick={() => onOpen(m.deal_id)}>
                <Avatar email={m.who.includes("@") ? m.who : null} />
                <span><b>{m.company}</b> <span className="dd-muted">{firstName(m.who)}, {ago(m.at)}:</span> {m.text.length > 140 ? `${m.text.slice(0, 140)}…` : m.text}</span>
              </button></li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

function DealPanel({ id, me, ids, autoDraft, mailOn, onGo, onClose, onSaved, onAuth, onAsk, onCapital }: {
  onAsk?: (id: string) => void; onCapital?: () => void;
  id: string; me: Me; ids: string[]; autoDraft?: boolean; mailOn?: boolean; onGo: (id: string) => void; onClose: () => void; onSaved: (d: Deal, notice?: string) => void; onAuth: () => void;
}) {
  const [deal, setDeal] = useState<Deal | null>(null);
  const [events, setEvents] = useState<DealEvent[]>([]);
  const [error, setError] = useState("");
  const [status, setStatus] = useState<"" | "saving" | "saved">("");
  const [note, setNote] = useState("");
  const [passing, setPassing] = useState<"passed" | "rejected" | null>(null);
  const [passWhy, setPassWhy] = useState("");
  const [passRevisit, setPassRevisit] = useState("");
  const [draft, setDraft] = useState<{ subject: string; body: string; to: string | null } | null>(null);
  const [drafting, setDrafting] = useState(false);
  const [copied, setCopied] = useState("");
  const [threads, setThreads] = useState<MailThread[]>([]);
  const [followups, setFollowups] = useState<Followup[]>([]);
  const [capital, setCapital] = useState<CapRequest[]>([]);
  const [callText, setCallText] = useState("");
  const [callBusy, setCallBusy] = useState(false);
  const [callSaid, setCallSaid] = useState("");
  const [gmailSaved, setGmailSaved] = useState("");
  const [tab, setTab] = useState<"activity" | "emails" | "details">(autoDraft ? "emails" : "activity");
  const [show, setShow] = useState<"comments" | "all">("comments");
  const [posting, setPosting] = useState(false);

  const fail = useCallback((e: unknown): FieldErrors => {
    const err = e as ApiError;
    setStatus("");
    if (err.status === 401) { onAuth(); return {}; }
    const fields = (err.data?.errors || {}) as FieldErrors;
    // A refused field shows its reason under the box; anything else shows at the top.
    if (!Object.keys(fields).length) setError(err.message);
    return { _: err.message, ...fields };
  }, [onAuth]);

  useEffect(() => {
    let live = true;
    api<{ deal: Deal; events: DealEvent[]; threads?: MailThread[]; followups?: Followup[]; capital?: CapRequest[] }>(`deals/${id}`)
      .then((r) => { if (live) { setDeal(r.deal); setEvents(r.events); setThreads(r.threads || []); setFollowups(r.followups || []); setCapital(r.capital || []); } })
      .catch((e) => live && fail(e));
    return () => { live = false; };
  }, [id, fail]);

  const save = useCallback(async (patch: Patch): Promise<FieldErrors | null> => {
    setStatus("saving");
    setError("");
    try {
      const r = await api<{ deal: Deal; events: DealEvent[]; asana: string; docs?: string | null; capital?: CapRequest[] }>(`deals/${id}`, "PATCH", patch);
      setDeal(r.deal);
      setEvents(r.events);
      // A funding deal's request moves with its stage: show where it landed.
      if (r.capital) setCapital(r.capital);
      setStatus("saved");
      const docs = r.docs ? (DOCS_SAID[r.docs] || "").trim() : "";
      onSaved(r.deal, [r.asana === "failed" ? "Saved here, but the Asana card didn't update. Move it by hand." : "", docs && `${r.deal.company}: ${docs}`].filter(Boolean).join(" ") || undefined);
      return null;
    } catch (e) { return fail(e); }
  }, [id, onSaved, fail]);

  // Step through the list with the arrow keys (when not typing).
  const at = ids.indexOf(id);
  const prev = at > 0 ? ids[at - 1] : null;
  const next = at >= 0 && at < ids.length - 1 ? ids[at + 1] : null;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (typing(e.target) || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "ArrowLeft" && prev) onGo(prev);
      if (e.key === "ArrowRight" && next) onGo(next);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [prev, next, onGo]);

  function pickStage(stage: Stage) {
    if (!deal || stage === deal.stage) return;
    if (stage === "passed" || stage === "rejected") { setPassing(stage); setPassRevisit(""); setPassWhy(""); return; }
    // While Asana is in use, moving a card to "Documents requested" emails the founder their upload link.
    if (stage === "documents" && asksForDocs(deal) && !window.confirm("Moving this deal to Documents emails the founder their document upload link. Send it now?")) return;
    setPassing(null);
    save({ stage });
  }
  async function confirmPass(e: FormEvent) {
    e.preventDefault();
    if (!passing) return;
    const errors = await save({ stage: passing, due: passing === "passed" ? passRevisit || null : null });
    if (errors) return;
    if (passWhy.trim()) await postNote(`${STAGE_LABEL[passing]}: ${passWhy.trim()}`);
    setPassing(null);
  }

  async function postNote(text: string) {
    try {
      setEvents((await api<{ events: DealEvent[] }>(`deals/${id}/notes`, "POST", { text })).events);
      setError("");
      return true;
    } catch (e) { fail(e); return false; }
  }
  async function addNote() {
    if (!note.trim() || posting) return;
    setPosting(true);
    if (await postNote(note)) setNote("");
    setPosting(false);
  }
  async function commentCall(path: string, method: string, body: unknown) {
    try { setEvents((await api<{ events: DealEvent[] }>(`deals/${id}/notes/${path}`, method, body)).events); setError(""); return true; } catch (e) { fail(e); return false; }
  }
  async function todoCall(path: string, method: string, body: unknown) {
    try { setFollowups((await api<{ followups: Followup[] }>(path, method, body)).followups); setError(""); return true; } catch (e) { fail(e); return false; }
  }

  async function writeDraft() {
    setDrafting(true);
    setError("");
    try {
      setDraft(await api("deals/" + id + "/draft", "POST", { today: today() }));
    } catch (e) { fail(e); }
    setDrafting(false);
  }
  // Opened from a "Draft a reply" button: write the draft straight away and bring it into view.
  const draftBox = useRef<HTMLElement>(null);
  const asked = useRef(false);
  useEffect(() => {
    if (!autoDraft || !deal || asked.current) return;
    asked.current = true;
    writeDraft();
    draftBox.current?.scrollIntoView({ block: "center" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoDraft, deal]);
  async function changeTodo(f: Followup, patch: Record<string, unknown>) {
    // Ticks show at once; the list comes back from the server in its proper order.
    if ("done" in patch) setFollowups((all) => all.map((x) => (x.id === f.id ? { ...x, done_at: patch.done ? new Date().toISOString() : null } : x)));
    await todoCall(`todos/${f.id}`, "PATCH", patch);
  }
  async function addCall(e: FormEvent) {
    e.preventDefault();
    if (!callText.trim() || callBusy) return;
    setCallBusy(true); setCallSaid("");
    try {
      const r = await api<{ added: number; events: DealEvent[]; followups: Followup[] }>(`deals/${id}/call`, "POST", { text: callText });
      setEvents(r.events); setFollowups(r.followups); setCallText("");
      setCallSaid(r.added ? `${r.added} follow-${r.added === 1 ? "up" : "ups"} added, and the notes are saved below.` : "Saved as a note. Claude found no follow-ups in it.");
    } catch (e) { fail(e); }
    setCallBusy(false);
  }
  async function saveToGmail() {
    if (!draft) return;
    setGmailSaved("saving");
    try {
      const r = await api<{ replied: boolean }>("gmail/draft", "POST", { deal_id: id, subject: draft.subject, body: draft.body });
      setGmailSaved(r.replied ? "Saved in your Gmail drafts, as a reply on the thread." : "Saved in your Gmail drafts as a new email.");
      setEvents((await api<{ events: DealEvent[] }>(`deals/${id}`)).events);
    } catch (e) { setGmailSaved(""); fail(e); }
  }
  const flash = (what: string) => { setCopied(what); setTimeout(() => setCopied(""), 2500); };

  const tools = (
    <>
      {status && <span className="dd-status" role="status">{status === "saving" ? "Saving…" : "Saved"}</span>}
      {ids.length > 1 && at >= 0 && (
        <span className="dd-steps">
          <button type="button" className="dd-link" disabled={!prev} onClick={() => prev && onGo(prev)} aria-label="Previous deal">Prev</button>
          <span className="dd-muted">{at + 1} of {ids.length}</span>
          <button type="button" className="dd-link" disabled={!next} onClick={() => next && onGo(next)} aria-label="Next deal">Next</button>
        </span>
      )}
    </>
  );

  return (
    <Panel title={deal?.company || "Deal"} tools={tools} onClose={onClose}>
      {!deal && !error && <p className="dd-muted">Loading…</p>}
      {error && <p className="dd-alert" role="alert">{error}</p>}
      {deal && (
        <>
          <p className="dd-lede">
            {[
              [money(deal.amount), deal.ask].filter(Boolean).join(" "),
              isOpen(deal) ? (deal.ball === "souq" ? "we owe a reply" : "waiting on them") : STAGE_LABEL[deal.stage].toLowerCase(),
              deal.due && dueWords(deal).toLowerCase(),
              deal.owner ? `${firstName(deal.owner)} owns it` : "no owner yet",
            ].filter(Boolean).join(" · ")}
          </p>
          <p className="dd-links">
            {deal.drive_url && <a href={deal.drive_url} target="_blank" rel="noreferrer">Drive folder</a>}
            {deal.asana_url && <a href={deal.asana_url} target="_blank" rel="noreferrer">Asana card</a>}
            {deal.contact_email && <a href={`mailto:${deal.contact_email}`}>Email {deal.contact_name?.split(" ")[0] || "contact"}</a>}
            <button type="button" className="dd-link" onClick={async () => (await copyText(window.location.href)) && flash("link")}>{copied === "link" ? "Link copied" : "Copy link to this deal"}</button>
          </p>

          <div className="dd-block">
            <span className="dd-label" id="dd-stage-label">{deal.kind === "capital" ? "Deal stage (matches Asana)" : "Stage"}</span>
            <div className="dd-stages" role="group" aria-labelledby="dd-stage-label">
              {STAGES.map((s) => (
                <button
                  key={s} type="button" aria-pressed={deal.stage === s} onClick={() => pickStage(s)}
                  className={s === "passed" ? "dd-stage dd-stage-pass" : s === "rejected" ? "dd-stage dd-stage-rej" : !isClosedStage(deal.stage) && STAGES.indexOf(s) < STAGES.indexOf(deal.stage) ? "dd-stage dd-stage-done" : "dd-stage"}
                >
                  {STAGE_LABEL[s]}
                </button>
              ))}
            </div>
            {passing && (
              <form className="dd-pass" onSubmit={confirmPass}>
                <Field label={passing === "passed" ? "Why are we parking it? (saved as a note)" : "Why are we rejecting it? (saved as a note)"} wide>
                  <textarea className="dd-input" rows={2} autoFocus value={passWhy} onChange={(e) => setPassWhy(e.target.value)} placeholder="Too much debt. Come back in 6 to 12 months if it comes down." />
                </Field>
{passing === "passed" && (
                  <Field label="Revisit on (optional)">
                  <input className="dd-input" type="date" value={passRevisit} onChange={(e) => setPassRevisit(e.target.value)} />
                </Field>
                )}
                <div className="dd-actions">
                  <button type="submit" className="dd-btn dd-btn-primary">{passing === "passed" ? "Park it" : "Reject it"}</button>
                  <button type="button" className="dd-link" onClick={() => setPassing(null)}>Cancel</button>
                </div>
              </form>
            )}
          </div>

          <UploadPage key={deal.id} deal={deal} onAuth={onAuth} onDeal={(d, r) => { setDeal(d); setEvents(r.events); if (r.capital) setCapital(r.capital); onSaved(d); }} />

          {capital.filter((c) => c.status !== "sent" && c.status !== "declined").map((c) => (
            <div key={c.id} className="dd-capstrip">
              <div>
                <span className="dd-label">Capital request</span>
                <p className="dd-capstrip-line"><b>{c.title}</b> <span className="dd-muted">{usd(capAmount(c)) || "No amount"}</span></p>
                <span className="dd-capstrip-step"><Track status={c.status} /> {CAP_LABEL[c.status]}</span>
              </div>
              <p className="dd-small dd-muted">The deal stage and this request move together: New and Intro call are Requested, Documents requested is Docs requested, Diligence to Signing is Due diligence. Approving and marking money sent happen on the Capital tab.</p>
              {onCapital && <button type="button" className="dd-btn dd-btn-sm" onClick={onCapital}>Open the Capital tab</button>}
            </div>
          ))}

          <div className="dd-top-fields">
            {isOpen(deal) && (
              <div className="dd-block">
                <span className="dd-label" id="dd-ball-label">Whose move</span>
                <div className="dd-seg" role="group" aria-labelledby="dd-ball-label">
                  <button type="button" aria-pressed={deal.ball === "souq"} onClick={() => deal.ball !== "souq" && save({ ball: "souq" })}>We owe a reply</button>
                  <button type="button" aria-pressed={deal.ball === "them"} onClick={() => deal.ball !== "them" && save({ ball: "them" })}>Waiting on them</button>
                </div>
              </div>
            )}
            <div className="dd-grid">
              <AutoText label="Next step" name="next_step" value={deal.next_step} onSave={save} wide placeholder="What happens next, and who does it" />
              <Field label="Owner">
                <select className="dd-input" value={deal.owner ?? ""} onChange={(e) => save({ owner: e.target.value || null })}>
                  <option value="">Unassigned</option>
                  {[...new Set([...me.team, ...(deal.owner ? [deal.owner] : [])])].map((t) => <option key={t} value={t}>{firstName(t)}</option>)}
                </select>
              </Field>
              <Field
                label={deal.stage === "passed" ? "Revisit on" : "Deadline"}
                hint={
                  <span className="dd-quick">
                    {([["3 days", 3], ["1 week", 7], ["2 weeks", 14]] as const).map(([l, n]) => <button key={n} type="button" onClick={() => save({ due: inDays(n) })}>{l}</button>)}
                    {deal.due && <button type="button" onClick={() => save({ due: null })}>Clear</button>}
                  </span>
                }
              >
                <input className="dd-input" type="date" value={deal.due ?? ""} onChange={(e) => save({ due: e.target.value || null })} />
              </Field>
            </div>
          </div>

          <div className="dd-ptabs" role="tablist" aria-label="About this deal">
            {([
              ["activity", "Activity", events.filter((e) => e.kind === "note").length + followups.filter((f) => !f.done_at).length],
              ["emails", "Emails", threads.length],
              ["details", "Details", 0],
            ] as const).map(([k, label, n]) => (
              <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => setTab(k)}>{label}{n > 0 && <span className="dd-group-n">{n}</span>}</button>
            ))}
          </div>

          {tab === "activity" && (
            <div className="dd-ptab" role="tabpanel">
              {events.some((e) => e.kind === "note" && e.pinned) && (
                <ul className="dd-comments dd-pinned">
                  {events.filter((e) => e.kind === "note" && e.pinned).map((ev) => (
                    <Comment key={`p${ev.id}`} ev={ev} me={me.email} team={me.team}
                      onEdit={(t) => commentCall(String(ev.id), "PATCH", { text: t })} onDelete={() => commentCall(String(ev.id), "DELETE", {})} onPin={(pin) => commentCall(`${ev.id}/pin`, "POST", { pinned: pin })} />
                  ))}
                </ul>
              )}

              <Todos items={followups} me={me.email} team={me.team} dealName={deal.company}
                onAdd={(t) => todoCall(`deals/${id}/todos`, "POST", t)} onChange={changeTodo} onDelete={(t) => todoCall(`todos/${t.id}`, "DELETE", {})} />
              <details className="dd-callnotes">
                <summary className="dd-link-quiet dd-small">Paste notes from a call, and Claude adds the to-dos</summary>
                <form onSubmit={addCall} className="dd-note">
                  <textarea className="dd-input" rows={4} placeholder={`Notes or a summary from a call with ${deal.company}`} aria-label="Call notes" value={callText} onChange={(e) => setCallText(e.target.value)} />
                  <button type="submit" className="dd-btn" disabled={callBusy || callText.trim().length < 20}>{callBusy ? "Reading…" : "Add to-dos from these notes"}</button>
                </form>
              </details>
              {callSaid && <p className="dd-notice" role="status">{callSaid}</p>}

              <section className="dd-thread">
                <header>
                  <h3>Comments</h3>
                  <div className="dd-seg-toggle dd-seg-sm" role="group" aria-label="Show">
                    <button type="button" aria-pressed={show === "comments"} onClick={() => setShow("comments")}>Comments</button>
                    <button type="button" aria-pressed={show === "all"} onClick={() => setShow("all")}>Everything</button>
                  </div>
                </header>
                <CommentBox team={me.team} me={me.email} value={note} onChange={setNote} onSubmit={addNote} busy={posting}
                  placeholder={`Write a comment about ${deal.company}`} submitLabel="Post" />
                <ul className="dd-comments">
                  {events.filter((ev) => !(ev.kind === "note" && ev.pinned) && (show === "all" || ev.kind === "note")).map((ev) => ev.kind === "note" ? (
                    <Comment key={ev.id} ev={ev} me={me.email} team={me.team}
                      onEdit={(t) => commentCall(String(ev.id), "PATCH", { text: t })} onDelete={() => commentCall(String(ev.id), "DELETE", {})} onPin={(pin) => commentCall(`${ev.id}/pin`, "POST", { pinned: pin })} />
                  ) : (
                    <li key={ev.id} className="dd-event">
                      <span className="dd-event-dot" aria-hidden="true" />
                      <span>{ev.text} <span className="dd-muted">· {ev.who.includes("@") ? firstName(ev.who) : ev.who}, {ago(ev.at)}</span></span>
                    </li>
                  ))}
                </ul>
                {show === "comments" && !events.some((e) => e.kind === "note") && <p className="dd-small dd-muted">No comments yet. Write what you learned, what you decided, or ask a teammate with @.</p>}
                {show === "comments" && events.some((e) => e.kind !== "note") && (
                  <button type="button" className="dd-link-quiet dd-small" onClick={() => setShow("all")}>Show {events.filter((e) => e.kind !== "note").length} changes too (stage, owner and so on)</button>
                )}
              </section>
            </div>
          )}

          {tab === "emails" && (
            <div className="dd-ptab" role="tabpanel">
              <section className="dd-draft" ref={draftBox}>
                <div className="dd-draft-top">
                  <h3>Follow-up email</h3>
                  <button type="button" className="dd-btn" onClick={writeDraft} disabled={drafting}>{drafting ? "Writing…" : draft ? "Write another" : "Draft a follow-up"}</button>
                  {onAsk && <button type="button" className="dd-btn" onClick={() => onAsk(id)}>Ask Claude about them</button>}
                </div>
                {!draft && !drafting && <p className="dd-muted dd-small">Claude writes a reply from this deal's details, comments and emails. Nothing is sent: you copy it{mailOn ? ", save it to your Gmail drafts," : ""} or open it in your email.</p>}
                {draft && (
                  <>
                    <input className="dd-input" aria-label="Subject" value={draft.subject} onChange={(e) => setDraft({ ...draft, subject: e.target.value })} placeholder="Subject" />
                    <textarea className="dd-input" aria-label="Email" rows={9} value={draft.body} onChange={(e) => setDraft({ ...draft, body: e.target.value })} />
                    <div className="dd-actions">
                      <button type="button" className="dd-btn dd-btn-primary" onClick={async () => (await copyText(`${draft.subject ? `Subject: ${draft.subject}\n\n` : ""}${draft.body}`)) && flash("draft")}>{copied === "draft" ? "Copied" : "Copy"}</button>
                      {mailOn && <button type="button" className="dd-btn" onClick={saveToGmail} disabled={gmailSaved === "saving"}>{gmailSaved === "saving" ? "Saving…" : "Save to Gmail drafts"}</button>}
                      <a className="dd-btn" href={`mailto:${draft.to || ""}?subject=${encodeURIComponent(draft.subject)}&body=${encodeURIComponent(draft.body)}`}>Open in email</a>
                      <button type="button" className="dd-link" onClick={async () => { if (await postNote(`Follow-up drafted:\n${draft.subject ? `${draft.subject}\n\n` : ""}${draft.body}`)) setDraft(null); }}>Save as a comment</button>
                      <button type="button" className="dd-link" onClick={() => setDraft(null)}>Discard</button>
                    </div>
                  </>
                )}
              </section>
              {gmailSaved && gmailSaved !== "saving" && <p className="dd-notice" role="status">{gmailSaved}</p>}
              {threads.length > 0 ? (
                <ul className="dd-mails dd-mails-tight">
                  {threads.map((t) => (
                    <li key={`${t.mailbox}:${t.id}`} className="dd-mail">
                      <div className="dd-mail-top">
                        <strong>{t.subject || "(no subject)"}</strong>
                        <span className="dd-mail-when dd-muted">{ago(t.last_at)}</span>
                      </div>
                      {t.gist ? <p className="dd-mail-snippet">{t.gist}</p> : t.snippet && <p className="dd-mail-snippet dd-muted">{t.snippet}</p>}
                      {t.owe && <p className="dd-owe"><em className={t.owe_side === "us" ? "dd-new" : "dd-why"}>{t.owe_side === "us" ? "We owe" : "They owe"}</em> {t.owe}</p>}
                      <p className="dd-small dd-muted">
                        {t.last_from_me ? `${firstName(t.mailbox)} wrote last` : `${t.from_name || t.from_email} wrote last`} · {t.messages} {t.messages === 1 ? "message" : "messages"} · in {t.mailbox === me.email ? "your" : `${firstName(t.mailbox)}'s`} inbox
                        {t.mailbox === me.email && <> · <a className="dd-link" href={gmailLink(t)} target="_blank" rel="noreferrer">Open in Gmail</a></>}
                      </p>
                    </li>
                  ))}
                </ul>
              ) : <p className="dd-small dd-muted">{mailOn ? `No emails with ${deal.company} in a connected inbox yet.` : "Connect your Gmail (Inbox tab) to see emails with them here."}</p>}
            </div>
          )}

          {tab === "details" && (
            <div className="dd-ptab" role="tabpanel">
              <div className="dd-grid">
                <AutoText label="Amount" name="amount" value={deal.amount} onSave={save} placeholder="75k, 1.2m or 80000" />
                <AutoText label="What they want" name="ask" value={deal.ask} onSave={save} placeholder="Accelerator: Amazon launch" />
                <AutoText label="Summary" name="summary" value={deal.summary} onSave={save} wide rows={5} placeholder="The numbers that matter, open questions, how we got here" />
                <AutoText label="Company" name="company" value={deal.company} onSave={save} />
                <AutoText label="Legal name" name="legal_name" value={deal.legal_name} onSave={save} />
                <AutoText label="Contact" name="contact_name" value={deal.contact_name} onSave={save} />
                <AutoText label="Contact email" name="contact_email" value={deal.contact_email} onSave={save} type="email" />
                <Field label="Type">
                  <select className="dd-input" value={deal.kind} onChange={(e) => save({ kind: e.target.value })}>
                    {(Object.keys(KIND_LABEL) as Kind[]).map((k) => <option key={k} value={k}>{KIND_LABEL[k]}</option>)}
                  </select>
                </Field>
                <AutoText label="Drive folder link" name="drive_url" value={deal.drive_url} onSave={save} placeholder="https://drive.google.com/…" />
              </div>
              {capital.length > 0 && (
                <section className="dd-history">
                  <h3>Capital requests</h3>
                  <ul className="dd-cap-unstarted">
                    {capital.map((c) => (
                      <li key={c.id}><span><strong>{c.title}</strong> <span className="dd-muted">{usd(capAmount(c)) || "No amount"} · {CAP_LABEL[c.status]}{c.status === "sent" && c.sent_on ? ` ${shortDate(c.sent_on)}` : ""}</span></span></li>
                    ))}
                  </ul>
                  <p className="dd-small dd-muted">Managed on the Capital tab.</p>
                </section>
              )}
              <p className="dd-muted dd-small">Added {when(deal.created_at)}{deal.source !== "manual" ? ` from ${deal.source === "website" ? "a website application" : deal.source}` : ""}.</p>
            </div>
          )}
        </>
      )}
    </Panel>
  );
}

// ---- Add a deal --------------------------------------------------------------------

const norm = (s: string) => s.toLowerCase().replace(/\b(llc|inc|co|corp|ltd|the)\b|[^a-z0-9]/g, "");

function AddDeal({ me, deals, seed, start, onClose, onAdded, onOpen, onAuth }: {
  me: Me; deals: Deal[]; seed?: Seed | null; start?: { kind?: Kind; stage?: Stage }; onClose: () => void; onAdded: (d: Deal) => void; onOpen: (id: string) => void; onAuth: () => void;
}) {
  const [f, setF] = useState({
    company: seed?.company || "", amount: "", ask: "", next_step: "", owner: me.email, due: "", ball: seed?.thread.last_from_me ? "them" : "souq", kind: start?.kind || "capital", stage: start?.stage || "new",
    contact_name: seed?.thread.from_name || "", contact_email: seed?.thread.from_email || "",
  });
  const [errors, setErrors] = useState<FieldErrors>({});
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });

  // Catch the same company being added twice.
  const twins = useMemo(() => {
    const n = norm(f.company);
    return n.length < 3 ? [] : deals.filter((d) => { const m = norm(d.company); return m === n || (n.length >= 5 && (m.includes(n) || n.includes(m))); }).slice(0, 3);
  }, [f.company, deals]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError("");
    setErrors({});
    try {
      // From an email: the thread (and the sender's other emails) attach to the new deal.
      onAdded(seed ? (await api<{ deal: Deal }>(`threads/${seed.thread.id}/deal`, "POST", { deal: f })).deal : (await api<{ deal: Deal }>("deals", "POST", f)).deal);
    } catch (err) {
      const a = err as ApiError;
      if (a.status === 401) return onAuth();
      setError(a.message);
      setErrors(a.data?.errors || {});
      setSaving(false);
    }
  }

  return (
    <Panel title="Add a deal" onClose={onClose}>
      <p className="dd-muted">{seed ? `From the email "${seed.thread.subject || "(no subject)"}". Check the company name, then add it.` : "Only the company name is needed. Fill in the rest now or later."}</p>
      {error && <p className="dd-alert" role="alert">{error}</p>}
      <form onSubmit={submit}>
        <div className="dd-grid">
          <Field label="Company" error={errors.company} wide>
            <input className="dd-input" value={f.company} onChange={set("company")} autoFocus required />
          </Field>
          {twins.length > 0 && (
            <p className="dd-notice dd-wide">
              Already on the desk: {twins.map((d, i) => <span key={d.id}>{i > 0 && ", "}<button type="button" className="dd-link" onClick={() => onOpen(d.id)}>{d.company} ({STAGE_LABEL[d.stage]})</button></span>)}
            </p>
          )}
          <Field label="Amount" error={errors.amount}><input className="dd-input" value={f.amount} onChange={set("amount")} placeholder="75k, 1.2m or 80000" inputMode="decimal" /></Field>
          <Field label="What they want" error={errors.ask}><input className="dd-input" value={f.ask} onChange={set("ask")} placeholder="Revolving goods line" /></Field>
          <Field label="Next step" error={errors.next_step} wide><input className="dd-input" value={f.next_step} onChange={set("next_step")} placeholder="What happens next, and who does it" /></Field>
          <Field label="Owner" error={errors.owner}>
            <select className="dd-input" value={f.owner} onChange={set("owner")}>
              <option value="">Unassigned</option>
              {me.team.map((t) => <option key={t} value={t}>{firstName(t)}</option>)}
            </select>
          </Field>
          <Field label="Deadline" error={errors.due}><input className="dd-input" type="date" value={f.due} onChange={set("due")} /></Field>
          <Field label="Whose move" error={errors.ball}>
            <select className="dd-input" value={f.ball} onChange={set("ball")}>
              <option value="souq">Ours (needs reply)</option>
              <option value="them">Theirs (waiting on them)</option>
            </select>
          </Field>
          <Field label="Type" error={errors.kind} hint={f.kind === "capital" ? <small className="dd-muted">Funding deals go on the Capital tab, not the Board.</small> : undefined}>
            <select className="dd-input" value={f.kind} onChange={set("kind")}>
              {(Object.keys(KIND_LABEL) as Kind[]).map((k) => <option key={k} value={k}>{KIND_LABEL[k]}</option>)}
            </select>
          </Field>
          <Field label="Starts in" error={errors.stage}>
            <select className="dd-input" value={f.stage} onChange={set("stage")}>
              {STAGES.filter((st) => !isClosedStage(st)).map((st) => <option key={st} value={st}>{STAGE_LABEL[st]}</option>)}
            </select>
          </Field>
          <Field label="Contact" error={errors.contact_name}><input className="dd-input" value={f.contact_name} onChange={set("contact_name")} /></Field>
          <Field label="Contact email" error={errors.contact_email}><input className="dd-input" type="email" value={f.contact_email} onChange={set("contact_email")} /></Field>
        </div>
        <div className="dd-actions">
          <button type="submit" className="dd-btn dd-btn-primary" disabled={saving || !f.company.trim()}>{saving ? "Adding and setting up…" : "Add deal"}</button>
          <button type="button" className="dd-link" onClick={onClose}>Cancel</button>
        </div>
        <p className="dd-small dd-muted">Adding it also makes their Drive folder and Asana card{UPLOAD_KINDS.includes(f.kind as Kind) ? ", and the private link where they upload documents" : ""}. Nothing is emailed to them.</p>
      </form>
    </Panel>
  );
}
