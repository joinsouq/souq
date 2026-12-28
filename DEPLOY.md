# Deploying the Souq site on Cloudflare

The site has two parts in the Souq Cloudflare account:

| Part | What it is | Where the code is |
| --- | --- | --- |
| **souqweb** (Pages project) | The website plus the `/api/*` routes: forms, document upload, Asana webhook | `artifacts/souq-capital`, `functions/`, `wrangler.toml` |
| **souq-jobs** (Worker) | The slow work: cover sheets, quick looks, underwriting drafts | `jobs/`, `functions/_lib/jobs.ts` |

They talk through a queue called `souq-jobs`. Pages Functions can only run background work for 30 seconds after answering the browser, and a Claude cover sheet or underwriting draft takes minutes, so the site puts those on the queue and the Worker picks them up (up to 15 minutes each).

## One-time setup

Run these from the repo folder on your own machine.

```sh
pnpm install
npx wrangler login                       # sign in with amna@joinsouq.com
export CLOUDFLARE_ACCOUNT_ID=4890f78e2c1eb373783092cacc38d1d2   # the Souq account
npx wrangler queues create souq-jobs
```

### Secrets

Neither the site nor the jobs Worker has its keys yet. They're on Vercel, but marked sensitive there, so Vercel won't show or export them. Get each one from its source:

| Secret | Where to get it | Site | Worker |
| --- | --- | --- | --- |
| `ANTHROPIC_API_KEY` | console.anthropic.com > API keys | yes | yes |
| `GOOGLE_SERVICE_ACCOUNT_KEY` | Google Cloud > the service account > Keys (the whole JSON file) | yes | yes |
| `ASANA_TOKEN` | Asana > My settings > Apps > Developer apps (personal access token) | yes | yes |
| `RESEND_API_KEY` | resend.com > API keys | yes | no |
| `INTAKE_SECRET` | Any long random string (`openssl rand -hex 32`). A new one means upload links sent from the old site stop working. | yes | no |
| `SOUQ_FILTER_SKILL` | Optional fallback; the skill is normally read from Drive | optional | optional |
| `SLACK_WEBHOOK_URL` | Slack incoming webhook for #souq-pipeline (see "Viktor in Slack" below). Optional; without it nothing is posted. | no | yes |

Put them in a file called `.dev.vars` in the repo folder (git ignores it), one per line:

```
ANTHROPIC_API_KEY=...
ASANA_TOKEN=...
RESEND_API_KEY=...
INTAKE_SECRET=...
GOOGLE_SERVICE_ACCOUNT_KEY={"type":"service_account",...whole JSON on one line...}
GOOGLE_DRIVE_ID=0AGWIUuKOfejeUk9PVA
ASANA_PROJECT_ID=1218558274599091
ASANA_ASSIGNEE_ID=1217275819355125
EMAIL_REPLY_TO=amna@joinsouq.com
```

Then load them into both. Keep the file only if you want to run the site locally with `pnpm pages:dev`; otherwise delete it.

```sh
npx wrangler pages secret bulk .dev.vars --project-name souqweb
npx wrangler secret bulk .dev.vars -c jobs/wrangler.toml
```

The Worker only uses the Claude, Google and Asana values; the extra ones don't hurt.

**Email sender:** the code sends from `Souq <hello@joinsouq.com>` unless `EMAIL_FROM` says otherwise. That only works once joinsouq.com is verified in Resend (resend.com > Domains > Add joinsouq.com, then add the DNS records it gives you in Cloudflare > joinsouq.com > DNS). Until then, Resend only delivers to your own address.

### Deploy the Worker, then the site

```sh
pnpm jobs:deploy
```

Then deploy the site:

```sh
pnpm pages:deploy
```

The site must be redeployed after the queue exists, so it picks up the `JOBS` queue binding from `wrangler.toml`.

Run `pnpm pages:deploy` from the `souq-v2` branch: that's the project's production branch, so it updates souqweb.pages.dev.

### Deploy on push (after the first deploy)

The site deploys itself from GitHub. The souq-jobs Worker doesn't, so `.github/workflows/deploy-cloudflare.yml` deploys it on every push to `souq-v2`. It needs one GitHub secret:

