// POST /api/desk-cron: the Deal Desk's hourly background check.
//
// The souq-jobs Worker calls this once an hour (see jobs/index.ts). It checks
// every connected mailbox and reads new calls, so the desk is already current
// when someone opens it. It does exactly what "Check email now" does, for
// everyone, and nothing else: it can't be used to read or change a deal.
//
// The caller proves itself with CRON_KEY, a secret set on both the site and
// the Worker. Without it set, this address answers 404 to everyone.

import { bindEnv } from "../_lib/env.js";
import { adminList } from "../_lib/adminAuth.js";
import { listMailboxes, getMailbox, MailError, type MailConfig } from "../_lib/mail.js";
import { checkMail, checkCalls } from "../_lib/deskwork.js";
import { deskState } from "../_lib/calls.js";
import type { Db } from "../_lib/deals.js";

type Env = { DB?: Db; CRON_KEY?: string; GOOGLE_CLIENT_ID?: string; GOOGLE_CLIENT_SECRET?: string; INTAKE_SECRET?: string; ADMIN_EMAILS?: string; [k: string]: unknown };

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

/** Compares two secrets without giving away, by how long it takes, how much of a guess was right. */
async function sameKey(given: string, real: string): Promise<boolean> {
  const hash = async (v: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(v)));
  const [a, b] = await Promise.all([hash(given), hash(real)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export const onRequest: PagesFunction<Env> = async ({ request, env }) => {
  const key = String(env.CRON_KEY || "");
  const given = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  // No key set, a short key, or the wrong one: this address doesn't exist.
  if (key.length < 24 || !given || !(await sameKey(given, key))) return json(404, { error: "Not found" });
  if (request.method !== "POST") return json(405, { error: "Method not allowed" });
  bindEnv(env);
  const db = env.DB;
  if (!db) return json(503, { error: "No database." });

  const team = adminList(env.ADMIN_EMAILS);
  const teamDomains = [...new Set(team.map((e) => e.split("@")[1]))];
  const mail: MailConfig | null = env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.INTAKE_SECRET
    ? { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET, secret: env.INTAKE_SECRET } : null;

  const report: Record<string, unknown> = {};
  if (mail) {
    for (const listed of await listMailboxes(db)) {
      // Someone removed from the sign-in list keeps no background access to their mail.
      if (!team.includes(listed.email)) continue;
      const box = await getMailbox(db, listed.email);
      if (!box) continue;
      try {
        let total = { queued: 0, linked: 0, moved: 0, read: 0 };
        for (let round = 0; round < 3; round++) {
          const r = await checkMail(db, mail, box, box.email, teamDomains);
          total = { queued: total.queued + r.queued, linked: total.linked + r.linked, moved: total.moved + r.moved, read: total.read + r.read };
          if (!r.more) break;
        }
        report[box.email] = total;
      } catch (e) {
        // A mailbox that needs reconnecting shows that on the desk; the others still get checked.
        report[box.email] = e instanceof MailError ? e.kind : "failed";
        if (!(e instanceof MailError)) console.error("background mail check failed", box.email, e);
      }
    }
  }
  try {
    const calls = await checkCalls(db, team);
    if (calls) report.calls = { seen: calls.seen, read: calls.read, items: calls.items };
  } catch (e) {
    report.calls = "failed";
    console.error("background calls check failed", e);
  }
  await deskState.set(db, "cron_ran", new Date().toISOString()).catch(() => {});
  console.log("desk cron", JSON.stringify(report));
  // The reply carries counts only: no subjects, names or text.
  return json(200, { ok: true, report });
};
