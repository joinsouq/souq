// Server-side helpers for the intake flow: Google Drive (private file
// storage), Asana (the pipeline), Claude (the quick-look review), and signed
// links for the document upload page. Nothing here runs in the browser.

import { createHmac, timingSafeEqual } from "node:crypto";
import type { AsanaCard, Stage } from "./deals.js";

const env = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`Missing environment variable ${k}`);
  return v;
};

// ---------------------------------------------------------------- Drive

// Google access token, cached until shortly before it expires.
let cached: { token: string; expires: number } | null = null;

/**
 * Reads the service-account key. Tolerates a paste that contains more than
 * one key file back to back (an easy mistake): each key is tried in turn and
 * the first one Google accepts is used.
 */
function keyCandidates(raw: string): { client_email: string; private_key: string }[] {
  try {
    return [JSON.parse(raw)];
  } catch {
    const out = [];
    for (const m of raw.matchAll(/\{[^{}]*"private_key"[^{}]*\}/g)) {
      try { out.push(JSON.parse(m[0])); } catch { /* skip */ }
    }
    if (!out.length) throw new Error("GOOGLE_SERVICE_ACCOUNT_KEY is not valid JSON");
    return out;
  }
}

const b64url = (bytes: Uint8Array | string) =>
  Buffer.from(bytes).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");

/**
 * Trades the service-account key for a Google access token. Signs the JWT
 * with Web Crypto rather than google-auth-library: Cloudflare's Pages build
 * stubs out Node's crypto.createSign, so the library fails there.
 */
