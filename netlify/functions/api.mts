import type { Config, Context } from "@netlify/functions";
import { getStore } from "@netlify/blobs";
import { createHash, randomUUID } from "node:crypto";

const EMOJIS = ["❤️", "😋", "🤤", "🎄", "👏", "😮", "🔥", "🥹"];
const DAYS = ["wigilia", "swieta1", "swieta2", "wishlist"];
const MEALS = ["sniadanie", "obiad", "kolacja"];
const MAX_DISHES = 400;
const MAX_PHOTO_BYTES = 700 * 1024;

type Reaction = { name: string; vote: boolean; emojis: string[] };
type Dish = {
  id: string;
  name: string;
  note: string;
  day: string;
  meal: string;
  photoId: string;
  authorName: string;
  authorH: string;
  createdAt: number;
  reacts: Record<string, Reaction>;
};

const main = () => getStore({ name: "stol", consistency: "strong" });
const photos = () => getStore({ name: "stol-photos", consistency: "strong" });

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

const clean = (v: unknown, max: number) =>
  typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max) : "";

const hashOf = (cid: string) => createHash("sha256").update("stol:" + cid).digest("hex").slice(0, 24);

const validCid = (cid: unknown): cid is string =>
  typeof cid === "string" && cid.length >= 8 && cid.length <= 100;

async function bumpVersion() {
  await main().set("meta/version", randomUUID());
}

async function readBody(req: Request) {
  try {
    return (await req.json()) as Record<string, unknown>;
  } catch {
    return {};
  }
}

async function loadDish(id: string) {
  return main().getWithMetadata(`dish/${id}`, { type: "json" });
}

function publicDish(d: Dish) {
  return {
    id: d.id,
    name: d.name,
    note: d.note,
    day: d.day,
    meal: d.meal,
    photoId: d.photoId,
    authorName: d.authorName,
    authorId: d.authorH,
    createdAt: d.createdAt,
    reacts: Object.entries(d.reacts || {}).map(([h, r]) => ({ h, name: r.name, vote: r.vote, emojis: r.emojis })),
  };
}