1. Cloudflare dashboard > My Profile > API Tokens > Create Token > "Edit Cloudflare Workers" template. Set Account Resources to the Souq account, and add the permission Account > Queues > Edit. Create it and copy the token.
2. GitHub > joinsouq/souq > Settings > Secrets and variables > Actions > New repository secret: name `CLOUDFLARE_API_TOKEN`, paste the token.

App secrets (Claude, Google, Asana, Slack) still go in with `wrangler secret put`; they live in Cloudflare and stay set across deploys.

**Plan note:** the Worker allows up to 5 minutes of CPU per job (`[limits] cpu_ms` in `jobs/wrangler.toml`), which needs the Workers Paid plan ($5/month). On the free plan, deploys with that setting fail, and the 10 ms CPU limit is too low for reading uploaded spreadsheets anyway.

## Test before switching the domain

On `souqweb.pages.dev`, with `pnpm jobs:logs` running in a second terminal:

1. **Funding application.** Submit one with a test company name. Check: confirmation email arrives, Asana card in Customer Pipeline > New, Drive folder with the application, then within a few minutes a "Quick look" comment and a "Cover sheet ready" comment with a Doc link.
2. **Accelerator application.** Same checks, minus the quick look.
3. **Document upload.** Open the upload link from the funding card, get the emailed code, upload a couple of files, finish. Check: receipt email, card moves to Diligence, then within a few minutes the underwriting draft Doc and comment.
4. **Asana trigger.** Move a test card to "Documents requested" and check the founder email goes out.

The logs should show `job start` and `job done` for each queued job. Delete the test cards and Drive folders afterwards.

## Switch joinsouq.com

1. Cloudflare dashboard > Souq account > Workers & Pages > **souqweb** > **Custom domains**.
2. Add `joinsouq.com`, then `www.joinsouq.com`. Cloudflare updates the DNS records itself since the domain is in the same account. It replaces whatever the records point to now.
3. Open `https://joinsouq.com` and `https://www.joinsouq.com` and check both load the new site.

## Point Asana at the new domain

1. Open `https://joinsouq.com/api/asana-setup` once. It registers the webhook for the new address.
2. Remove the old webhook that points at the Vercel address, so moves aren't sent twice. Ask Claude to list the project's webhooks, or use the Asana API: `GET /webhooks?workspace=<id>&resource=<project id>`, then `DELETE /webhooks/<gid>` for the Vercel one.

## Day to day

- `pnpm jobs:logs` shows the jobs Worker live.
- If a cover sheet or memo never shows up, the card gets a "didn't run" comment and the error is in the Worker's logs (dashboard > souq-jobs > Observability).
- Change anything in `functions/_lib/` that jobs use (coversheet, underwrite, services)? Redeploy both: `pnpm jobs:deploy` and the site.

## Deal Desk (joinsouq.com/admin)

The team's deal tracker: every deal, its stage, whose move it is, deadlines, notes. Only the people in `ADMIN_EMAILS` can open it, and they sign in with Google.

What it does:

- **The list** shows open deals with amount, stage, whose move, deadline, owner and next step, plus a strip of what's overdue, due in two weeks, or due a second look. Clicking "Needs reply" or "Waiting on them" on a row hands the move to the other side.
- **A deal** saves as you go: stage, whose move, owner, deadline (with 3 day / 1 week / 2 week shortcuts), amount, next step, summary, notes. Passing a deal asks why (saved as a note) and when to revisit. Prev and Next (or the arrow keys) step through the list, and every deal has its own link.
- **Draft a follow-up** asks Claude for a reply written from the deal's details and notes (it uses the site's `ANTHROPIC_API_KEY`). The draft is shown to copy or open in your email. The site never sends it.
- **More** has the deal review rundown (copies the pipeline as text), a spreadsheet download of the current view, and Pull from Asana.
- Shortcuts: `/` search, `n` new deal, `Esc` close.

| Piece | Where it is |
| --- | --- |
| The page | `artifacts/souq-capital/src/pages/Admin.tsx` |
| The API (`/api/admin/*`) | `functions/api/admin/[[route]].ts` |
| Sign-in and deal logic | `functions/_lib/adminAuth.ts`, `functions/_lib/deals.ts` |
| The database | `souq-deals` (Cloudflare D1), bound as `DB` in `wrangler.toml`; tables in `migrations/` |
| Tests | `pnpm test` |