async function fetchGoogleToken(c: { client_email: string; private_key: string }): Promise<{ token: string; expires: number }> {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64url(JSON.stringify({
    iss: c.client_email,
    scope: "https://www.googleapis.com/auth/drive",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  }));
  const pem = c.private_key.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, "").replace(/\s+/g, "");
  const key = await crypto.subtle.importKey(
    "pkcs8", Buffer.from(pem, "base64"), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"],
  );
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(`${header}.${claims}`));
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${header}.${claims}.${b64url(new Uint8Array(sig))}`,
    }),
  });
  if (!res.ok) throw new Error(`Google token ${res.status}: ${await res.text()}`);
  const j = (await res.json()) as { access_token: string; expires_in: number };
  return { token: j.access_token, expires: Date.now() + (j.expires_in - 120) * 1000 };
}

async function driveToken(): Promise<string> {
  if (cached && cached.expires > Date.now()) return cached.token;
  let lastErr: unknown;
  for (const c of keyCandidates(env("GOOGLE_SERVICE_ACCOUNT_KEY"))) {
    try {
      cached = await fetchGoogleToken(c);
      return cached.token;
    } catch (e) { lastErr = e; }
  }
  throw lastErr instanceof Error ? lastErr : new Error("Could not get a Google access token");
}

async function drive(path: string, init: RequestInit = {}, upload = false) {
  const base = upload ? "https://www.googleapis.com/upload/drive/v3" : "https://www.googleapis.com/drive/v3";
  const sep = path.includes("?") ? "&" : "?";
  const res = await fetch(`${base}${path}${sep}supportsAllDrives=true`, {
    ...init,
    headers: { Authorization: `Bearer ${await driveToken()}`, ...(init.headers || {}) },
  });
  if (!res.ok) throw new Error(`Drive ${res.status}: ${await res.text()}`);
  return res;
}

export async function createFolder(name: string, parent?: string): Promise<{ id: string; url: string }> {
  const res = await drive("/files?fields=id,webViewLink", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, mimeType: "application/vnd.google-apps.folder", parents: [parent || env("GOOGLE_DRIVE_ID")] }),
  });
  const j = (await res.json()) as any;
  return { id: j.id, url: j.webViewLink };
}

/** Gives one person edit access to a folder (and everything in it). Google emails them the link. */
export async function shareFolder(folderId: string, email: string, note?: string): Promise<void> {
  const q = `/files/${folderId}/permissions?sendNotificationEmail=true${note ? `&emailMessage=${encodeURIComponent(note)}` : ""}`;
  await drive(q, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ role: "writer", type: "user", emailAddress: email }),
  });
}

// Who runs 3PL: new 3PL cards are assigned to them, and they get the brand's
// Drive folder. Yaser by default; set THREEPL_ASSIGNEE_ID / THREEPL_EMAIL to change.
export const threePlOwner = () => ({
  asanaId: process.env.THREEPL_ASSIGNEE_ID || "1218994081739882",
  email: process.env.THREEPL_EMAIL || "yaser@joinsouq.com",
});

/** Finds a child folder by name, creating it if it doesn't exist. */
export async function ensureFolder(name: string, parent: string): Promise<string> {
  const q = encodeURIComponent(`'${parent}' in parents and name = '${name.replace(/'/g, "\\'")}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`);
  const res = await drive(`/files?q=${q}&fields=files(id)&includeItemsFromAllDrives=true&corpora=drive&driveId=${env("GOOGLE_DRIVE_ID")}`);
  const j = (await res.json()) as any;
  if (j.files?.length) return j.files[0].id;
  return (await createFolder(name, parent)).id;
}

/** Saves text (or HTML, which Google turns into real formatting) as a Google Doc in a folder. */
export async function saveDoc(name: string, text: string, folderId: string, contentType: "text/plain" | "text/html" = "text/plain"): Promise<string> {
  const boundary = "souq" + Math.random().toString(36).slice(2);
  const body =
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
    JSON.stringify({ name, parents: [folderId], mimeType: "application/vnd.google-apps.document" }) +
    `\r\n--${boundary}\r\nContent-Type: ${contentType}; charset=UTF-8\r\n\r\n${text}\r\n--${boundary}--`;
  const res = await drive("/files?uploadType=multipart&fields=id,webViewLink", {
    method: "POST",
    headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
    body,
  }, true);
  return ((await res.json()) as any).webViewLink;
}

/**
 * Starts a resumable upload so the founder's browser can send the file
 * straight to Drive (no size limit from our server). Returns the URL the
 * browser PUTs the file to.
 */
export async function startUpload(opts: { folderId: string; name: string; mimeType: string; size: number; origin: string }): Promise<string> {
  const res = await drive("/files?uploadType=resumable&fields=id,name,size", {
    method: "POST",
    headers: {
      "Content-Type": "application/json; charset=UTF-8",
      "X-Upload-Content-Type": opts.mimeType || "application/octet-stream",
      "X-Upload-Content-Length": String(opts.size),
      Origin: opts.origin,
    },
    body: JSON.stringify({ name: opts.name, parents: [opts.folderId] }),
  }, true);
  const url = res.headers.get("location");
  if (!url) throw new Error("Drive did not return an upload URL");
  return url;
}

export async function listFiles(folderId: string): Promise<{ id: string; name: string; size?: string }[]> {
  const q = encodeURIComponent(`'${folderId}' in parents and trashed = false`);
  const res = await drive(`/files?q=${q}&fields=files(id,name,size)&includeItemsFromAllDrives=true&corpora=drive&driveId=${env("GOOGLE_DRIVE_ID")}&pageSize=200`);
  return ((await res.json()) as any).files || [];
}

export const folderUrl = (id: string) => `https://drive.google.com/drive/folders/${id}`;

export type DriveFile = { id: string; name: string; mimeType: string; size?: string };

/** Lists a folder's contents (files and subfolders) with their types. */
export async function listFolder(folderId: string): Promise<DriveFile[]> {
  const q = encodeURIComponent(`'${folderId}' in parents and trashed = false`);
  const res = await drive(`/files?q=${q}&fields=files(id,name,mimeType,size)&includeItemsFromAllDrives=true&corpora=drive&driveId=${env("GOOGLE_DRIVE_ID")}&pageSize=200&orderBy=name`);
  return ((await res.json()) as any).files || [];
}

/** One file's name and type, for a Drive link that points at a single document. */
export async function fileMeta(id: string, fields = "id,name,mimeType,size"): Promise<DriveFile | null> {
  try { return (await (await drive(`/files/${id}?fields=${fields}`)).json()) as DriveFile; } catch { return null; }
}

