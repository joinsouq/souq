// /api/admin/*: the Deal Desk behind joinsouq.com/admin. Team only.
//
//   GET   me                 who's signed in (or what the sign-in page needs)
//   POST  session            trade a Google sign-in for a session cookie
//   POST  logout
//   GET   deals              every deal
//   POST  deals              add a deal
//   GET   deals/:id          one deal with its history
//   PATCH deals/:id          change a deal
//   POST  deals/:id/notes    add a note
//   POST  deals/:id/draft    Claude drafts a follow-up email (shown, never sent)
//   POST  import-asana       bring the desk in line with Asana's Customer Pipeline: add
//                            missing cards, and follow each card's column, waiting-on,
//                            assignee and due date
//
// Everything except me/session/logout needs a signed-in team member
// (ADMIN_EMAILS). Deals live in the souq-deals database (the DB binding).

import { bindEnv } from "../../_lib/env.js";
import { adminList, isAdmin, verifyGoogleToken, newSession, readSession, cookieFrom, sessionCookie } from "../../_lib/adminAuth.js";
import { listDeals, getDeal, createDeal, updateDeal, addNote, logEvent, syncCard, cleanInput, draftPrompt, parseDraft, DealError, type Db } from "../../_lib/deals.js";
import { moveTo, setWaitingOn, sectionForStage, listPipelineCards, askClaude } from "../../_lib/services.js";

type Env = { DB?: Db; GOOGLE_CLIENT_ID?: string; ADMIN_EMAILS?: string; INTAKE_SECRET?: string; ASANA_TOKEN?: string; [k: string]: unknown };

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });

export const onRequest: PagesFunction<Env> = async ({ request, env, params }) => {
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
  const team = adminList(env.ADMIN_EMAILS);
  const missing = [!env.GOOGLE_CLIENT_ID && "GOOGLE_CLIENT_ID", !team.length && "ADMIN_EMAILS", !secret && "INTAKE_SECRET", !env.DB && "the souq-deals database (DB)"].filter(Boolean);

  try {
    const body = method === "GET" ? {} : ((await request.json().catch(() => ({}))) as Record<string, unknown>);

    // ---- Sign-in ---------------------------------------------------------
    const session = await readSession(cookieFrom(request.headers.get("cookie")), secret);
    const me = session && isAdmin(session, env.ADMIN_EMAILS) ? session : null;

    if (head === "me" && method === "GET") {
      if (missing.length) return json(503, { error: "The Deal Desk isn't set up yet.", missing });
      if (!me) return json(401, { clientId: env.GOOGLE_CLIENT_ID });
      return json(200, { email: me, team });
    }
    if (head === "session" && method === "POST") {
      if (missing.length) return json(503, { error: "The Deal Desk isn't set up yet.", missing });
      const user = await verifyGoogleToken(String(body.credential || ""), env.GOOGLE_CLIENT_ID!);
      if (!user) return json(401, { error: "Google sign-in didn't go through. Try again." });
      if (!isAdmin(user.email, env.ADMIN_EMAILS)) {
        console.warn("deal desk: sign-in refused", user.email);
        return json(403, { error: `${user.email} doesn't have access to the Deal Desk. Sign in with your Souq email.` });
      }
      return json(200, { email: user.email, team }, { "set-cookie": sessionCookie(await newSession(user.email, secret)) });
    }
    if (head === "logout" && method === "POST") return json(200, { ok: true }, { "set-cookie": sessionCookie("") });

    if (!me) return json(401, { error: "Sign in first." });
    const db = env.DB;
    if (!db) return json(503, { error: "The Deal Desk isn't set up yet.", missing });

    // ---- Deals -------------------------------------------------------------
    if (head === "deals" && !id) {
      if (method === "GET") return json(200, { deals: await listDeals(db) });
      if (method === "POST") return json(201, { deal: await createDeal(db, cleanInput(body, team), me) });
    }
    if (head === "deals" && id && !tail) {
      if (method === "GET") return json(200, await getDeal(db, id));
      if (method === "PATCH") {
        const { deal, changed } = await updateDeal(db, id, cleanInput(body, team), me);
        const asana = await mirrorToAsana(db, deal, changed, Boolean(env.ASANA_TOKEN));
        return json(200, { ...(await getDeal(db, id)), asana });
      }
    }
    if (head === "deals" && id && tail === "notes" && method === "POST") return json(201, { events: await addNote(db, id, body.text, me) });

    if (head === "deals" && id && tail === "draft" && method === "POST") {
      const { deal, events } = await getDeal(db, id);
      const today = /^\d{4}-\d{2}-\d{2}$/.test(String(body.today)) ? String(body.today) : new Date().toISOString().slice(0, 10);
      const { system, user } = draftPrompt(deal, events, me, today);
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
    if (e instanceof DealError) return json(e.status, { error: e.message, errors: e.fields });
    console.error("deal desk error", method, route.join("/"), e);
    return json(500, { error: "Something went wrong on our side. Try again." });
  }
};

/**
 * While Asana is in use: a stage or whose-move change on a deal that has a
 * card is made on the card too, so the founder's progress page stays right.
 * A failure is written to the deal's history; the desk change still stands.
 */
async function mirrorToAsana(db: Db, deal: { id: string; asana_gid: string | null; stage: Parameters<typeof sectionForStage>[0]; ball: string }, changed: string[], connected: boolean) {
  if (!deal.asana_gid || !connected || !(changed.includes("stage") || changed.includes("ball"))) return "skipped";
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
