// The souq-jobs Worker: runs the slow work the site queues up (cover sheets,
// quick looks, underwriting drafts). See functions/_lib/jobs.ts.
//
// Deploy with `pnpm jobs:deploy`. It needs the same secrets as the site
// (Claude, Google Drive, Asana); set them with
// `wrangler secret put <NAME> -c jobs/wrangler.toml`.

// It is also the Deal Desk's clock: once an hour it asks the site to check
// everyone's email and new calls (functions/api/desk-cron.ts). All it holds
// for that is the site's address and CRON_KEY; the checking happens on the site.

import { bindEnv } from "../functions/_lib/env.js";
import { runJob, type Job } from "../functions/_lib/jobs.js";

export default {
  async queue(batch: MessageBatch<Job>, env: Record<string, unknown>) {
    bindEnv(env);
    for (const msg of batch.messages) {
      console.log("job start", msg.body.kind, msg.body.taskGid, `attempt ${msg.attempts}`);
      // runJob reports its own failures on the Asana card and doesn't throw,
      // so a job is never retried into a duplicate comment.
      await runJob(msg.body);
      msg.ack();
      console.log("job done", msg.body.kind, msg.body.taskGid);
    }
  },
  async scheduled(_event: ScheduledController, env: Record<string, unknown>) {
    const site = String(env.SITE_URL || "").replace(/\/+$/, "");
    const key = String(env.CRON_KEY || "");
    if (!site || !key) { console.log("desk check skipped: SITE_URL or CRON_KEY isn't set on the Worker"); return; }
    try {
      const res = await fetch(`${site}/api/desk-cron`, { method: "POST", headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(240_000) });
      console.log("desk check", res.status, (await res.text()).slice(0, 500));
    } catch (e) {
      console.error("desk check failed", e);
    }
  },
} satisfies ExportedHandler<Record<string, unknown>, Job>;
