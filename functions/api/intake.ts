// POST /api/intake: receives a form from the Apply page.
// 1. Validates it against the same definitions the form was built from.
// 2. Saves the full application to the client's private Google Drive folder.
// 3. Creates the Asana card in Customer Pipeline > New ("Talk to us" goes to Intro call), assigned for first review.
// 4. For funding requests, runs the Souq submission filter and posts the
//    verdict on the card (in the background, so the founder isn't kept waiting).
// 5. For every application, drafts a cover sheet (public background on the
//    company and founders) as a Google Doc in the folder, linked on the card.

import { FORMS, type Answers, type PathId, validate, toText, fieldById, display } from "../../artifacts/souq-capital/src/intake/forms.js";
import {
  createFolder, ensureFolder, saveDoc, folderUrl, createTask, customFieldsFrom, sign, siteOrigin, SECTIONS, setWaitingOn, shareFolder, threePlOwner, comment,
} from "../_lib/services.js";
import { confirmationFor, sendEmail } from "../_lib/email.js";
import { bindEnv } from "../_lib/env.js";
import { enqueue, updateNotes } from "../_lib/jobs.js";
import { syncCard, parseAmount, type Db } from "../_lib/deals.js";
import { createRequest } from "../_lib/capital.js";
import { checkOfficeHours, BOOKING_URL } from "../_lib/officeHours.js";

const BREAK = "\u0000break";

