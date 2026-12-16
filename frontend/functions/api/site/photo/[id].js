// GET /api/site/photo/<id> — a photo the owner uploaded, for the client website. Public; ids never change content.
import { photoBytes } from "../../../_lib/owner.js";

export async function onRequestGet({ params, env }) {
  const p = await photoBytes(env, String(params.id || "").replace(/\.(jpe?g|png|webp)$/i, ""));
  if (!p) return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
  return new Response(p.bytes, { headers: { "content-type": p.mime, "cache-control": "public, max-age=31536000, immutable", "access-control-allow-origin": "*", "x-content-type-options": "nosniff" } });
}
