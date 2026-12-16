// Owner portal: a business owner's login to manage their own site content.
// Sits on top of _lib/tracker.js (listings + leads) and adds:
//
//   owner_users     one row per person who can log in (email + PBKDF2 password hash), tied to one tenant.
//   owner_sessions  bearer sessions (only the SHA-256 of the token is stored). 30 days.
//   owner_tokens    single-use links: "setup" (first password, 7 days) and "reset" (forgot password, 1 hour).
//   site_photos     photos the owner uploads (resized in the browser, stored as a BLOB, served by /api/site/photo/<id>).
//   site_litters    upcoming / current litters shown on the client website.
//   site_waitlist   the waiting list: people who join on the website or are added by hand, in order.
//   site_settings   the owner's own settings (today: how they take deposits). Private — never sent to the public site.
//
// Schema self-applies on first use, like tracker.js — nothing to run by hand.

import { hasDB, id, now, safeJSON, hit } from "./db.js";
import { ensureTrackerSchema, listItems } from "./tracker.js";

let schemaReady = false;

export async function ensureOwnerSchema(env) {
  if (schemaReady || !hasDB(env)) return;
  await ensureTrackerSchema(env);
  const run = (sql) => env.DB.prepare(sql).run();
  await run(`CREATE TABLE IF NOT EXISTS owner_users (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, email TEXT NOT NULL UNIQUE, name TEXT,
    pass_hash TEXT, pass_salt TEXT, admin_url TEXT,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_login INTEGER)`);
  await run("CREATE INDEX IF NOT EXISTS owner_users_tenant ON owner_users (tenant_id)");
  await run("CREATE TABLE IF NOT EXISTS owner_sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, tenant_id TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)");
  await run("CREATE TABLE IF NOT EXISTS owner_tokens (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, kind TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER)");
  await run(`CREATE TABLE IF NOT EXISTS site_photos (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, sort INTEGER NOT NULL DEFAULT 0, caption TEXT,
    mime TEXT NOT NULL, bytes INTEGER NOT NULL, width INTEGER, height INTEGER,
    gallery INTEGER NOT NULL DEFAULT 1, data BLOB NOT NULL, created_at INTEGER NOT NULL)`);
  await run("CREATE INDEX IF NOT EXISTS site_photos_tenant ON site_photos (tenant_id, sort)");
  await run(`CREATE TABLE IF NOT EXISTS site_litters (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, sort INTEGER NOT NULL DEFAULT 0,
    title TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'planned', sire TEXT, dam TEXT, expected TEXT, colors TEXT, price TEXT,
    notes TEXT, photo TEXT, private_notes TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
  await run("CREATE INDEX IF NOT EXISTS site_litters_tenant ON site_litters (tenant_id, sort)");
  await run(`CREATE TABLE IF NOT EXISTS site_waitlist (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, sort INTEGER NOT NULL DEFAULT 0,
    name TEXT NOT NULL, phone TEXT, email TEXT, city TEXT, preference TEXT, litter_id TEXT,
    status TEXT NOT NULL DEFAULT 'waiting', notes TEXT, source TEXT NOT NULL DEFAULT 'manual', details_json TEXT,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
  await run("CREATE INDEX IF NOT EXISTS site_waitlist_tenant ON site_waitlist (tenant_id, sort)");
  try { await run("ALTER TABLE site_waitlist ADD COLUMN deposit TEXT"); }
  catch (e) { if (!/duplicate column/i.test(String(e?.message || e))) throw e; }
  await run("CREATE TABLE IF NOT EXISTS site_settings (tenant_id TEXT PRIMARY KEY, settings_json TEXT NOT NULL, updated_at INTEGER NOT NULL)");
  schemaReady = true;
}

export const LITTER_STATUSES = ["planned", "expecting", "born", "closed", "hidden"];
// approved = the owner has OK'd them and asked for a deposit; deposit = the deposit has arrived.
export const WAITLIST_STATUSES = ["waiting", "contacted", "approved", "deposit", "matched", "removed"];
export const MAX_PHOTO_BYTES = 1500000; // D1 caps a value at 2 MB; the browser resizes well under this
export const MAX_PHOTOS = 300;

const clip = (v, n) => (v == null ? null : String(v).trim().slice(0, n) || null);
const normEmail = (e) => String(e || "").trim().toLowerCase().slice(0, 200);
const validEmail = (e) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e);

// ---------- crypto ----------
const b64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const b64url = (bytes) => b64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

function randomToken(n = 32) {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return b64url(b);
}

async function sha256Hex(s) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

const PBKDF2_ITERATIONS = 100000; // the Workers runtime rejects more than 100,000

async function hashPassword(password, saltB64) {
  const salt = saltB64 ? unb64(saltB64) : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: PBKDF2_ITERATIONS }, key, 256);
  return { hash: b64(bits), salt: b64(salt) };
}