const clean = (v: unknown): string | string[] =>
  Array.isArray(v) ? v.map((x) => String(x).slice(0, 300)) : String(v ?? "").slice(0, 4000).trim();

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export const onRequest: PagesFunction<Record<string, string>> = async ({ request, env, waitUntil }) => {
  if (request.method !== "POST") return json(405, { error: "Method not allowed" });
  bindEnv(env);

  const raw = await request.text();
  const body = (raw ? JSON.parse(raw) : {}) as { path?: string; answers?: Record<string, unknown>; hp?: string };
  // Honeypot: bots fill the hidden field. Pretend success, do nothing.
  if (body?.hp) return json(200, { ok: true });

  const form = FORMS[body?.path as PathId];
  if (!form) return json(400, { error: "Unknown form." });

  const answers: Answers = {};
  for (const [k, v] of Object.entries(body.answers || {})) answers[k] = clean(v);
  const errors = validate(form, answers);
  if (Object.keys(errors).length) return json(400, { errors });

  // Office hours: decide here, on the server, who gets the booking link.
  const officeHours = form.id === "talk" ? checkOfficeHours(answers) : null;

  // 3PL intakes lead with the brand name (the name on the box).
  const company = String(answers.brand || answers.company || "").trim() || String(answers.name);
  const person = String(answers.name || "").trim();
  const title = person && person !== company ? `${company} (${person})` : company;
  const submitted = new Date().toLocaleString("en-US", { timeZone: "America/New_York", dateStyle: "medium", timeStyle: "short" });
  const fullText = `${form.title}\nSubmitted ${submitted} ET via joinsouq.com/apply\n\n${toText(form, answers)}`;

  // Community sign-ups aren't customers: keep them out of the pipeline.
  if (form.id === "community") {
    try {
      const folder = await ensureFolder("Community sign-ups", process.env.GOOGLE_DRIVE_ID!);
      await saveDoc(`${title} (${submitted})`, fullText, folder);
    } catch (e) {
      console.error("community save failed", e, JSON.stringify(answers));
    }
    await emailFounder(form.id, answers);
    return json(200, { ok: true });
  }

  // 1. Private Drive folder with the full application.
  let folderId = "";
  let docUrl = "";
  try {
    folderId = (await createFolder(title)).id;
    docUrl = await saveDoc(`Application: ${form.title} (${submitted})`, fullText, folderId);
  } catch (e) {
    console.error("drive save failed", e);
  }

  // 2. The Asana card: a short summary, with numbers kept in Drive (need-to-know).
  const pick = (id: string) => {
    const f = fieldById(form, id);
    return f ? display(f, answers[id]) : "";
  };
  const lines: (string | false | undefined)[] = [
    `Submitted ${submitted} ET via the website: ${form.choice}`,
    officeHours?.reason,
    pick("website") && `Website: ${pick("website")}`,
    form.id === "3pl-onboarding" && pick("company") && pick("company") !== company && `Legal name: ${pick("company")}`,
    pick("ordersAvg") && `Orders/mo: ${pick("ordersAvg")} avg, ${pick("ordersPeak")} peak, ${pick("ordersForecast")} expected`,
    pick("formats") && `Formats: ${pick("formats")}${pick("hazmat") ? ` · Hazmat: ${pick("hazmat")}` : ""}`,
    pick("goLive") && `Target go-live: ${pick("goLive")}`,
    `Contact: ${person}${pick("role") ? `, ${pick("role")}` : ""} · ${pick("email")} · ${pick("phone")}`,
    pick("sells") && `Sells: ${pick("sells")}`,
    pick("category") && `Category: ${pick("category")}`,
    pick("services") && `Services requested: ${pick("services")}`,
    pick("channels") && `Channels: ${pick("channels")}`,
    pick("interest") && `Most interested in: ${pick("interest")}`,
    pick("companyType") && `Products or services: ${pick("companyType")}`,
    pick("location") && `Based in: ${pick("location")}`,
    pick("model") && `Funding for: ${pick("model")}`,
    pick("timing") && `Timing: ${pick("timing")}`,
    pick("ask") && `Wants from the session: ${pick("ask")}`,
    pick("why") && `Why now: ${pick("why")}`,
    pick("alsoAccelerator") === "Yes" && "Also interested in the Accelerator",
    pick("alsoFunding") === "Yes" && "Also wants funding",
    pick("heard") && `Heard about Souq: ${pick("heard")}`,
    BREAK,
    folderId
      ? `Full application incl. numbers (need-to-know): ${docUrl || folderUrl(folderId)}`
      : `Drive save failed. Full application:\n\n${fullText}`,
  ];
  // Unanswered questions leave empty strings; drop them, keep the deliberate breaks.
  const notes = () => lines.filter((l): l is string => typeof l === "string" && l !== "").map((l) => (l === BREAK ? "" : l)).join("\n");

  let task: { gid: string; url: string };
  try {
    task = await createTask({
      name: title,
      notes: notes(),
      section: officeHours?.qualified ? SECTIONS.introCall : SECTIONS.new,
      customFields: customFieldsFrom(form.id, answers),
      // 3PL cards go straight to whoever runs 3PL.
      assignee: form.id === "3pl-onboarding" ? threePlOwner().asanaId : undefined,
    });
  } catch (e) {
    // Keep the submission in the logs so nothing is lost, then tell the founder.
    console.error("asana create failed", e, JSON.stringify({ path: form.id, answers }));
    return json(502, { error: "We couldn't submit this right now. Please try again in a minute." });
  }

  // Funding, Accelerator and 3PL: add the private document-upload link, tied to this card and folder.
  // 3PL brands get theirs straight away, on the thank-you screen and in the email.
  let uploadLink = "";
  if ((form.id === "funding" || form.id === "accelerator" || form.id === "3pl-onboarding") && folderId) {
    const ref = `${task.gid}.${folderId}`;
    uploadLink = `${siteOrigin(request.headers)}/apply/documents?ref=${ref}&t=${sign(ref)}`;
    lines.push(BREAK, form.id === "3pl-onboarding"
      ? `File upload link (sent to the brand with their confirmation):\n${uploadLink}`
      : `Document upload link to send after the intro call:\n${uploadLink}`);
    await updateNotes(task.gid, notes()).catch((e) => console.error("link update failed", e));
  }
  const tplUpload = form.id === "3pl-onboarding" ? uploadLink : "";

  // The Deal Desk (joinsouq.com/admin) gets the deal too. If that fails the
  // card is still in Asana, and "Pull from Asana" on the desk picks it up.
  const deskDb = (env as unknown as { DB?: Db }).DB;
  if (deskDb) {
    // The desk gets the application's own details directly (who to contact, what they want, how much, and their
    // Drive folder), so the deal is complete from the start and nobody has to open Asana to find them.
    const wants = [pick("model"), pick("services"), pick("interest"), pick("ask")].find(Boolean) || "";
    await syncCard(deskDb, {
      gid: task.gid, name: title, notes: notes(), url: task.url, path: form.id, waitingOn: "Souq",
      sectionGid: officeHours?.qualified ? SECTIONS.introCall : SECTIONS.new,
    }, "Website", {
      extra: {
        contact_name: person || null,
        contact_email: /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(answers.email || "").trim()) ? String(answers.email).trim().toLowerCase() : null,
        ask: wants.replace(/\s+/g, " ").slice(0, 300) || null,
        amount: form.id === "funding" ? parseAmount(answers.amount) ?? null : null,
        drive_url: folderId ? folderUrl(folderId) : null,
      },
    }).catch((e) => console.error("deal desk add failed", e));
    // A funding application is a capital request: it goes into the Capital stream as "Requested".
    if (form.id === "funding") {
      try {
        const deal = await deskDb.prepare("SELECT id FROM deals WHERE asana_gid = ?").bind(task.gid).first<{ id: string }>();
        if (deal) {
          await createRequest(deskDb, {
            deal_id: deal.id, kind: "application", amount: parseAmount(answers.amount) ?? null,
            purpose: /services|payroll/i.test(pick("model")) ? "services" : "inventory",
            title: String(answers.useOfFunds || "").replace(/\s+/g, " ").trim().slice(0, 160) || `Funding application: ${pick("model") || "working capital"}`,
          }, "Website", "website");
        }
      } catch (e) { console.error("capital request add failed", e); }
    }
  }

  // 3PL: the 3PL lead gets the brand's Drive folder (intake, cover sheet, and their uploads).
  // A sharing failure shouldn't fail the submission; it's noted on the card instead.
  if (form.id === "3pl-onboarding" && folderId) {
    const owner = threePlOwner();
    await shareFolder(folderId, owner.email, `New 3PL intake: ${company}. Their files will land in this folder.`).catch(async (e) => {
      console.error("3pl folder share failed", e);
      await comment(task.gid, `Couldn't share the Drive folder with ${owner.email} automatically. Share it by hand: ${folderUrl(folderId)}`).catch(() => {});
    });
  }

  // Ping Viktor in #souq-pipeline about every new submission (card and folder links only).
  await enqueue(env, waitUntil, { kind: "newSubmission", taskGid: task.gid, company, choice: form.choice, cardUrl: task.url, folderId: folderId || undefined });

  // Qualified office hours: the founder's next move is to pick a time.
  if (officeHours?.qualified) await setWaitingOn(task.gid, "Founder").catch((e) => console.error("waiting-on update failed", e));

  // 3. Cover sheet: public background on the company and founders, saved to
  //    the folder and linked on the card.
  // 4. For funding requests, the quick-look review.
  //    Both take minutes, so they go to the jobs queue (see _lib/jobs.ts).
  //    Office hours only get one when they qualify, so it's ready for the call.
  if (folderId && (!officeHours || officeHours.qualified)) {
    await enqueue(env, waitUntil, { kind: "coverSheet", taskGid: task.gid, folderId, company, path: form.id, applicationText: fullText, answers });
  }
  if (form.id === "funding") {
    await enqueue(env, waitUntil, { kind: "quickLook", taskGid: task.gid, applicationText: fullText });
  }

  await emailFounder(form.id, answers, officeHours?.qualified ? BOOKING_URL : undefined, tplUpload || undefined);
  if (tplUpload) {
    return json(200, {
      ok: true,
      next: {
        title: "Got it. One more step.",
        body: "Upload your product list. If you have them, add the last 3 months of shipments and your carrier rate card too, and we'll run a shipping cost comparison. We've also emailed you this link, so you can come back to it.",
        link: tplUpload,
        linkLabel: "Upload your files",
      },
    });
  }
  if (officeHours?.qualified) {
    return json(200, {
      ok: true,
      next: {
        title: "You're a fit for office hours.",
        body: "Pick a 20-minute slot with the Souq team. We've also emailed you this link.",
        link: BOOKING_URL,
        linkLabel: "Pick a time",
      },
    });
  }
  return json(200, { ok: true });
};

/** "We got it" email to the founder. Never blocks or fails the submission. */
async function emailFounder(path: PathId, answers: Answers, bookingUrl?: string, uploadUrl?: string) {
  const email = confirmationFor(path, answers, { bookingUrl, uploadUrl });
  if (!email) return;
  await sendEmail(email).catch((e) => console.error("confirmation email failed", e));
}
