// POST /api/owner/photo?caption=…&gallery=1&w=…&h=… — upload one photo (raw image bytes as the body).
// The admin page shrinks photos in the browser first, so a phone photo arrives at a few hundred KB.
import { ownerAuth, CORS } from "../../_lib/owner_http.js";
import { addPhoto, MAX_PHOTO_BYTES } from "../../_lib/owner.js";
import { json } from "../../_lib/http.js";

export function onRequestOptions() { return new Response(null, { status: 204, headers: CORS }); }

export async function onRequestPost({ request, env }) {
  const a = await ownerAuth(request, env);
  if (!a) return json({ detail: "Please log in." }, 401, CORS);
  if (Number(request.headers.get("content-length") || 0) > MAX_PHOTO_BYTES) return json({ detail: "That photo is too large." }, 413, CORS);
  const q = new URL(request.url).searchParams;
  try {
    const buf = await request.arrayBuffer();
    const origin = env.SITE_ORIGIN || new URL(request.url).origin;
    const photo = await addPhoto(env, a.tenant.id, origin, buf, { caption: q.get("caption"), gallery: q.get("gallery") !== "0", width: q.get("w"), height: q.get("h") });
    return json({ ok: true, photo }, 200, CORS);
  } catch (e) { return json({ detail: String(e?.message || e).slice(0, 200) }, 400, CORS); }
}
