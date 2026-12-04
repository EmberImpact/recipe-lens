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
// With automaticDeserialization off, hgetall returns a flat [field, value, field, value, ...] list.
async function allFields() {
  const raw = (await db().hgetall(KEY)) || [];
  if (!Array.isArray(raw)) return Object.entries(raw);
  const out = [];
  for (let i = 0; i + 1 < raw.length; i += 2) out.push([raw[i], raw[i + 1]]);
  return out;
}
const parse = (raw) => { try { return JSON.parse(raw); } catch { return null; } };

// One-off: permanently delete the recipe photos saved before the box went text-only.
// Runs on the first recipe list request after deploying, then never again.
const CLEARED = "photos-cleared";
async function clearOldPhotos() {
  const stripped = {};
  for (const [field, raw] of await allFields()) {
    const r = parse(raw);
    if (r?.id === field && ("thumb" in r || "hasPhoto" in r)) stripped[field] = JSON.stringify(textOnly(r));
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

// One-off repair: the first run of clearOldPhotos read the list wrongly and saved a second copy
// of each recipe under a numbered field ("1", "3", ...). A recipe's real field is its id, and
// only that copy has been edited since, so stray copies are dropped (or moved, if the original is gone).
const DEDUPED = "duplicates-fixed";
async function removeDuplicates() {
  const fields = await allFields(), real = new Set(), stray = [], moved = {};
  for (const [field, raw] of fields) if (parse(raw)?.id === field) real.add(field);
  for (const [field, raw] of fields) {
    const r = parse(raw);
    if (!r?.id || r.id === field) continue;
    stray.push(field);
    if (!real.has(r.id) && !moved[r.id]) moved[r.id] = JSON.stringify(textOnly(r));
  }
  if (Object.keys(moved).length) await db().hset(KEY, moved);
  if (stray.length) await db().hdel(KEY, ...stray);
  await db().set(DEDUPED, new Date().toISOString());
  console.log(`Removed duplicate recipes: ${stray.length} copies deleted, ${Object.keys(moved).length} restored`);
  await clearOldPhotos(); // tidy the originals this time
}

export default route(async (req, res) => {
  const id = typeof req.query.id === "string" ? req.query.id : null;

  if (req.method === "GET") {
    if (!(await db().get(DEDUPED))) await removeDuplicates();
    else if (!(await db().get(CLEARED))) await clearOldPhotos();
    const recipes = (await allFields()).map(([field, raw]) => parse(raw)).filter((r) => r?.id).map(textOnly);
    const seen = new Set(); // belt and braces: never show one recipe twice
    for (let i = recipes.length - 1; i >= 0; i--) if (seen.has(recipes[i].id)) recipes.splice(i, 1); else seen.add(recipes[i].id);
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
