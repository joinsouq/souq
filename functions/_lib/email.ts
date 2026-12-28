// Confirmation emails to founders, sent through Resend (resend.com).
//
// Settings (Vercel environment variables):
//   RESEND_API_KEY   required; without it no email is sent and nothing breaks
//   EMAIL_FROM       e.g. "Souq <hello@joinsouq.com>" (the domain must be verified in Resend)
//   EMAIL_REPLY_TO   where founder replies go, e.g. "hello@joinsouq.com"
//
// To change what an email says, edit the text below.

import type { PathId } from "../../artifacts/souq-capital/src/intake/forms.js";

type Email = { to: string; subject: string; paragraphs: string[]; footer?: string };

const FORM_FOOTER = "You're getting this because you filled out a form at joinsouq.com.";
/** For the document emails: a client added on the Deal Desk never filled out a form. */
const CLIENT_FOOTER = "You're getting this because you've been in touch with Souq (joinsouq.com).";

const SIGN_OFF = "The Souq team";

export async function sendEmail({ to, subject, paragraphs, footer }: Email): Promise<void> {
  const key = process.env.RESEND_API_KEY;
  if (!key) return; // email not set up yet: skip quietly
  const text = [...paragraphs, SIGN_OFF].join("\n\n");
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: process.env.EMAIL_FROM || "Souq <hello@joinsouq.com>",
      to: [to],
      reply_to: process.env.EMAIL_REPLY_TO || undefined,
      subject,
      text,
      html: toHtml(paragraphs, footer),
    }),
  });
  if (!res.ok) throw new Error(`Resend ${res.status}: ${await res.text()}`);
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function toHtml(paragraphs: string[], footer = FORM_FOOTER): string {
  const body = paragraphs
    .map((p) => {
      // Lines starting with "• " become a list.
      const lines = p.split("\n");
      if (lines.every((l) => l.startsWith("• "))) {
        return `<ul style="margin:0 0 16px;padding-left:20px">${lines.map((l) => `<li style="margin:0 0 4px">${esc(l.slice(2))}</li>`).join("")}</ul>`;
      }
      return `<p style="margin:0 0 16px">${esc(p).replace(/\n/g, "<br>")}</p>`;
    })
    .join("");
  return `<!doctype html><html><body style="margin:0;padding:0;background:#ffffff">
<div style="max-width:560px;margin:0 auto;padding:32px 24px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;font-size:15px;line-height:1.55;color:#111111">
<p style="margin:0 0 28px;font-size:20px;font-weight:600;letter-spacing:-0.02em">Souq</p>
${body}
<p style="margin:24px 0 0">${SIGN_OFF}</p>
<p style="margin:32px 0 0;font-size:12px;color:#888888">${footer}</p>
</div></body></html>`;
}