function sameString(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

export function passwordProblem(pw) {
  const p = String(pw ?? "");
  if (p.length < 8) return "Use at least 8 characters for your password.";
  if (p.length > 200) return "That password is too long.";
  if (/^(password|12345678|123456789|qwertyui|11111111)/i.test(p)) return "That password is too easy to guess. Pick another.";
  return null;
}

// ---------- users ----------
const publicUser = (u) => (u ? { id: u.id, email: u.email, name: u.name || null } : null);

export async function ownerLoginExists(env, tenantId) {
  if (!hasDB(env)) return false;
  await ensureOwnerSchema(env);
  const row = await env.DB.prepare("SELECT 1 AS x FROM owner_users WHERE tenant_id = ? AND pass_hash IS NOT NULL LIMIT 1").bind(tenantId).first();
  return Boolean(row);
}

// Create (or re-invite) a person for a tenant and return a single-use setup token. The caller builds the link.
export async function inviteOwner(env, tenantId, { email, name, admin_url }) {
  await ensureOwnerSchema(env);
  const em = normEmail(email);
  if (!validEmail(em)) throw new Error("A valid email is required");
  const url = clip(admin_url, 300);
  if (url && !/^https:\/\/[a-z0-9.-]+(\/[^\s?#]*)?$/i.test(url)) throw new Error("admin_url must be an https link");
  const t = now();
  let user = await env.DB.prepare("SELECT * FROM owner_users WHERE email = ?").bind(em).first();
  if (user && user.tenant_id !== tenantId) throw new Error("That email already has a login for another business");
  if (!user) {
    user = { id: id("ou"), tenant_id: tenantId, email: em, name: clip(name, 120), admin_url: url };
    await env.DB.prepare("INSERT INTO owner_users (id, tenant_id, email, name, admin_url, created_at, updated_at) VALUES (?,?,?,?,?,?,?)")
      .bind(user.id, tenantId, em, user.name, url, t, t).run();
  } else {
    await env.DB.prepare("UPDATE owner_users SET name = COALESCE(?, name), admin_url = COALESCE(?, admin_url), updated_at = ? WHERE id = ?").bind(clip(name, 120), url, t, user.id).run();
    user = { ...user, admin_url: url || user.admin_url };
  }
  const token = await issueToken(env, user.id, "setup", 7 * 86400);
  return { user: publicUser(user), token, admin_url: user.admin_url || null };
}

async function issueToken(env, userId, kind, ttl) {
  const token = randomToken();
  const t = now();
  await env.DB.prepare("DELETE FROM owner_tokens WHERE user_id = ? AND kind = ?").bind(userId, kind).run();
  await env.DB.prepare("INSERT INTO owner_tokens (token_hash, user_id, kind, created_at, expires_at) VALUES (?,?,?,?,?)").bind(await sha256Hex(token), userId, kind, t, t + ttl).run();
  return token;
}

async function newSession(env, user) {
  const token = randomToken();
  const t = now();
  await env.DB.prepare("INSERT INTO owner_sessions (token_hash, user_id, tenant_id, created_at, expires_at) VALUES (?,?,?,?,?)").bind(await sha256Hex(token), user.id, user.tenant_id, t, t + 30 * 86400).run();
  await env.DB.prepare("UPDATE owner_users SET last_login = ? WHERE id = ?").bind(t, user.id).run();
  await env.DB.prepare("DELETE FROM owner_sessions WHERE expires_at < ?").bind(t).run();
  return token;
}

// Who is behind a setup / reset link (so the page can greet them) — does not consume it.
export async function peekToken(env, token) {
  if (!hasDB(env) || !token) return null;
  await ensureOwnerSchema(env);
  const row = await env.DB.prepare("SELECT t.kind, u.email, u.name FROM owner_tokens t JOIN owner_users u ON u.id = t.user_id WHERE t.token_hash = ? AND t.used_at IS NULL AND t.expires_at > ?")
    .bind(await sha256Hex(String(token)), now()).first();
  return row || null;
}

// Set a password from a setup / reset link and log the person in.
export async function setPasswordWithToken(env, token, password) {
  await ensureOwnerSchema(env);
  const bad = passwordProblem(password);
  if (bad) throw new Error(bad);
  const th = await sha256Hex(String(token || ""));
  const row = await env.DB.prepare("SELECT * FROM owner_tokens WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?").bind(th, now()).first();
  if (!row) throw new Error("This link has expired or was already used. Ask for a new one.");
  const user = await env.DB.prepare("SELECT * FROM owner_users WHERE id = ?").bind(row.user_id).first();
  if (!user) throw new Error("This link is no longer valid.");
  const { hash, salt } = await hashPassword(String(password));
  await env.DB.batch([
    env.DB.prepare("UPDATE owner_tokens SET used_at = ? WHERE token_hash = ?").bind(now(), th),
    env.DB.prepare("UPDATE owner_users SET pass_hash = ?, pass_salt = ?, updated_at = ? WHERE id = ?").bind(hash, salt, now(), user.id),
    env.DB.prepare("DELETE FROM owner_sessions WHERE user_id = ?").bind(user.id),
  ]);
  return { token: await newSession(env, user), user: publicUser(user), tenant_id: user.tenant_id };
}

export async function login(env, email, password, ip) {
  await ensureOwnerSchema(env);
  const em = normEmail(email);
  const fail = new Error("That email or password isn't right.");
  const [a, b] = await Promise.all([hit(env, `ologin:e:${em}`, 900, 8), hit(env, `ologin:ip:${ip}`, 900, 40)]);
  if (!a.allowed || !b.allowed) throw new Error("Too many tries. Wait 15 minutes, or use “Forgot password”.");
  const user = em ? await env.DB.prepare("SELECT * FROM owner_users WHERE email = ?").bind(em).first() : null;
  // Hash even when the account is missing so the response time doesn't reveal which emails exist.
  const { hash } = await hashPassword(String(password ?? ""), user?.pass_salt || "AAAAAAAAAAAAAAAAAAAAAA==");
  if (!user || !user.pass_hash || !sameString(hash, user.pass_hash)) throw fail;
  return { token: await newSession(env, user), user: publicUser(user), tenant_id: user.tenant_id };
}

export async function sessionFromRequest(env, request) {
  if (!hasDB(env)) return null;
  const tok = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (tok.length < 20) return null;
  await ensureOwnerSchema(env);
  const th = await sha256Hex(tok);
  const row = await env.DB.prepare("SELECT s.token_hash, u.* FROM owner_sessions s JOIN owner_users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?").bind(th, now()).first();
  return row ? { token_hash: th, user: row, tenant_id: row.tenant_id } : null;
}

export async function logout(env, session) {
  await env.DB.prepare("DELETE FROM owner_sessions WHERE token_hash = ?").bind(session.token_hash).run();
}

export async function changePassword(env, session, current, next) {
  const bad = passwordProblem(next);
  if (bad) throw new Error(bad);
  const u = session.user;
  const { hash: cur } = await hashPassword(String(current ?? ""), u.pass_salt);
  if (!sameString(cur, u.pass_hash || "")) throw new Error("Your current password isn't right.");
  const { hash, salt } = await hashPassword(String(next));
  await env.DB.batch([
    env.DB.prepare("UPDATE owner_users SET pass_hash = ?, pass_salt = ?, updated_at = ? WHERE id = ?").bind(hash, salt, now(), u.id),
    env.DB.prepare("DELETE FROM owner_sessions WHERE user_id = ? AND token_hash != ?").bind(u.id, session.token_hash),
  ]);
}

// "Forgot password": emails a one-hour link to the account's own address. Always resolves the same way.
export async function forgotPassword(env, email) {
  await ensureOwnerSchema(env);
  const em = normEmail(email);
  if (!validEmail(em)) return;
  const rl = await hit(env, `oforgot:${em}`, 3600, 3);
  if (!rl.allowed) return;
  const user = await env.DB.prepare("SELECT * FROM owner_users WHERE email = ?").bind(em).first();
  if (!user || !user.admin_url || !env.RESEND_API_KEY) return;
  const token = await issueToken(env, user.id, "reset", 3600);
  const link = `${user.admin_url}#reset=${token}`;
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${env.RESEND_API_KEY}` },
    body: JSON.stringify({
      from: env.LEAD_FROM || "Mesa Intelligence <hello@mesaintelligence.ai>",
      to: [user.email],
      subject: "Reset your website password",
      text: `Someone asked to reset the password for your website admin page.\n\nUse this link within one hour to choose a new password:\n${link}\n\nIf this wasn't you, ignore this email — your password stays the same.`,
    }),
  }).catch((e) => ({ ok: false, status: 0, text: async () => String(e?.message || e) }));
  if (!res.ok) console.error("forgotPassword: Resend", res.status, await res.text().catch(() => ""));
}

