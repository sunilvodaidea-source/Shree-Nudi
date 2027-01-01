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

function normalizePost(row) {
  let cmts = [];
  if (Array.isArray(row?.cmts)) {
    cmts = row.cmts;
  } else if (typeof row?.cmts === "string" && row.cmts.trim()) {
    try {
      const parsed = JSON.parse(row.cmts);
      cmts = Array.isArray(parsed) ? parsed : [];
    } catch {
      cmts = [];
    }
  }

  const createdAtMs = Number(row?.createdAtMs ?? row?.created_at_ms ?? 0) || 0;

  return {
    id: row?.id ?? "",
    page_no: row?.page_no ?? row?.pageNo ?? null,
    date: row?.date ?? "",
    createdAtMs,
    photo: row?.photo ?? "",
    text: row?.text ?? "",
    likes: Number(row?.likes ?? 0) || 0,
    cmts
  };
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
    // 1. Cloudflare D1 (REST API)
    const cfAccountId = process.env.CF_ACCOUNT_ID;
    const cfDbId = process.env.CF_D1_DATABASE_ID;
    const cfToken = process.env.CF_API_TOKEN;

    if (cfAccountId && cfDbId && cfToken) {
      const cfUrl = `https://api.cloudflare.com/client/v4/accounts/${cfAccountId}/d1/database/${cfDbId}/query`;
      const cfRes = await fetch(cfUrl, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${cfToken}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          sql: "SELECT * FROM posts ORDER BY createdAtMs ASC"
        })
      });

      const rawText = await cfRes.text();
      let cfData;
      try {
        cfData = JSON.parse(rawText);
      } catch {
        setCors(req, res);
        return res.status(502).json({
          error: `Cloudflare D1 HTTP ${cfRes.status}: JSON ಅಲ್ಲದ ಉತ್ತರ`
        });
      }

      if (!cfRes.ok || cfData?.success === false) {
        setCors(req, res);
        return res.status(502).json({
          error: cfData?.errors?.[0]?.message || "Cloudflare D1 query ವಿಫಲವಾಯಿತು"
        });
      }

      const rows = cfData?.result?.[0]?.results || [];
      const posts = rows.map((row) => normalizePost(row));
      return res.status(200).json({ posts });
    }

    // 2. Firebase Realtime Database
    const fbBaseUrl = process.env.FIREBASE_DB_URL;
    if (fbBaseUrl) {
      const cleanBase = fbBaseUrl.replace(/\/+$/, "");
      const fbSecret = process.env.FIREBASE_DB_SECRET;
      const fbUrl = fbSecret
        ? `${cleanBase}/posts.json?auth=${encodeURIComponent(fbSecret)}`
        : `${cleanBase}/posts.json`;

      const fbRes = await fetch(fbUrl, { cache: "no-store" });
      if (!fbRes.ok) {
        setCors(req, res);
        return res.status(502).json({ error: `Firebase HTTP ${fbRes.status}` });
      }

      const raw = await fbRes.json();
      const list = Array.isArray(raw)
        ? raw.filter(Boolean)
        : raw && typeof raw === "object"
          ? Object.entries(raw).map(([id, val]) => ({ id, ...(val || {}) }))
          : [];

      const posts = list
        .map((row) => normalizePost(row))
        .sort((a, b) => (a.createdAtMs || 0) - (b.createdAtMs || 0));

      return res.status(200).json({ posts });
    }

    setCors(req, res);
    return res.status(500).json({
      error: "Environment variables ಹೊಂದಿಸಿಲ್ಲ (CF_ACCOUNT_ID/CF_D1_DATABASE_ID/CF_API_TOKEN ಅಥವಾ FIREBASE_DB_URL)"
    });
  } catch (err) {
    setCors(req, res);
    console.error("api/posts error:", err);
    return res.status(500).json({ error: err?.message || "Internal Server Error" });
  }
}