export default async (req: Request, _context: Context) => {
  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/api/, "").replace(/\/+$/, "") || "/";
  const parts = path.split("/").filter(Boolean);
  const method = req.method;
  const s = main();

  try {
    if (method === "GET" && path === "/version") {
      const v = (await s.get("meta/version")) ?? "0";
      return json({ v });
    }

    if (method === "GET" && path === "/state") {
      const { blobs } = await s.list({ prefix: "dish/" });
      const items = await Promise.all(blobs.map((b) => s.get(b.key, { type: "json" }) as Promise<Dish | null>));
      const dishes = items
        .filter((d): d is Dish => !!d)
        .sort((a, b) => a.createdAt - b.createdAt)
        .map(publicDish);
      return json({ dishes });
    }

    if (method === "POST" && path === "/whoami") {
      const body = await readBody(req);
      if (!validCid(body.cid)) return json({ error: "bad cid" }, 400);
      return json({ h: hashOf(body.cid) });
    }

    if (method === "POST" && path === "/dishes") {
      const body = await readBody(req);
      if (!validCid(body.cid)) return json({ error: "bad cid" }, 400);
      const name = clean(body.name, 60);
      const authorName = clean(body.authorName, 30);
      if (!name || !authorName) return json({ error: "missing fields" }, 400);
      let day = typeof body.day === "string" && DAYS.includes(body.day) ? body.day : "";
      let meal = typeof body.meal === "string" && MEALS.includes(body.meal) ? body.meal : "";
      if (day === "wishlist" || !day) meal = "";
      else if (!meal) meal = day === "wigilia" ? "kolacja" : "obiad";
      if (!day) meal = "";
      const photoId = typeof body.photoId === "string" && /^[a-f0-9]{16}$/.test(body.photoId) ? body.photoId : "";

      const { blobs } = await s.list({ prefix: "dish/" });
      if (blobs.length >= MAX_DISHES) return json({ error: "limit" }, 429);

      const id = randomUUID().replace(/-/g, "").slice(0, 16);
      const dish: Dish = {
        id,
        name,
        note: clean(body.note, 160),
        day,
        meal,
        photoId,
        authorName,
        authorH: hashOf(body.cid),
        createdAt: Date.now(),
        reacts: {},
      };
      await s.setJSON(`dish/${id}`, dish, { onlyIfNew: true });
      await bumpVersion();
      return json({ id });
    }

    if (parts[0] === "dishes" && parts[1]) {
      const id = parts[1];
      if (!/^[a-f0-9]{16}$/.test(id)) return json({ error: "bad id" }, 400);

      if (method === "PATCH") {
        const body = await readBody(req);
        if (!validCid(body.cid)) return json({ error: "bad cid" }, 400);
        for (let i = 0; i < 6; i++) {
          const entry = await loadDish(id);
          if (!entry) return json({ error: "not found" }, 404);
          const d = entry.data as Dish;
          if (d.authorH !== hashOf(body.cid)) return json({ error: "forbidden" }, 403);
          let day = typeof body.day === "string" && DAYS.includes(body.day) ? body.day : "";
          let meal = typeof body.meal === "string" && MEALS.includes(body.meal) ? body.meal : "";
          if (day === "wishlist" || !day) meal = "";
          else if (!meal) meal = day === "wigilia" ? "kolacja" : "obiad";
          d.day = day;
          d.meal = meal;
          const res = await s.setJSON(`dish/${id}`, d, { onlyIfMatch: entry.etag });
          if (res.modified) {
            await bumpVersion();
            return json({ ok: true });
          }
        }
        return json({ error: "conflict" }, 409);
      }

      if (method === "DELETE") {
        const body = await readBody(req);
        if (!validCid(body.cid)) return json({ error: "bad cid" }, 400);
        const entry = await loadDish(id);
        if (!entry) return json({ ok: true });
        const d = entry.data as Dish;
        if (d.authorH !== hashOf(body.cid)) return json({ error: "forbidden" }, 403);
        await s.delete(`dish/${id}`);
        if (d.photoId) await photos().delete(d.photoId);
        await bumpVersion();
        return json({ ok: true });
      }
    }

    if (method === "POST" && parts[0] === "react" && parts[1]) {
      const id = parts[1];
      if (!/^[a-f0-9]{16}$/.test(id)) return json({ error: "bad id" }, 400);
      const body = await readBody(req);
      if (!validCid(body.cid)) return json({ error: "bad cid" }, 400);
      const h = hashOf(body.cid);
      const name = clean(body.name, 30) || "?";
      const vote = body.vote === true;
      const emojis = Array.isArray(body.emojis)
        ? Array.from(new Set(body.emojis.filter((e): e is string => typeof e === "string" && EMOJIS.includes(e))))
        : [];
      for (let i = 0; i < 8; i++) {
        const entry = await loadDish(id);
        if (!entry) return json({ error: "not found" }, 404);
        const d = entry.data as Dish;
        d.reacts = d.reacts || {};
        if (!vote && !emojis.length) delete d.reacts[h];
        else d.reacts[h] = { name, vote, emojis };
        const res = await s.setJSON(`dish/${id}`, d, { onlyIfMatch: entry.etag });
        if (res.modified) {
          await bumpVersion();
          return json({ ok: true });
        }
      }
      return json({ error: "conflict" }, 409);
    }

    if (method === "POST" && path === "/photo") {
      const buf = await req.arrayBuffer();
      if (buf.byteLength < 100 || buf.byteLength > MAX_PHOTO_BYTES) return json({ error: "size" }, 413);
      const bytes = new Uint8Array(buf);
      if (!(bytes[0] === 0xff && bytes[1] === 0xd8)) return json({ error: "type" }, 415);
      const id = randomUUID().replace(/-/g, "").slice(0, 16);
      await photos().set(id, buf);
      return json({ id });
    }

    if (method === "GET" && parts[0] === "photo" && parts[1]) {
      if (!/^[a-f0-9]{16}$/.test(parts[1])) return json({ error: "bad id" }, 400);
      const data = await photos().get(parts[1], { type: "arrayBuffer" });
      if (!data) return json({ error: "not found" }, 404);
      return new Response(data, {
        headers: { "content-type": "image/jpeg", "cache-control": "public, max-age=31536000, immutable" },
      });
    }

    return json({ error: "not found" }, 404);
  } catch (e) {
    console.error(e);
    return json({ error: "server" }, 500);
  }
};

export const config: Config = {
  path: "/api/*",
};