### One-time setup

The database already exists in the Souq Cloudflare account with its tables. What's left is the Google sign-in and the team list.

1. **Google sign-in client.** In console.cloud.google.com, signed in as a joinsouq.com admin, pick the Souq project (the one that has the Drive service account).
   - APIs & Services > OAuth consent screen: User type **Internal** (only accounts in Souq's Google Workspace can sign in at all). If someone's Souq address is in a different Workspace (for example a souq.capital account that isn't under the same Google admin), choose **External** and publish the app instead; `ADMIN_EMAILS` is still the gate. App name "Souq Deal Desk".
   - APIs & Services > Credentials > Create credentials > OAuth client ID > **Web application**. Under "Authorized JavaScript origins" add `https://joinsouq.com`, `https://www.joinsouq.com`, `https://souqweb.pages.dev` and `http://localhost:8788`. No redirect URIs.
   - Copy the **Client ID** (ends in `.apps.googleusercontent.com`). The client secret isn't used.
2. **Tell the site.** The client ID is already in `wrangler.toml` under `[vars]` (project `crafty-shield-512200-c5`, client "Souq Deal Desk (web)"). The Google app is in Testing mode, so only its listed test users can sign in: add anyone new under Google Auth Platform > Audience as well as in `ADMIN_EMAILS`.

   ```sh
   npx wrangler pages secret put ADMIN_EMAILS --project-name souqweb       # comma-separated, the exact Google addresses people sign in with
   ```

   `INTAKE_SECRET` (already set) signs the sign-in session. Changing it signs everyone out.
3. **Deploy** (push to `souq-v2`), open `/admin`, sign in, and press **Pull from Asana** once to bring in the open Customer Pipeline cards.

To add or remove someone, set `ADMIN_EMAILS` again and redeploy. Removal takes effect on their next click.

### Email

Each person can connect their own Gmail from the desk's **Inbox** tab. The desk then:

- links emails from a deal's contact to that deal, and shows them on the deal for the team (who it's with, subject, a one-line preview);
- queues other emails that someone outside the team wrote to that person in their Inbox tab, private to them, sorted into **Needs your reply** and **Waiting on them**, to add as a deal, link, or dismiss;
- flips "whose move" when a linked thread gets new mail (they wrote: ours; we wrote: theirs), on the desk and on the Asana card;
- saves a drafted reply to that person's Gmail drafts. It has no permission to send.

What never reaches the Inbox tab: Gmail's Promotions, Social, Forums and Updates categories, automated senders (no-reply, security, receipts), mass mail (anything with an unsubscribe header, bulk or auto-submitted), and dated reports that keep coming (three or more emails with the same subject once dates and numbers are taken out, such as daily snapshots). Reports are never linked to a deal either, even from a deal's contact. What is kept but folded away under "Kept out of your way": mail the person is only copied on, and emails Claude judged not to be about a deal. "Hide this sender" keeps one sender out for good (table `mail_mutes`). Only "Needs your reply" counts toward the badge.

A thread is linked to a deal by its contact's email, or by name: the sender's name, their own domain, or a Gmail-style mailbox name has to be the company name (or one begins with the other), and only one open deal may fit. If the deal had no contact email, the sender becomes its contact.

**Claude reads the text of recent email.** The desk looks back two weeks. When a mailbox is checked, the text of two kinds of thread goes to Claude: email a person wrote directly to the mailbox's owner that isn't on a deal yet (to decide new deal / about an existing deal / neither, and whether it needs a reply), and email linked to a deal that has changed since it was last read (to note where it stands and the one thing still outstanding, and on whose side). The text is held for that request only and is never stored. What is stored is Claude's short notes (`gist`, `owe`, `owe_side`, `guess_why`). Notes on a deal's emails are visible to the whole team, like the thread's subject line. Notes on unlinked email stay private to the mailbox's owner. Follow-up drafts are given the notes for that deal.

**The brief** at the top of the Today tab ("From your emails") is assembled from those notes with no further call to Claude: what we still owe, who replied, companies that look new, and who to chase. "Already done" ticks an item off and stops it being raised again.

Code: `functions/_lib/mail.ts`, tables in `migrations/0002_mail.sql` and `migrations/0003_mail_relevance.sql` and `migrations/0004_mail_reading.sql` (all already applied to `souq-deals`).

Already done in Google Cloud (project `crafty-shield-512200-c5`): the app is **Internal** (only accounts in Souq's Google Workspace), the Gmail API is on, and the client's redirect URIs are set. The one thing left:

1. Google Cloud console > Google Auth Platform > Clients > "Souq Deal Desk (web)" > **Add secret**, and copy the new client secret.
2. `npx wrangler pages secret put GOOGLE_CLIENT_SECRET --project-name souqweb` and paste it.
3. Push/deploy. Each person then opens the desk > Inbox > **Connect Gmail**.

If Google blocks the consent screen with "access blocked" for Gmail, the Workspace admin needs to allow it once: admin.google.com > Security > API controls > App access control > mark "Souq Deal Desk" as trusted.

Mailboxes are checked when their owner opens the desk and from "Check email now". There's no background schedule yet.

### Ask (the Claude chat)

The **Ask** tab is a chat with Claude that looks at one client at a time. Pick a client on the left and Claude is given, for that client only:

- the desk record, notes and history;
- what was noted from the emails linked to the deal;
- the Asana card's description and comments;
- the files in the client's Drive folder (the deal's "Drive link"), including subfolders such as `Documents`.

Claude doesn't open every file on every question. With more than four readable files it first picks the ones the question needs (at most six), and files opened earlier in a conversation stay open for follow-ups. PDFs, images, Google Docs and Sheets, Word, Excel, CSV and text can be read; each answer lists what was read and anything that couldn't be.

The scoping is done in code, not by asking Claude nicely: the only files it can be handed are the ones listed in that client's own folder (`filesToOpen` in `functions/_lib/chat.ts`), so nothing written in a document or typed in a question can pull in another client's files. It is read-only: it can't send email or change the desk, Drive or Asana.

**Souq's skills are connected.** When a question is that kind of work, the same quick first pass that chooses files also chooses one of the skills in the `_Souq skills` folder of the Souq Clients drive, and its text (SKILL.md plus its bundled files) is given to Claude for the rest of that conversation: `souq-underwriting` (which includes the due diligence checklist, verification sources and the applicant request packet), `souq-proposal`, and `souq-submission-filter`. Each answer says when a skill was used. Edit the files in Drive and Ask picks the change up within ten minutes; no deploy needed. Only those three names can be loaded (`SKILLS` in `functions/_lib/chat.ts`); add a new skill there. Ask can't search the web or save files, so public-record checks the underwriting skill calls for are listed as not done. The full underwriting memo (with web checks, saved to the client's folder) is still the automatic run when a founder's documents come in.

"All clients" answers across the desk from records and email notes, with no documents.

A deal with no Drive link gets folders from the Souq Clients drive with the company's name offered as candidates; "Use this" saves it as the deal's Drive link. A Drive link that points at one Google Doc gives Claude that one document. Files must be reachable by the site's Google service account (the same one the upload flow uses), which means inside the Souq Clients shared drive.

Conversations are not stored: they live in the browser tab and clear when the desk is closed. An answer worth keeping can be saved from under it: to the deal's notes, or as a Google Doc in the client's Drive folder. Document contents go to Claude to answer the question and are not kept by the site. No new secrets or tables: it uses `ANTHROPIC_API_KEY`, `GOOGLE_SERVICE_ACCOUNT_KEY`, `GOOGLE_DRIVE_ID` and `ASANA_TOKEN`, which the site already has.

Code: `functions/_lib/chat.ts` (what Claude is shown and allowed to open), `chat` routes in `functions/api/admin/[[route]].ts`, reader shared with underwriting in `functions/_lib/underwrite.ts`.

### Background check (hourly)

So the desk is current before anyone opens it, the `souq-jobs` Worker rings a bell once an hour (`[triggers]` in `jobs/wrangler.toml`): it calls `POST /api/desk-cron` on the site, and the site checks every connected mailbox and reads new calls. The Worker holds nothing but the site's address and a key. One-time setup, three commands, from the repo folder:

1. `openssl rand -hex 24` and copy what it prints.
2. `npx wrangler pages secret put CRON_KEY --project-name souqweb` and paste it.
3. `npx wrangler secret put CRON_KEY -c jobs/wrangler.toml` and paste the same value.

Then push (the Worker redeploys itself on push; or `pnpm jobs:deploy`). Until `CRON_KEY` is set in both places, `/api/desk-cron` answers 404 to everyone and nothing runs in the background; the desk still checks when someone opens it. `pnpm jobs:logs` shows a `desk check 200 {...}` line each hour with counts only. The address the Worker calls is `SITE_URL` in `jobs/wrangler.toml`.

### Calls (Granola)

What gets promised on a call reaches the deal it was about. Claude reads Granola's own summary of each new call against the list of deals, and files per deal: one line on the deal's history, and the follow-ups ("We owe: send the agreement", "They owe: share Shopify access"). Follow-ups show on the deal under **From calls** and on the Today brief until someone ticks them off. An internal call that covers several deals files follow-ups on each. A call's text is read and dropped: only the follow-ups, the history line, and the note's id and title are stored (tables `followups` and `calls`).

Two ways in:

- **Paste** (works now): on any deal, From calls > Paste call notes.
- **Automatic** (needs Granola's API, which is on their Business and Enterprise plans): in the Granola desktop app, Settings > Connectors > API keys > Create new key, with the Personal notes scope. Then `npx wrangler pages secret put GRANOLA_API_KEY --project-name souqweb` and paste it. New and edited notes are then read on the hourly check and when the desk opens.

The key reads every note its owner can see, so the summary of every call in the last two weeks goes to Claude to decide whether it's about a deal, including calls that aren't Souq's. To limit that, keep Souq calls in one Granola folder and set its id: `npx wrangler pages secret put GRANOLA_FOLDER_ID --project-name souqweb` (looks like `fol_` plus 14 characters). Then only that folder is ever read.

Code: `functions/_lib/calls.ts`.

### Fill in missing details

More > **Fill in missing details** (also offered at the top of Today when deals are thin). For each open deal Claude reads the Asana card and comments, the email notes, call follow-ups and the application in the Drive folder, and suggests what's blank: owner, contact, ask, amount, next step, deadline, and a Drive folder for deals that link to none or to a single document. Nothing is saved until someone accepts a suggestion; each one passes the same checks as something typed on the desk (an owner has to be on the team, a deadline has to be a date), and Claude is told to leave a detail out rather than guess. Code: `functions/_lib/tidy.ts`, `suggestFor` in `functions/_lib/deskwork.ts`.

### What no longer needs Asana

- **New applications land on the desk complete.** The website hands the desk the founder's own answers (contact, email, what they want, the amount for funding, and their Drive folder), not what can be read back off the Asana card.
- **Document requests are sent from the desk.** Moving a deal to Documents requested emails the founder their private upload link, once per deal. The desk sends it itself when it has the link and a contact email. While the deal still has an Asana card, the card is marked as sent before it moves, which is what stops Asana's own trigger sending a second email; if the card can't be marked, the desk sends nothing and Asana's trigger does it, as before. Code: `requestDocs` and `sendDocsRequest` in `functions/_lib/deskwork.ts`.

What still depends on Asana, so it can't be switched off yet: the website creates the Asana card first and fails the submission if it can't; the founder's upload link is tied to the card's id; and the cover sheet, quick look, underwriting memo and Viktor all post their results as comments on the card. Retiring Asana means moving those three onto the deal.

### Deals added by hand

Adding a deal on the desk gives it what a website application gets: a folder in the Souq Clients drive, an Asana card, and for Capital, Accelerator and 3PL the founder's private upload link. Capital and Accelerator also get a cover sheet a few minutes later. Nothing is emailed to the founder, no one is pinged in Slack, and there's no quick look, since there are no application answers to look at.

- **Document upload page** on a deal (and on its request in the Capital tab) has **Copy upload link**, to send it yourself, and **Email it to them**, which sends the desk's email once and moves the deal to Documents requested.
- **Dragging a card on the Capital tab** moves the request, like the buttons do. Dropping it on Docs requested asks first, then sets up whatever is missing and emails the upload link. Dropping on Approved or Money sent opens the request to enter the amount. The rules are in `artifacts/souq-capital/src/lib/capitalDrop.ts`.
- **A deal without an upload page** (added before this, or Drive or Asana was down) has **Set up upload page**. It only makes what's missing, so it's safe to press again. Moving a deal to Documents requested sets it up first too.
- **The page emails its code to the contact on the Asana card**, so changing the contact on the desk changes it on the card.
- The card's first line links back to its deal. That's what stops Asana's "new card" message from adding the client a second time.

Code: `functions/_lib/setup.ts`, and `setUpDeal` in `functions/_lib/deskwork.ts`.

### How it stays in step with Asana (until Asana is retired)

- A website application creates the Asana card as before, and the deal on the desk.
- Changing a deal's stage or whose move it is on the desk moves the Asana card too, so the founder's progress page stays right. Moving a deal to **Documents** moves the card to "Documents requested", which emails the founder their upload link (the desk asks first).
- Moving a card in Asana moves the deal. A card made by hand in Asana shows up on the desk.
- Every time the desk is opened it checks the Asana board and brings itself in line: column, "Waiting on", and (where the desk has none) assignee and due date. "Sync with Asana" in the More menu does the same on demand.
- The desk's columns are Asana's, in the same order: New, Intro call, Documents requested, Diligence, Proposal, Live, Parked, Rejected (Asana's "Reject"), plus Signing once a deal reaches it.
- A deal added on the desk (by hand or from the Inbox) gets an Asana card too, in the matching column. See "Deals added by hand".

Everything else on a deal (ask, deadline, owner, next step, notes) lives only on the desk.

### Changing the tables

Add a new file to `migrations/` (`0002_...sql`), then `pnpm deals:migrate`. To try it locally first: `npx wrangler d1 migrations apply souq-deals --local`, then `pnpm pages:dev` and open `http://localhost:8788/admin` (put `GOOGLE_CLIENT_ID` and `ADMIN_EMAILS` in `.dev.vars`).

### Comments and to-dos

Every deal (accelerator, 3PL, services, capital) opens on an Activity tab, with Emails and Details beside it.

- **Comments.** Anyone on the desk can comment. Type @ and a teammate's name to mention them; it shows on their Today view under "Mentioned you". You can edit or delete your own comments (a deletion leaves "Deleted a comment" in the history), and anyone can pin a comment to the top of the deal. Comments and automatic changes (stage, owner) are kept apart; "Everything" shows both.
- **To-dos.** Add one with who it's for and when it's due. Anyone can tick one off, reassign it or change the date; ticking it off writes "Done: ..." to the history, and only the person who added a to-do can delete it. Follow-ups Claude pulls from call notes sit in the same list. Each person's open to-dos across all deals are on their Today view.
- **The Board** has a filter by type (Accelerator, 3PL, Services, Other), shows open to-dos (☐) and comments (💬) on each card, and has "+ Add a deal" at the bottom of each column, which starts the deal in that column.

Comments stay on the desk and are not copied to Asana. Tables: `deal_events` and `followups` (migration `0009_teamwork.sql`).

### Capital (requests for money)

The Capital tab is the funding pipeline. Funding deals live there, not on the Board. It tracks every request for money from the ask to the wire: a brand's first funding application and each later draw from a brand Souq already funds. A request moves through Requested, Docs requested, Due diligence, Approved, Money sent, or it is Declined. Every move is written to the client's history with who made it.

- **A first application keeps its deal in step.** Docs requested moves the deal to Documents requested, which emails the founder their upload link once (exactly as moving the deal does) and moves the Asana card. Due diligence moves it to Diligence, Money sent makes it Live, Declined rejects it. Moving the deal in Asana moves the request the same way.
- **A draw on a brand already funded** leaves the deal Live. Docs requested emails the founder the same private upload page with a note about this request. When they press "Send to Souq", the draw moves to Due diligence, the card stays in Live, and the underwriting draft runs as usual.
- **A funding deal added on the desk** (by hand or from the Inbox) starts its first request on its own, the same as one from the website.

- **New funding applications** from the website land in Requested on their own. Anything else is logged with "New request".
- **The desk only keeps the record.** It never moves money. "Money sent" means someone recorded that the wire went out, with the amount and the day.
- **Who can decide.** Anyone on the desk can log a request and start due diligence. To limit approving, declining and marking money sent to named people, set `CAPITAL_APPROVERS` to their sign-in emails, comma separated: `npx wrangler pages secret put CAPITAL_APPROVERS --project-name souqweb`. Leave it unset and everyone on the desk can decide. Only emails that are also in `ADMIN_EMAILS` count.
- **Their own workbook.** Each request can carry a link to the client's request sheet (the model with costs, revenue and profit share). The numbers stay in that sheet; the desk holds the status, the amounts asked, approved and sent, and the dates.
- **Ask** knows a client's requests and where each one stands, so due diligence on a draw can run there with the underwriting skill.
- **Spotted in email.** When Claude reads a client's emails (in any connected Gmail) it also notes whether they are asking Souq for money, how much and for what. Those asks show at the top of the Capital tab, to log as a request in one click or set aside. Each request also lists the emails with that client. Safeer connects his own Gmail from the Capital tab or the Inbox; only he can approve that with Google.

- **Portfolio.** The Capital tab's Portfolio view replaces the "Souq Capital Planning" sheet's Capital Needs and Companies tabs. Every funding is a request at Money sent, marked one-time or revolver, with ticks for the signed agreement and the UCC filing. Each funded company has a health (Maintain, Monitor closely, At risk, Sunset, To decide), a note, and an access checklist (Shopify, QuickBooks, bank read-only, accountant). "Export to spreadsheet" downloads every funding as a CSV at any time. Editing works like the sheet: "Record a funding" adds money already sent in one step (a new company name adds the company), "Save and add another" keeps the company for the next row, and an open company's fundings can be changed in place (date, name, amount, type, agreement, UCC, notes), saving on Enter or when you click away. Rows can be removed, and every add, change and removal is written to the company's history. Recording, changing an amount or date sent, and removing a funding are for the capital approvers; anyone on the desk can tick paperwork, write notes, set health and add a company. The sheet was imported once on Dec 17, 2026; record new fundings on the desk, not in the sheet. Investors stay in the sheet.

Table: `capital_requests` (migration `0006_capital.sql`). Portfolio fields: migration `0008_portfolio.sql`. Money asks live on `mail_threads` (migration `0007_capital_mail.sql`).

## Viktor in Slack

Each underwriting draft is posted to #souq-pipeline with its verdict, the Doc link and the Asana card. Reply in that message's thread and tag @Viktor to talk through or edit the draft.

Every new submission from the website (everything except community sign-ups) is posted there too, tagging Ahmad and Viktor, with the Asana card and the client's Drive folder. Viktor replies in the thread with a short summary.

Comments on Asana cards work too: write `@viktor` in a comment on any Customer Pipeline card and it's posted to #souq-pipeline, tagging Viktor, with the card and the client's Drive folder. Viktor answers in the thread and posts his answer back on the card. The card gets a "Sent to Viktor" comment so you know it went through.

1. In Souq's Slack, create a **private** channel called `#souq-pipeline` (the drafts are need-to-know).
2. Go to api.slack.com/apps > Create New App > From scratch, name it "Souq Pipeline", pick the Souq workspace.
3. Incoming Webhooks > turn on > Add New Webhook to Workspace > pick #souq-pipeline. Copy the URL.
4. `npx wrangler secret put SLACK_WEBHOOK_URL -c jobs/wrangler.toml` and paste the URL. Then push to `souq-v2` (or run `pnpm jobs:deploy`).
5. Invite Viktor to #souq-pipeline (`/invite @Viktor`).
6. In Viktor's dashboard > Integrations, connect Google Drive with an account that can open the Souq Clients shared drive, so he can read and edit the drafts.
7. Also connect Asana there (shared with the workspace), so he can read cards and post his answers back.
8. After deploying, open `/api/asana-setup` once on the address Asana's webhook already uses. It replaces the webhook with one that also reports comments.
