// The shared family recipe box.
//   GET    /api/recipes              -> {recipes: [...]}
//   POST   /api/recipes              {recipe, addedBy}  -> {recipe}
//   PATCH  /api/recipes?id=...       {favourite?, tags?, recipe?, cooked?: true}  -> {recipe}
//   DELETE /api/recipes?id=...       -> {ok: true}
// Only the recipe text is kept. Photos saved before that are deleted once by clearOldPhotos.
import { route, db, newId, normalise, HttpError } from "./_lib.js";

const KEY = "recipes";
const textOnly = ({ thumb, hasPhoto, ...r }) => r;

async function load(id) {
  const raw = await db().hget(KEY, id);
  if (!raw) throw new HttpError(404, "That recipe has been deleted.");
  return JSON.parse(raw);
}
const save = (r) => db().hset(KEY, { [r.id]: JSON.stringify(r) });

// One-off: permanently delete the recipe photos saved before the box went text-only.
// Runs on the first recipe list request after deploying, then never again.
const CLEARED = "photos-cleared";
async function clearOldPhotos() {
  const all = (await db().hgetall(KEY)) || {};
  const stripped = {};
  for (const [id, raw] of Object.entries(all)) {
    try { const r = JSON.parse(raw); if ("thumb" in r || "hasPhoto" in r) stripped[id] = JSON.stringify(textOnly(r)); } catch {}
  }
  if (Object.keys(stripped).length) await db().hset(KEY, stripped);
  let cursor = "0", keys = [];
  do {
    const [next, found] = await db().scan(cursor, { match: "photo:*", count: 200 });
    cursor = String(next); keys.push(...found);
  } while (cursor !== "0");
  for (let i = 0; i < keys.length; i += 100) await db().del(...keys.slice(i, i + 100));
  await db().set(CLEARED, new Date().toISOString());
  console.log(`Cleared old photos: ${Object.keys(stripped).length} recipes tidied, ${keys.length} photos deleted`);
}

export default route(async (req, res) => {
  const id = typeof req.query.id === "string" ? req.query.id : null;

  if (req.method === "GET") {
    if (!(await db().get(CLEARED))) await clearOldPhotos();
    const all = (await db().hgetall(KEY)) || {};
    const recipes = Object.values(all).map((v) => { try { return textOnly(JSON.parse(v)); } catch { return null; } }).filter(Boolean);
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).json({ recipes });
  }

  if (req.method === "POST") {
    const body = req.body || {};
    const now = new Date().toISOString();
    const recipe = {
      ...normalise(body.recipe || {}),
      id: newId(), createdAt: now, updatedAt: now,
      addedBy: String(body.addedBy || "").trim().slice(0, 40) || null,
      favourite: false, cookedCount: 0, lastCooked: null,
    };
    await save(recipe);
    return res.status(201).json({ recipe });
  }

  if (!id) throw new HttpError(400, "Missing recipe id.");

  if (req.method === "PATCH") {
    const body = req.body || {};
    const r = await load(id);
    if (body.recipe) Object.assign(r, normalise(body.recipe));
    if (typeof body.favourite === "boolean") r.favourite = body.favourite;
    if (Array.isArray(body.tags)) r.tags = normalise({ tags: body.tags }).tags;
    if (body.cooked === true) { r.cookedCount = (r.cookedCount || 0) + 1; r.lastCooked = new Date().toISOString(); }
    r.updatedAt = new Date().toISOString();
    await save(r);
    return res.status(200).json({ recipe: textOnly(r) });
  }

  if (req.method === "DELETE") {
    await db().hdel(KEY, id);
    await db().del("photo:" + id);
    return res.status(200).json({ ok: true });
  }

  throw new HttpError(405, "Method not allowed.");
});