/** A folder's files, with the ones in its subfolders, each with its path ("Documents/Bank statement.pdf"). */
export async function listTree(folderId: string, depth = 2, cap = 200): Promise<(DriveFile & { path: string })[]> {
  const out: (DriveFile & { path: string })[] = [];
  const walk = async (id: string, prefix: string, left: number) => {
    for (const f of await listFolder(id)) {
      if (out.length >= cap) return;
      if (f.mimeType === "application/vnd.google-apps.folder") { if (left > 0) await walk(f.id, `${prefix}${f.name}/`, left - 1); continue; }
      out.push({ ...f, path: prefix + f.name });
    }
  };
  await walk(folderId, "", depth);
  return out;
}

/** Folders in the shared drive whose name contains the given words: candidates for a client's folder. */
export async function searchFolders(term: string): Promise<{ id: string; name: string; url: string }[]> {
  const safe = term.replace(/[\\']/g, " ").trim();
  if (safe.length < 3) return [];
  const q = encodeURIComponent(`name contains '${safe}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`);
  const res = await drive(`/files?q=${q}&fields=files(id,name)&includeItemsFromAllDrives=true&corpora=drive&driveId=${env("GOOGLE_DRIVE_ID")}&pageSize=8`);
  return (((await res.json()) as any).files || []).map((f: { id: string; name: string }) => ({ id: f.id, name: f.name, url: folderUrl(f.id) }));
}

/** Finds a folder by exact name anywhere in the shared drive. */
export async function findFolder(name: string): Promise<string | null> {
  const q = encodeURIComponent(`name = '${name.replace(/'/g, "\\'")}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`);
  const res = await drive(`/files?q=${q}&fields=files(id)&includeItemsFromAllDrives=true&corpora=drive&driveId=${env("GOOGLE_DRIVE_ID")}`);
  return ((await res.json()) as any).files?.[0]?.id ?? null;
}

/** Downloads a file. Google Docs come back as plain text, Google Sheets as CSV. */
export async function downloadFile(f: DriveFile): Promise<Buffer> {
  const exportAs: Record<string, string> = {
    "application/vnd.google-apps.document": "text/plain",
    "application/vnd.google-apps.spreadsheet": "text/csv",
  };
  const path = exportAs[f.mimeType]
    ? `/files/${f.id}/export?mimeType=${encodeURIComponent(exportAs[f.mimeType])}`
    : `/files/${f.id}?alt=media`;
  const res = await drive(path);
  return Buffer.from(await res.arrayBuffer());
}

// ---------------------------------------------------------------- Asana

async function asana(path: string, method = "GET", data?: unknown) {
  const res = await fetch(`https://app.asana.com/api/1.0${path}`, {
    method,
    headers: { Authorization: `Bearer ${env("ASANA_TOKEN")}`, "Content-Type": "application/json", Accept: "application/json" },
    body: data ? JSON.stringify({ data }) : undefined,
  });
  if (!res.ok) throw new Error(`Asana ${res.status}: ${await res.text()}`);
  return ((await res.json()) as any).data;
}

// Customer Pipeline sections and custom fields (Asana IDs).
// Columns: New > Intro call > Diligence > Proposal > Live > Parked.
export const SECTIONS = {
  new: "1218558113663017",
  introCall: "1218558260242200",
  diligence: "1218558205461144",
  proposal: "1218558260175604",
  live: "1218558190745258",
};
const CF = {
  trend: { gid: "1218567047282908", options: { Up: "1218567047282909", Flat: "1218567047282910", Down: "1218567047282911" } },
  channels: {
    gid: "1218567047282913",
    options: { "Own site": "1218567047282914", Amazon: "1218567047282915", "Wholesale/retail": "1218567047282916", "Brick-and-mortar": "1218567047282917", "Events/pop-ups": "1218567047282918", Other: "1218567047282919" },
  },
  bottleneck: {
    gid: "1218567047282921",
    options: { "Inventory planning": "1218567047282922", "Cash/working capital": "1218567047282923", Logistics: "1218567047282924", "Marketing/content": "1218567047282925", "Ops/systems": "1218567047282926", Other: "1218567047282927" },
  },
  path: {
    gid: "1219702520498198",
    options: { funding: "1219702520498199", accelerator: "1219702520498200", service: "1219702520498201", talk: "1219702520498203" } as Record<string, string>,
  },
  waitingOn: { gid: "1219702520498205", options: { Founder: "1219702520498206", Souq: "1219702520498207" } },
} as const;

/** The "Waiting on" field, for a card made from a deal that already knows whose move it is. */
export const waitingOnField = (who: "Founder" | "Souq") => ({ [CF.waitingOn.gid]: CF.waitingOn.options[who] });

export function customFieldsFrom(formId: string, a: Record<string, string | string[]>) {
  // New applications: which program, and it's Souq's move first.
  const out: Record<string, string | string[]> = { [CF.waitingOn.gid]: CF.waitingOn.options.Souq };
  if (CF.path.options[formId]) out[CF.path.gid] = CF.path.options[formId];
  const t = a.trend as string | undefined;
  if (t && t in CF.trend.options) out[CF.trend.gid] = CF.trend.options[t as keyof typeof CF.trend.options];
  const pick = (vals: unknown, map: Record<string, string>) =>
    (Array.isArray(vals) ? vals : []).map((v) => map[v as string]).filter(Boolean);
  const ch = pick(a.channels, CF.channels.options);
  if (ch.length) out[CF.channels.gid] = ch;
  const bn = pick(a.bottleneck, CF.bottleneck.options);
  if (bn.length) out[CF.bottleneck.gid] = bn;
  return out;
}

export async function createTask(opts: { name: string; notes: string; section: string; customFields: Record<string, unknown>; assignee?: string }): Promise<{ gid: string; url: string }> {
  const project = env("ASANA_PROJECT_ID");
  const base = {
    name: opts.name,
    notes: opts.notes,
    projects: [project],
    assignee: opts.assignee || process.env.ASANA_ASSIGNEE_ID || undefined,
  };
  let task;
  try {
    task = await asana("/tasks", "POST", { ...base, custom_fields: opts.customFields });
  } catch {
    // A renamed custom field shouldn't lose the submission: retry without them.
    task = await asana("/tasks", "POST", base);
  }
  await asana(`/sections/${opts.section}/addTask`, "POST", { task: task.gid });
  return { gid: task.gid, url: task.permalink_url || `https://app.asana.com/0/${project}/${task.gid}` };
}

// "Documents requested": moving a funding card here emails the founder their
// upload link (see api/asana-webhook.ts). Created by the app if it's missing.
export const DOCS_REQUESTED_NAME = "Documents requested";
let docsSectionGid = "";
export async function ensureDocsRequestedSection(): Promise<string> {
  if (docsSectionGid) return docsSectionGid;
  const project = env("ASANA_PROJECT_ID");
  const sections = (await asana(`/projects/${project}/sections`)) as { gid: string; name: string }[];
  const hit = sections.find((s) => s.name.trim().toLowerCase() === DOCS_REQUESTED_NAME.toLowerCase());
  docsSectionGid = hit
    ? hit.gid
    : (await asana(`/projects/${project}/sections`, "POST", { name: DOCS_REQUESTED_NAME, insert_after: SECTIONS.introCall })).gid;
  return docsSectionGid;
}

// "Signing": both sides sign after the review, before Live. The founder's
// progress shows any column with "sign" in its name as the Signed step
// (see _lib/access.ts). Created by /api/asana-setup if it's missing.
export const SIGNING_NAME = "Signing";
export async function ensureSigningSection(): Promise<string> {
  const project = env("ASANA_PROJECT_ID");
  const sections = (await asana(`/projects/${project}/sections`)) as { gid: string; name: string }[];
  const hit = sections.find((s) => /\bsign/i.test(s.name));
  if (hit) return hit.gid;
  return (await asana(`/projects/${project}/sections`, "POST", { name: SIGNING_NAME, insert_after: SECTIONS.proposal })).gid;
}

// What the Customer Pipeline webhook reports: cards moving between columns,
// and new comments (so "@viktor" comments can be sent to Viktor in Slack).
const WEBHOOK_FILTERS = [
  { resource_type: "task", action: "added" },
  { resource_type: "story", resource_subtype: "comment_added", action: "added" },
];

/**
 * Makes sure Asana tells the site when cards move and when comments are added.
 * Safe to run more than once. A webhook from before comments were included is
 * replaced (Asana doesn't let you change a webhook's filters in place).
 */
export async function ensureWebhook(target: string): Promise<"exists" | "created" | "updated"> {
  const project = env("ASANA_PROJECT_ID");
  const { workspace } = (await asana(`/projects/${project}?opt_fields=workspace.gid`)) as { workspace: { gid: string } };
  const hooks = (await asana(`/webhooks?workspace=${workspace.gid}&resource=${project}&opt_fields=target,active,filters`)) as {
    gid: string; target: string; active: boolean; filters?: { resource_type?: string }[];
  }[];
  const base = target.split("?")[0];
  const mine = hooks.filter((h) => h.target.split("?")[0] === base);
  if (mine.some((h) => h.active && h.filters?.some((f) => f.resource_type === "story"))) return "exists";
  for (const h of mine) await asana(`/webhooks/${h.gid}`, "DELETE");
  await asana("/webhooks", "POST", { resource: project, target, filters: WEBHOOK_FILTERS });
  return mine.length ? "updated" : "created";
}

export const updateNotes = (taskGid: string, notes: string) => asana(`/tasks/${taskGid}`, "PUT", { notes });

export const comment = (taskGid: string, text: string) => asana(`/tasks/${taskGid}/stories`, "POST", { text });
export const moveTo = (taskGid: string, section: string) => asana(`/sections/${section}/addTask`, "POST", { task: taskGid });
export const setWaitingOn = (taskGid: string, who: "Founder" | "Souq") =>
  asana(`/tasks/${taskGid}`, "PUT", { custom_fields: { [CF.waitingOn.gid]: CF.waitingOn.options[who] } });
const TASK_FIELDS = "name,notes,permalink_url,completed,due_on,assignee.email,memberships.section.gid,memberships.section.name,memberships.project.gid,custom_fields.gid,custom_fields.enum_value.gid";
export const getTask = (taskGid: string) => asana(`/tasks/${taskGid}?opt_fields=${TASK_FIELDS}`);

// ---------------------------------------------------------------- Deal Desk
// The desk (joinsouq.com/admin) is where deals are tracked. Until Asana is
// retired, each website application still has a Customer Pipeline card, and
// these keep the two in step.

const PARKED_SECTION = "1218558190765255";

type AsanaTask = {
  gid: string; name?: string; notes?: string; permalink_url?: string; completed?: boolean;
  due_on?: string | null; assignee?: { email?: string } | null;
  memberships?: { section?: { gid: string; name?: string }; project?: { gid: string } }[];
  custom_fields?: { gid: string; enum_value?: { gid: string } | null }[];
};

/** An Asana task as the desk reads it (see _lib/deals.ts). */
export function cardFrom(task: AsanaTask): AsanaCard {
  const project = process.env.ASANA_PROJECT_ID;
  const section = (task.memberships?.find((m) => m.project?.gid === project) || task.memberships?.[0])?.section;
  const field = (gid: string) => task.custom_fields?.find((f) => f.gid === gid)?.enum_value?.gid;
  const path = Object.entries(CF.path.options).find(([, gid]) => gid === field(CF.path.gid))?.[0];
  const waiting = field(CF.waitingOn.gid);
  return {
    gid: task.gid,
    name: String(task.name || ""),
    notes: task.notes,
    url: task.permalink_url,
    sectionGid: section?.gid,
    sectionName: section?.name,
    path,
    waitingOn: waiting === CF.waitingOn.options.Founder ? "Founder" : waiting === CF.waitingOn.options.Souq ? "Souq" : undefined,
    assigneeEmail: task.assignee?.email || undefined,
    dueOn: task.due_on || undefined,
    completed: task.completed,
  };
}

/** Every card in Customer Pipeline, open or not. */
export async function listPipelineCards(): Promise<AsanaCard[]> {
  const out: AsanaCard[] = [];
  let offset = "";
  do {
    const res = await fetch(
      `https://app.asana.com/api/1.0/projects/${env("ASANA_PROJECT_ID")}/tasks?limit=100&opt_fields=${TASK_FIELDS}${offset ? `&offset=${offset}` : ""}`,
      { headers: { Authorization: `Bearer ${env("ASANA_TOKEN")}`, Accept: "application/json" } },
    );
    if (!res.ok) throw new Error(`Asana ${res.status}: ${await res.text()}`);
    const page = (await res.json()) as { data: AsanaTask[]; next_page?: { offset?: string } | null };
    out.push(...page.data.map(cardFrom));
    offset = page.next_page?.offset || "";
  } while (offset);
  return out;
}

/** The Customer Pipeline column for a desk stage. */
export async function sectionForStage(stage: Stage): Promise<string> {
  switch (stage) {
    case "new": return SECTIONS.new;
    case "intro": return SECTIONS.introCall;
    case "proposal": return SECTIONS.proposal;
    case "documents": return ensureDocsRequestedSection();
    case "underwriting": return SECTIONS.diligence;
    case "closing": return ensureSigningSection();
    case "live": return SECTIONS.live;
    case "passed": return PARKED_SECTION;
    case "rejected": {
      const sections = (await asana(`/projects/${env("ASANA_PROJECT_ID")}/sections`)) as { gid: string; name: string }[];
      return sections.find((x) => /reject|declin/i.test(x.name))?.gid || PARKED_SECTION;
    }
  }
}
/** The comments people wrote on a card, oldest first, as "Name (date): text". */
export async function taskComments(taskGid: string): Promise<string[]> {
  const stories = (await asana(`/tasks/${taskGid}/stories?opt_fields=text,resource_subtype,created_by.name,created_at&limit=100`)) as
    { text?: string; resource_subtype?: string; created_by?: { name?: string }; created_at?: string }[];
  return stories.filter((s) => s.resource_subtype === "comment_added" && s.text).map((s) => `${s.created_by?.name || "Someone"} (${String(s.created_at || "").slice(0, 10)}): ${s.text}`);
}
export const getStory = (storyGid: string) =>
  asana(`/stories/${storyGid}?opt_fields=text,resource_subtype,created_by.name`) as Promise<{
    text?: string; resource_subtype?: string; created_by?: { name?: string };
  }>;

// ---------------------------------------------------------------- Claude

export async function askClaude(system: string, user: string): Promise<string | null> {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return null; // not configured yet: skip quietly
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model: process.env.ANTHROPIC_MODEL || "claude-opus-5-5",
      max_tokens: 1500,
      system,
      messages: [{ role: "user", content: user }],
    }),
  });
  if (!res.ok) throw new Error(`Claude ${res.status}: ${await res.text()}`);
  const j = (await res.json()) as any;
  return (j.content || []).filter((c: { type: string }) => c.type === "text").map((c: { text: string }) => c.text).join("\n").trim();
}