// ---------- photos ----------
function sniffImage(bytes) {
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes.length > 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
  return null;
}

const photoMeta = (origin) => (r) => ({ id: r.id, url: `${origin}/api/site/photo/${r.id}`, caption: r.caption || null, gallery: r.gallery !== 0, width: r.width || null, height: r.height || null, bytes: r.bytes, sort: r.sort, created_at: r.created_at });

export async function listPhotos(env, tenantId, origin, { galleryOnly = false } = {}) {
  if (!hasDB(env)) return [];
  await ensureOwnerSchema(env);
  const { results } = await env.DB.prepare(`SELECT id, sort, caption, bytes, width, height, gallery, created_at FROM site_photos WHERE tenant_id = ?${galleryOnly ? " AND gallery = 1" : ""} ORDER BY sort, created_at DESC`).bind(tenantId).all();
  return (results || []).map(photoMeta(origin));
}

export async function addPhoto(env, tenantId, origin, buffer, { caption, gallery = true, width, height } = {}) {
  await ensureOwnerSchema(env);
  const bytes = new Uint8Array(buffer);
  if (!bytes.length) throw new Error("That file was empty.");
  if (bytes.length > MAX_PHOTO_BYTES) throw new Error("That photo is too large. Try again — it should shrink automatically.");
  const mime = sniffImage(bytes);
  if (!mime) throw new Error("That file isn't a photo we can use (JPG, PNG or WebP).");
  const count = await env.DB.prepare("SELECT COUNT(*) AS n, MIN(sort) AS lo FROM site_photos WHERE tenant_id = ?").bind(tenantId).first();
  if ((count?.n || 0) >= MAX_PHOTOS) throw new Error(`You've reached ${MAX_PHOTOS} photos. Delete a few old ones first.`);
  const dim = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 && Number(v) < 20000 ? Math.round(Number(v)) : null);
  const rec = { id: id("ph"), sort: (count?.lo ?? 0) - 1, caption: clip(caption, 200), bytes: bytes.length, width: dim(width), height: dim(height), gallery: gallery ? 1 : 0, created_at: now() };
  await env.DB.prepare("INSERT INTO site_photos (id, tenant_id, sort, caption, mime, bytes, width, height, gallery, data, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
    .bind(rec.id, tenantId, rec.sort, rec.caption, mime, rec.bytes, rec.width, rec.height, rec.gallery, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), rec.created_at).run();
  return photoMeta(origin)(rec);
}

