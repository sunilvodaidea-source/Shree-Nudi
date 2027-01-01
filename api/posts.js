const ALLOWED_ORIGINS = [
  "https://shree-nudi.vercel.app",
  "https://sri-nudi.vercel.app"
];

function setCors(req, res) {
  const origin = req.headers?.origin;
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  } else {
    res.setHeader("Access-Control-Allow-Origin", "*");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
}

function parseMaybeJson(val) {
  if (typeof val !== "string") return val;
  const trimmed = val.trim();
  if (!trimmed) return val;
  try {
    return JSON.parse(trimmed);
  } catch {
    return val;
  }
}

function normalizePost(row, fallbackId = "") {
  const obj = parseMaybeJson(row) || {};
  let cmts = [];
  const rawCmts = parseMaybeJson(obj?.cmts);
  if (Array.isArray(rawCmts)) {
    cmts = rawCmts;
  }

  const createdAtMs = Number(obj?.createdAtMs ?? obj?.created_at_ms ?? 0) || 0;

  return {
    id: obj?.id ?? fallbackId,
    page_no: obj?.page_no ?? obj?.pageNo ?? null,
    date: obj?.date ?? "",
    createdAtMs,
    photo: obj?.photo ?? "",
    text: obj?.text ?? "",
    likes: Number(obj?.likes ?? 0) || 0,
    cmts
  };
}

async function upstashCmd(baseUrl, token, command) {
  const url = `${baseUrl.replace(/\/+$/, "")}/${command.map(encodeURIComponent).join("/")}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    cache: "no-store"
  });
  const data = await res.json();
  if (!res.ok || data?.error) {
    throw new Error(data?.error || `Upstash HTTP ${res.status}`);
  }
  return data.result;
}

export default async function handler(req, res) {
  setCors(req, res);
  res.setHeader("Cache-Control", "no-store, max-age=0");

  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }

  if (req.method !== "GET") {
    return res.status(405).json({ error: "Method Not Allowed" });
  }

  try {
    const redisUrl = process.env.UPSTASH_REDIS_REST_URL;
    const redisToken = process.env.UPSTASH_REDIS_REST_TOKEN;

    if (redisUrl && redisToken) {
      // 1. ಪೋಸ್ಟ್‌ಗಳು Hash ಆಗಿದ್ದರೆ (HGETALL posts)
      const hgetall = await upstashCmd(redisUrl, redisToken, ["HGETALL", "posts"]);
      let posts = [];

      if (Array.isArray(hgetall) && hgetall.length > 0) {
        for (let i = 0; i < hgetall.length; i += 2) {
          posts.push(normalizePost(hgetall[i + 1], String(hgetall[i])));
        }
      } else {
        // 2. ಪೋಸ್ಟ್‌ಗಳು String JSON ಆಗಿದ್ದರೆ (GET posts)
        const rawPosts = await upstashCmd(redisUrl, redisToken, ["GET", "posts"]);
        const parsed = parseMaybeJson(rawPosts);
        if (Array.isArray(parsed)) {
          posts = parsed.map((item, idx) => normalizePost(item, String(idx)));
        } else if (parsed && typeof parsed === "object") {
          posts = Object.entries(parsed).map(([k, v]) => normalizePost(v, k));
        }
      }

      posts.sort((a, b) => (a.createdAtMs || 0) - (b.createdAtMs || 0));
      return res.status(200).json({ posts });
    }

    return res.status(500).json({
      error: "UPSTASH_REDIS_REST_URL ಅಥವಾ UPSTASH_REDIS_REST_TOKEN ಹೊಂದಿಸಿಲ್ಲ"
    });
  } catch (err) {
    setCors(req, res);
    console.error("api/posts error:", err);
    return res.status(500).json({ error: err?.message || "Internal Server Error" });
  }
}
