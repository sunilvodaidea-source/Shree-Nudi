import crypto from "crypto";

function base64url(input) {
  return Buffer.from(input)
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function parseServiceAccount(rawSa) {
  const parsed = typeof rawSa === "string" ? JSON.parse(rawSa) : rawSa;
  if (parsed?.private_key && typeof parsed.private_key === "string") {
    parsed.private_key = parsed.private_key.replace(/\\n/g, "\n");
  }
  return parsed;
}

async function getAccessToken(sa) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = base64url(
    JSON.stringify({
      iss: sa.client_email,
      scope: "https://www.googleapis.com/auth/datastore",
      aud: sa.token_uri || "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600
    })
  );

  const signingInput = `${header}.${claim}`;
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(signingInput);
  const signature = base64url(signer.sign(sa.private_key));
  const jwt = `${signingInput}.${signature}`;

  const res = await fetch(sa.token_uri || "https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: jwt
    })
  });

  const data = await res.json();
  if (!res.ok || !data.access_token) {
    throw new Error(data.error_description || data.error || "Firestore token ವಿಫಲವಾಯಿತು");
  }
  return data.access_token;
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

function hashToObject(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return null;
  const obj = {};
  for (let i = 0; i < arr.length; i += 2) {
    obj[String(arr[i])] = parseMaybeJson(arr[i + 1]);
  }
  return obj;
}

async function readSortedSetPosts(redisUrl, redisToken, indexKey) {
  const rawIndex = await upstashCmd(redisUrl, redisToken, ["ZRANGE", indexKey, "0", "-1", "WITHSCORES"]);
  const entries = [];

  if (Array.isArray(rawIndex)) {
    for (let i = 0; i < rawIndex.length; i += 2) {
      entries.push({ id: String(rawIndex[i]), score: Number(rawIndex[i + 1]) || 0 });
    }
  }

  const items = [];
  for (const entry of entries) {
    const postKey = `srinudi:post:${entry.id}`;
    let rawPost = await upstashCmd(redisUrl, redisToken, ["GET", postKey]);
    let post = parseMaybeJson(rawPost);

    if (!post || typeof post !== "object") {
      const h = await upstashCmd(redisUrl, redisToken, ["HGETALL", postKey]);
      post = hashToObject(h) || { text: String(rawPost ?? "") };
    }

    const rawLikes = await upstashCmd(redisUrl, redisToken, ["GET", `${postKey}:likes`]).catch(() => null);
    const rawCmts = await upstashCmd(redisUrl, redisToken, ["GET", `${postKey}:cmts`]).catch(() => null);
    const parsedCmts = parseMaybeJson(rawCmts);

    const scoreMs = entry.score >= 1_000_000_000_000 ? entry.score : 0;
    const createdAtMs =
      Number(post?.createdAtMs ?? post?.created_at_ms ?? scoreMs ?? 0) ||
      (post?.createdAt ? Date.parse(post.createdAt) : 0) ||
      0;

    items.push({
      id: entry.id,
      score: entry.score,
      post: {
        ...post,
        createdAtMs,
        likes: Number(post?.likes ?? rawLikes ?? 0) || 0,
        cmts: Array.isArray(post?.cmts) ? post.cmts : Array.isArray(parsedCmts) ? parsedCmts : []
      }
    });
  }

  return items;
}

function toFirestoreFields(id, score, post, docId) {
  const createdAtMs = Number(post?.createdAtMs || 0) || Date.now();
  const cmts = Array.isArray(post?.cmts) ? post.cmts : [];

  return {
    id: { stringValue: docId },
    redisId: { stringValue: id },
    redisScore: { integerValue: String(Math.trunc(score || 0)) },
    createdAt: { timestampValue: new Date(createdAtMs).toISOString() },
    createdAtMs: { integerValue: String(createdAtMs) },
    text: { stringValue: String(post?.text ?? "") },
    photo: { stringValue: String(post?.photo ?? "") },
    likes: { integerValue: String(Number(post?.likes ?? 0) || 0) },
    cmts: {
      arrayValue: {
        values: cmts.map((c) => ({
          stringValue: typeof c === "string" ? c : String(c?.text ?? "")
        }))
      }
    }
  };
}

export default async function handler(req, res) {
  if (req.method !== "POST" && req.method !== "GET") {
    return res.status(405).json({ error: "Method Not Allowed" });
  }

  const secret = process.env.IMPORT_SECRET;
  if (secret) {
    const provided = req.headers["x-import-secret"] || req.query?.secret;
    if (provided !== secret) {
      return res.status(401).json({ error: "Unauthorized" });
    }
  }

  try {
    const redisUrl = process.env.UPSTASH_REDIS_REST_URL;
    const redisToken = process.env.UPSTASH_REDIS_REST_TOKEN;
    const rawSa = process.env.FIREBASE_SERVICE_ACCOUNT;

    if (!redisUrl || !redisToken) {
      return res.status(500).json({ error: "Upstash env variables missing" });
    }

    const indexKey = String(req.query?.index || "srinudi:posts:index");
    const dryRun = req.query?.dryRun === "1" || req.query?.dryRun === "true";
    const overwrite = req.query?.overwrite === "1" || req.query?.overwrite === "true";
    const skipExisting = new Set(["piAhK0KOBPEJW4TfOUJJ"]);

    const allItems = await readSortedSetPosts(redisUrl, redisToken, indexKey);
    const items = allItems.filter((x) => !skipExisting.has(x.id));

    if (dryRun) {
      return res.status(200).json({
        dryRun: true,
        indexKey,
        totalInIndex: allItems.length,
        skippedExisting: allItems.length - items.length,
        toImportCount: items.length,
        sample: items.slice(0, 3)
      });
    }

    if (req.method !== "POST") {
      return res.status(400).json({ error: "ಬರೆಯಲು POST ಬಳಸಿ (ಅಥವಾ ?dryRun=1 ಹಾಕಿ)" });
    }

    if (!rawSa) {
      return res.status(500).json({ error: "FIREBASE_SERVICE_ACCOUNT missing" });
    }

    const sa = parseServiceAccount(rawSa);
    const token = await getAccessToken(sa);
    const projectId = sa.project_id || "shree-nudi";

    let written = 0;
    let skipped = 0;
    const errors = [];

    for (const item of items) {
      const safeId = item.id.replace(/[^A-Za-z0-9_-]/g, "_");
      const docId = `redis_${safeId}`;
      const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/srinudi_posts/${encodeURIComponent(docId)}`;

      if (!overwrite) {
        const checkRes = await fetch(url, {
          headers: { Authorization: `Bearer ${token}` }
        });
        if (checkRes.ok) {
          skipped += 1;
          continue;
        }
      }

      const fsRes = await fetch(url, {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ fields: toFirestoreFields(item.id, item.score, item.post, docId) })
      });

      if (fsRes.ok) {
        written += 1;
      } else {
        const errText = await fsRes.text();
        errors.push({ docId, status: fsRes.status, error: errText });
      }
    }

    return res.status(200).json({
      dryRun: false,
      indexKey,
      totalInIndex: allItems.length,
      written,
      skipped,
      errors
    });
  } catch (err) {
    console.error("import-redis error:", err);
    return res.status(500).json({ error: err?.message || "Import failed" });
  }
}