export async function updatePhoto(env, tenantId, p) {
  await ensureOwnerSchema(env);
  await env.DB.prepare("UPDATE site_photos SET caption = ?, gallery = ?, sort = COALESCE(?, sort) WHERE id = ? AND tenant_id = ?")
    .bind(clip(p.caption, 200), p.gallery === false || p.gallery === 0 || p.gallery === "0" ? 0 : 1, Number.isFinite(Number(p.sort)) && p.sort !== "" && p.sort != null ? Number(p.sort) : null, String(p.id), tenantId).run();
}

export async function deletePhoto(env, tenantId, photoId) {
  await ensureOwnerSchema(env);
  const like = `%/api/site/photo/${photoId}`;
  await env.DB.batch([
    env.DB.prepare("DELETE FROM site_photos WHERE id = ? AND tenant_id = ?").bind(photoId, tenantId),
    env.DB.prepare("UPDATE site_items SET photo = NULL WHERE tenant_id = ? AND photo LIKE ?").bind(tenantId, like),
    env.DB.prepare("UPDATE site_litters SET photo = NULL WHERE tenant_id = ? AND photo LIKE ?").bind(tenantId, like),
  ]);
}

// Raw bytes for /api/site/photo/<id>. D1 hands a BLOB back as an array of numbers.
export async function photoBytes(env, photoId) {
  if (!hasDB(env) || !/^ph_[a-z0-9]+$/i.test(String(photoId))) return null;
  await ensureOwnerSchema(env);
  const row = await env.DB.prepare("SELECT mime, data FROM site_photos WHERE id = ?").bind(photoId).first();
  return row ? { mime: row.mime, bytes: new Uint8Array(row.data) } : null;
}

