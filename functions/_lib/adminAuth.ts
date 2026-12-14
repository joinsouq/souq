// Who can open the Deal Desk (joinsouq.com/admin).
//
// Sign-in is "Sign in with Google": the browser hands us a Google ID token,
// we check Google really issued it for this site, and that the email is on
// the team list (ADMIN_EMAILS). Then the browser gets a session cookie, signed
// with INTAKE_SECRET, so nothing is stored. The team list is checked again on
// every request, so removing someone from ADMIN_EMAILS locks them out at once.
//
// This file has no imports on purpose: it runs the same in Cloudflare and in
// the tests (tests/admin.test.mjs).

const enc = new TextEncoder();

const b64urlToBytes = (s: string) => {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
};
const bytesToB64url = (b: ArrayBuffer | Uint8Array) => {
  let s = "";
  for (const x of new Uint8Array(b)) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

// ---- Team list ---------------------------------------------------------

/** "amna@joinsouq.com, ahmad@joinsouq.com" -> lowercased list. */
export function adminList(raw: string | undefined): string[] {
  return String(raw || "")
    .split(/[\s,;]+/)
    .map((e) => e.trim().toLowerCase())
    .filter((e) => /^[^@\s]+@[^@\s]+$/.test(e));
}

export const isAdmin = (email: string | undefined, raw: string | undefined) =>
  Boolean(email) && adminList(raw).includes(String(email).toLowerCase());

// ---- Google ID tokens ----------------------------------------------------

type Jwk = { kid: string; kty: string; n: string; e: string; alg?: string };
export type GoogleUser = { email: string; name?: string; picture?: string };

const GOOGLE_CERTS = "https://www.googleapis.com/oauth2/v3/certs";
let certCache: { keys: Jwk[]; until: number } | null = null;

async function googleKeys(): Promise<Jwk[]> {
  if (certCache && certCache.until > Date.now()) return certCache.keys;
  const r = await fetch(GOOGLE_CERTS);
  if (!r.ok) throw new Error(`Google certs ${r.status}`);
  const keys = ((await r.json()) as { keys: Jwk[] }).keys;
  certCache = { keys, until: Date.now() + 60 * 60 * 1000 };
  return keys;
}

/**
 * Checks a Google ID token: signed by Google, issued for our client ID, not
 * expired, email verified. Returns the user, or null for anything else.
 * `keys` and `now` are only passed in by the tests.
 */
export async function verifyGoogleToken(
  token: string,
  clientId: string,
  opts: { keys?: Jwk[]; now?: number } = {},
): Promise<GoogleUser | null> {
  try {
    const [h, p, s] = String(token || "").split(".");
    if (!h || !p || !s || !clientId) return null;
    const header = JSON.parse(new TextDecoder().decode(b64urlToBytes(h))) as { alg?: string; kid?: string };
    if (header.alg !== "RS256" || !header.kid) return null;

    const jwk = (opts.keys || (await googleKeys())).find((k) => k.kid === header.kid);
    if (!jwk) return null;
    const key = await crypto.subtle.importKey("jwk", { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256", ext: true }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64urlToBytes(s), enc.encode(`${h}.${p}`));
    if (!ok) return null;

    const c = JSON.parse(new TextDecoder().decode(b64urlToBytes(p))) as {
      iss?: string; aud?: string; exp?: number; email?: string; email_verified?: boolean | string; name?: string; picture?: string;
    };
    const now = Math.floor((opts.now ?? Date.now()) / 1000);
    if (c.iss !== "accounts.google.com" && c.iss !== "https://accounts.google.com") return null;
    if (c.aud !== clientId) return null;
    if (!c.exp || c.exp < now) return null;
    if (!c.email || !(c.email_verified === true || c.email_verified === "true")) return null;
    return { email: c.email.toLowerCase(), name: c.name, picture: c.picture };
  } catch {
    return null;
  }
}

// ---- Session cookie: "<email>.<expiry>.<signature>" ----------------------

export const SESSION_COOKIE = "souq_admin";
const SESSION_HOURS = 24 * 7;

async function hmac(secret: string, msg: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return bytesToB64url(await crypto.subtle.sign("HMAC", key, enc.encode(msg)));
}

function sameText(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function newSession(email: string, secret: string, now = Date.now()): Promise<string> {
  if (!secret) throw new Error("Missing environment variable INTAKE_SECRET");
  const who = bytesToB64url(enc.encode(email.toLowerCase()));
  const exp = now + SESSION_HOURS * 60 * 60 * 1000;
  return `${who}.${exp}.${await hmac(secret, `admin-session:${who}:${exp}`)}`;
}

/** The signed-in email, or null if the cookie is missing, forged or expired. */
export async function readSession(token: string | undefined, secret: string, now = Date.now()): Promise<string | null> {
  if (!secret) return null;
  const [who, expRaw, sig] = String(token || "").split(".");
  const exp = Number(expRaw);
  if (!who || !sig || !exp || exp < now) return null;
  if (!sameText(sig, await hmac(secret, `admin-session:${who}:${exp}`))) return null;
  try {
    return new TextDecoder().decode(b64urlToBytes(who));
  } catch {
    return null;
  }
}

export function cookieFrom(header: string | null, name = SESSION_COOKIE): string | undefined {
  for (const part of String(header || "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return undefined;
}

/** HttpOnly so page scripts can't read it; SameSite=Strict so other sites can't use it. */
export const sessionCookie = (value: string) =>
  `${SESSION_COOKIE}=${value}; Path=/api/admin; HttpOnly; Secure; SameSite=Strict; Max-Age=${value ? SESSION_HOURS * 60 * 60 : 0}`;