/** A conversation with Claude where a turn can carry documents. Returns null when Claude isn't set up on this site. */
export async function askClaudeChat(system: string, messages: { role: "user" | "assistant"; content: unknown }[], maxTokens = 3000): Promise<string | null> {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return null;
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    signal: AbortSignal.timeout(120_000),
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: process.env.ANTHROPIC_MODEL || "claude-opus-5-5", max_tokens: maxTokens, system, messages }),
  });
  if (!res.ok) throw new Error(`Claude ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const j = (await res.json()) as any;
  return (j.content || []).filter((c: { type: string }) => c.type === "text").map((c: { text: string }) => c.text).join("\n").trim();
}

// ---------------------------------------------------------------- Signed links

export function sign(ref: string): string {
  return createHmac("sha256", env("INTAKE_SECRET")).update(ref).digest("base64url").slice(0, 32);
}
export function verify(ref: string, sig: string): boolean {
  const a = Buffer.from(sign(ref));
  const b = Buffer.from(String(sig || ""));
  return a.length === b.length && timingSafeEqual(a, b);
}
/** ref = "<asana task gid>.<drive folder id>" */
export function parseRef(ref: string) {
  const [task, folder] = String(ref || "").split(".");
  if (!/^\d+$/.test(task || "") || !/^[\w-]+$/.test(folder || "")) return null;
  return { task, folder };
}

export function siteOrigin(headers: Headers): string {
  const host = headers.get("x-forwarded-host") || headers.get("host");
  return `https://${host}`;
}