// ---------- litters ----------
export async function listLitters(env, tenantId, { includePrivate = false } = {}) {
  if (!hasDB(env)) return [];
  await ensureOwnerSchema(env);
  const { results } = await env.DB.prepare("SELECT * FROM site_litters WHERE tenant_id = ? ORDER BY sort, created_at").bind(tenantId).all();
  const rows = results || [];
  if (includePrivate) return rows;
  return rows.filter((r) => r.status !== "hidden" && r.status !== "closed").map(({ id, title, status, sire, dam, expected, colors, price, notes, photo }) => ({ id, title, status, sire, dam, expected, colors, price, notes, photo }));
}

export async function upsertLitter(env, tenantId, l) {
  await ensureOwnerSchema(env);
  const title = clip(l.title, 100);
  if (!title) throw new Error("Give the litter a name, like “Spring 2027 litter”.");
  const rec = {
    id: l.id && /^lt_[a-z0-9]+$/i.test(l.id) ? l.id : id("lt"), sort: Number.isFinite(Number(l.sort)) ? Number(l.sort) : 0, title,
    status: LITTER_STATUSES.includes(l.status) ? l.status : "planned",
    sire: clip(l.sire, 120), dam: clip(l.dam, 120), expected: clip(l.expected, 80), colors: clip(l.colors, 160), price: clip(l.price, 40),
    notes: clip(l.notes, 800), photo: clip(l.photo, 400), private_notes: clip(l.private_notes, 1500),
  };
  await env.DB.prepare(`INSERT INTO site_litters (id, tenant_id, sort, title, status, sire, dam, expected, colors, price, notes, photo, private_notes, created_at, updated_at)
    VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?14)
    ON CONFLICT(id) DO UPDATE SET sort=?3, title=?4, status=?5, sire=?6, dam=?7, expected=?8, colors=?9, price=?10, notes=?11, photo=?12, private_notes=?13, updated_at=?14
    WHERE tenant_id = ?2`)
    .bind(rec.id, tenantId, rec.sort, rec.title, rec.status, rec.sire, rec.dam, rec.expected, rec.colors, rec.price, rec.notes, rec.photo, rec.private_notes, now()).run();
  return rec;
}