/** What to call someone: the name they go by when it's in quotes (Muhammad "Mojo" Joyo), else their first name. */
const firstName = (name: string) => name.match(/["\u201C]([^"\u201D]+)["\u201D]/)?.[1].trim() || name.trim().split(/\s+/)[0] || "there";
/** Ends a sentence after a company name without doubling the period in names like "Acme Co." */
const endStop = (s: string) => (s.endsWith(".") ? s : `${s}.`);

/** The "we got it" email for each website form. */
export function confirmationFor(path: PathId, a: Record<string, string | string[]>, opts: { bookingUrl?: string; uploadUrl?: string } = {}): Email | null {
  const to = String(a.email || "").trim();
  if (!to) return null;
  const hi = `Hi ${firstName(String(a.name || ""))},`;
  const company = String(a.brand || a.company || "").trim();
  const reply = "If anything changes in the meantime, or you have a question, just reply to this email.";

  switch (path) {
    case "funding":
      return {
        to,
        subject: "We received your Souq Capital application",
        paragraphs: [
          hi,
          `Thanks for applying for funding from Souq Capital${company ? ` for ${endStop(company)}` : "."} Your application came through.`,
          "Here's what happens next:",
          "• We review every application and reply within a few business days.\n• If it looks like a fit, we'll email you to set up an intro call.\n• After the call, we'll send a proposal, then a private link where you can upload a short list of documents.",
          reply,
        ],
      };
    case "accelerator":
      return {
        to,
        subject: "We received your Souq Accelerator application",
        paragraphs: [
          hi,
          `Thanks for applying to the Souq Accelerator${company ? ` with ${endStop(company)}` : "."} Your application came through.`,
          "We work with a small group of brands at a time, so we read every application closely. If it looks like a fit, we'll reach out to set up a conversation, and after that we'll send a private link where you can upload a short list of documents.",
          reply,
        ],
      };
    case "service": {
      const services = Array.isArray(a.services) ? a.services.join(", ") : "";
      return {
        to,
        subject: "We received your request",
        paragraphs: [
          hi,
          `Thanks for reaching out${services ? ` about ${services}` : ""}. Your request came through.`,
          "The lead for that service will email you to set up a short scoping call. On the call, they'll walk through your setup, then send you a scope and a quote.",
          reply,
        ],
      };
    }
    case "talk":
      // Qualified founders get the booking link; everyone else hears from the team.
      if (opts.bookingUrl) {
        return {
          to,
          subject: "Book your Souq office hours",
          paragraphs: [
            hi,
            `Thanks for telling us about ${company || "your business"}. You're a fit for office hours with the Souq team.`,
            `Pick a 20-minute slot here:\n${opts.bookingUrl}`,
            "Your answers mean we can skip the background and get straight to what you want to cover.",
            reply,
          ],
        };
      }
      return {
        to,
        subject: "We received your office hours request",
        paragraphs: [
          hi,
          `Thanks for telling us about ${company || "your business"}. Your answers came through.`,
          "The team will look them over and follow up by email with the best next step.",
          reply,
        ],
      };
    case "community":
      return {
        to,
        subject: "Welcome to the Souq community",
        paragraphs: [
          hi,
          "You're in. Thanks for joining the Souq community.",
          "We'll keep you posted on programming, the Summit, and resources from the team. Membership is free.",
          "If you ever want hands-on help, funding, or a single service, you can apply anytime at joinsouq.com/apply.",
        ],
      };
    case "3pl-onboarding":
      return {
        to,
        subject: "We received your Souq 3PL intake",
        paragraphs: [
          hi,
          `Thanks for sending your 3PL intake${company ? ` for ${endStop(company)}` : "."} It came through.`,
          "The fulfillment team will follow up within 1 to 2 business days with your proposal.",
          opts.uploadUrl
            ? `Next, upload your product list (SKU, name, size and weight) here. If you have them, add the last 3 months of shipments and your carrier rate card too, and we'll run a shipping cost comparison. It's private to you, and we'll email you a code to open it:\n${opts.uploadUrl}`
            : "If you have them, reply to this email with your product list (SKU, name, size and weight) and the last 3 months of shipments plus your carrier rate card. We use them to run a shipping cost comparison before the call.",
          reply,
        ],
      };
  }
}

/** Sent when a founder finishes the document upload page. */
export function documentsReceived(opts: { to: string; name: string; company: string; missing: string[]; link: string }): Email {
  const hi = `Hi ${firstName(opts.name)},`;
  const paragraphs = [hi, `Thanks, we received the documents and details${opts.company ? ` for ${endStop(opts.company)}` : "."}`];
  if (opts.missing.length) {
    paragraphs.push(
      "We still need these before we can finish the review:",
      opts.missing.map((m) => `• ${m}`).join("\n"),
      `You can add them anytime with the same private link:\n${opts.link}`,
    );
  } else {
    paragraphs.push("That's everything we need. The team will review it and come back to you with next steps.");
  }
  paragraphs.push("If you have a question, just reply to this email.");
  return { to: opts.to, footer: CLIENT_FOOTER, subject: "We received your documents", paragraphs };
}

/** Sent automatically when a funding card moves to "Documents requested". */
export function documentsRequest(opts: { to: string; name: string; company: string; link: string; needed: string[] }): Email {
  return {
    to: opts.to,
    footer: CLIENT_FOOTER,
    subject: "Next step: your documents for Souq",
    paragraphs: [
      `Hi ${firstName(opts.name)},`,
      `Thanks for taking the time to talk${opts.company ? ` about ${endStop(opts.company)}` : "."} The next step is a short list of documents so we can finish our review.`,
      opts.needed.map((n) => `• ${n}`).join("\n"),
      `Upload them here. It's private to you, and we'll email you a code to open it:\n${opts.link}`,
      "You can upload in more than one sitting. If you have a question, just reply to this email.",
    ],
  };
}

/** A brand Souq already funds asked for more: the same private upload page, for this request. */
export function drawDocumentsRequest(opts: { to: string; name: string; company: string; link: string; what: string; needed: string[] }): Email {
  return {
    to: opts.to,
    footer: CLIENT_FOOTER,
    subject: "Documents for your next Souq funding",
    paragraphs: [
      `Hi ${firstName(opts.name)},`,
      `Thanks for the request${opts.what ? ` for ${opts.what}` : ""}. To review it, please upload your latest documents on the same private page you used before:`,
      opts.needed.map((n) => `• ${n}`).join("\n"),
      `Upload them here. We'll email you a code to open it:\n${opts.link}`,
      "Anything you've already sent stays there, so just add what's new. If you have a question, reply to this email.",
    ],
  };
}

/** The one-time code that opens a founder's document page. */
export function accessCode(opts: { to: string; name: string; code: string }): Email {
  return {
    to: opts.to,
    footer: CLIENT_FOOTER,
    subject: `Your Souq code: ${opts.code.slice(0, 4)} ${opts.code.slice(4)}`,
    paragraphs: [
      `Hi ${firstName(opts.name)},`,
      "Here's your code to open your private document page:",
      `${opts.code.slice(0, 4)} ${opts.code.slice(4)}`,
      "It works for 10 minutes. If you didn't ask for it, you can ignore this email.",
    ],
  };
}