export async function deleteLitter(env, tenantId, litterId) {
  await ensureOwnerSchema(env);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM site_litters WHERE id = ? AND tenant_id = ?").bind(litterId, tenantId),
    env.DB.prepare("UPDATE site_waitlist SET litter_id = NULL WHERE tenant_id = ? AND litter_id = ?").bind(tenantId, litterId),
  ]);
}

// ---------- waiting list ----------
export async function listWaitlist(env, tenantId) {
  if (!hasDB(env)) return [];
  await ensureOwnerSchema(env);
  const { results } = await env.DB.prepare("SELECT * FROM site_waitlist WHERE tenant_id = ? ORDER BY sort, created_at").bind(tenantId).all();
  return (results || []).map((r) => ({ ...r, details: safeJSON(r.details_json, null), details_json: undefined }));
}

export async function upsertWaitlist(env, tenantId, w, { source = "manual", details = null } = {}) {
  await ensureOwnerSchema(env);
  const name = clip(w.name, 120);
  if (!name) throw new Error("A name is required");
  const t = now();
  const existing = w.id && /^wl_[a-z0-9]+$/i.test(w.id) ? await env.DB.prepare("SELECT * FROM site_waitlist WHERE id = ? AND tenant_id = ?").bind(w.id, tenantId).first() : null;
  const fields = {
    name, phone: clip(w.phone, 40), email: clip(w.email, 200), city: clip(w.city, 120), preference: clip(w.preference, 200),
    litter_id: w.litter_id && /^lt_[a-z0-9]+$/i.test(w.litter_id) ? w.litter_id : null,
    status: WAITLIST_STATUSES.includes(w.status) ? w.status : existing?.status || "waiting", notes: clip(w.notes, 2000),
    deposit: w.deposit === undefined ? existing?.deposit ?? null : clip(w.deposit, 120),
  };
  if (existing) {
    await env.DB.prepare("UPDATE site_waitlist SET name=?, phone=?, email=?, city=?, preference=?, litter_id=?, status=?, notes=?, deposit=?, updated_at=? WHERE id = ? AND tenant_id = ?")
      .bind(fields.name, fields.phone, fields.email, fields.city, fields.preference, fields.litter_id, fields.status, fields.notes, fields.deposit, t, existing.id, tenantId).run();
    return { ...existing, ...fields };
  }
  const last = await env.DB.prepare("SELECT MAX(sort) AS hi FROM site_waitlist WHERE tenant_id = ?").bind(tenantId).first();
  const rec = { id: id("wl"), sort: (last?.hi ?? 0) + 10, ...fields, source };
  await env.DB.prepare("INSERT INTO site_waitlist (id, tenant_id, sort, name, phone, email, city, preference, litter_id, status, notes, deposit, source, details_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .bind(rec.id, tenantId, rec.sort, rec.name, rec.phone, rec.email, rec.city, rec.preference, rec.litter_id, rec.status, rec.notes, rec.deposit, source, details ? JSON.stringify(details) : null, t, t).run();
  return rec;
}

// Move someone one place up or down the list.
export async function moveWaitlist(env, tenantId, entryId, dir) {
  await ensureOwnerSchema(env);
  const { results } = await env.DB.prepare("SELECT id FROM site_waitlist WHERE tenant_id = ? ORDER BY sort, created_at").bind(tenantId).all();
  const ids = (results || []).map((r) => r.id);
  const i = ids.indexOf(entryId), j = i + (dir === "up" ? -1 : 1);
  if (i < 0 || j < 0 || j >= ids.length) return;
  [ids[i], ids[j]] = [ids[j], ids[i]];
  await env.DB.batch(ids.map((wid, n) => env.DB.prepare("UPDATE site_waitlist SET sort = ? WHERE id = ? AND tenant_id = ?").bind((n + 1) * 10, wid, tenantId)));
}

export async function deleteWaitlist(env, tenantId, entryId) {
  await ensureOwnerSchema(env);
  await env.DB.prepare("DELETE FROM site_waitlist WHERE id = ? AND tenant_id = ?").bind(entryId, tenantId).run();
}

// ---------- owner settings ----------
// How the owner takes deposits. Shown only inside their admin page, where it fills in the message they send to
// someone they've approved; it is never part of a public response or the AI agent's prompt.
function cleanSettings(x) {
  const d = x && typeof x.deposit === "object" && x.deposit ? x.deposit : {};
  return { deposit: { zelle: clip(d.zelle, 120), name: clip(d.name, 80), min: clip(d.min, 20), max: clip(d.max, 20), price: clip(d.price, 20), message: clip(d.message, 1500) } };
}

export async function getSettings(env, tenantId) {
  if (!hasDB(env)) return null;
  await ensureOwnerSchema(env);
  const row = await env.DB.prepare("SELECT settings_json FROM site_settings WHERE tenant_id = ?").bind(tenantId).first();
  return row ? cleanSettings(safeJSON(row.settings_json, {})) : null;
}

export async function saveSettings(env, tenantId, settings) {
  await ensureOwnerSchema(env);
  const clean = cleanSettings(settings);
  await env.DB.prepare("INSERT INTO site_settings (tenant_id, settings_json, updated_at) VALUES (?1, ?2, ?3) ON CONFLICT(tenant_id) DO UPDATE SET settings_json = ?2, updated_at = ?3").bind(tenantId, JSON.stringify(clean), now()).run();
  return clean;
}

// ---------- what the AI agent is told ----------
// A short, always-current block for the chat and phone prompts, built from the owner's own listings and litters.
// Returns "" for businesses that don't use listings, so nothing changes for them.
export async function availabilityNote(env, tenantId) {
  if (!hasDB(env)) return "";
  try {
    const [items, litters] = await Promise.all([listItems(env, tenantId), listLitters(env, tenantId)]);
    if (!items.length && !litters.length) return "";
    const line = (i) => `- ${i.title}${i.subtitle ? ` (${i.subtitle})` : ""}: ${String(i.status).toUpperCase()}${i.status === "available" && i.price ? `, ${i.price}` : ""}`;
    const open = items.filter((i) => i.status === "available");
    const lit = litters.map((l) => `- ${l.title}: ${{ planned: "planned", expecting: "expected", born: "born" }[l.status] || l.status}${l.expected ? `, ${l.expected}` : ""}${l.sire || l.dam ? `; parents ${[l.sire, l.dam].filter(Boolean).join(" × ")}` : ""}${l.colors ? `; colors ${l.colors}` : ""}${l.price ? `; ${l.price}` : ""}${l.notes ? `; ${l.notes}` : ""}`);
    return [
      "## Live availability (from the owner's own tracker, updated the moment they change it)",
      "This section is the source of truth. If anything in Knowledge disagrees about what is available, reserved or sold, this section wins.",
      items.length ? items.map(line).join("\n") : "",
      open.length ? `Available right now: ${open.map((i) => i.title).join(", ")}.` : (items.length ? "Nothing is available right now — everything listed has been reserved or sold. Say so plainly; never offer or describe one as available." : ""),
      lit.length ? `Upcoming litters:\n${lit.join("\n")}` : "No upcoming litter has been announced yet. Do not guess at dates, parents, colors or prices for a future litter.",
      "There is a waiting list for upcoming litters. Anyone interested can join it on the website, or you can take their name, phone number and what they're looking for with capture_lead (say “waiting list” in the summary) and the owner will follow up. Being on the list does not reserve or promise anything.",
    ].filter(Boolean).join("\n");
  } catch (e) {
    console.error("availabilityNote", e?.message || e);
    return "";
  }
}
