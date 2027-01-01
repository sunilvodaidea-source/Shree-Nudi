import crypto from "crypto";

function base64url(input) {
  return Buffer.from(input)
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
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

function toFirestoreFields(post, docId) {
  const createdAtMs =
    Number(post?.createdAtMs ?? post?.created_at_ms ?? 0) ||
    (post?.createdAt ? Date.parse(post.createdAt) : 0) ||
    Date.now();

  const cmts = Array.isArray(parseMaybeJson(post?.cmts)) ? parseMaybeJson(post.cmts) : [];

  return {
    id: { stringValue: docId },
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

function makeDocId(rawKey, post) {
  const candidate = String(post?.id || rawKey || "").trim();
  if (candidate && /^[A-Za-z0-9_-]{1,120}$/.test(candidate)) {
    return `redis_${candidate}`;
  }
  const hash = crypto
    .createHash("sha1")
    .update(JSON.stringify({ k: rawKey, t: post?.text || "", d: post?.createdAtMs || "" }))
    .digest("hex")
    .slice(0, 20);
  return `redis_${hash}`;
}

async function readRedisPosts(redisUrl, redisToken, keyName) {
  // 1. Hash ಆಗಿದ್ದರೆ
  const hgetall = await upstashCmd(redisUrl, redisToken, ["HGETALL", keyName]);
  if (Array.isArray(hgetall) && hgetall.length > 0) {
    const out = [];
    for (let i = 0; i < hgetall.length; i += 2) {
      const k = String(hgetall[i]);
      const obj = parseMaybeJson(hgetall[i + 1]);
      out.push({ key: k, post: typeof obj === "object" && obj ? obj : { text: String(obj ?? "") } });
    }
    return { source: `HGETALL ${keyName}`, items: out };
  }

  // 2. String JSON ಆಗಿದ್ದರೆ
  const raw = await upstashCmd(redisUrl, redisToken, ["GET", keyName]);
  const parsed = parseMaybeJson(raw);
  if (Array.isArray(parsed)) {
    return {
      source: `GET ${keyName} (array)`,
      items: parsed.map((p, idx) => ({ key: String(idx), post: typeof p === "object" && p ? p : { text: String(p ?? "") } }))
    };
  }
  if (parsed && typeof parsed === "object") {
    return {
      source: `GET ${keyName} (object)`,
      items: Object.entries(parsed).map(([k, v]) => ({ key: k, post: typeof v === "object" && v ? v : { text: String(v ?? "") } }))
    };
  }

  // 3. List ಆಗಿದ್ದರೆ
  const list = await upstashCmd(redisUrl, redisToken, ["LRANGE", keyName, "0", "-1"]);
  if (Array.isArray(list) && list.length > 0) {
    return {
      source: `LRANGE ${keyName}`,
      items: list.map((item, idx) => {
        const obj = parseMaybeJson(item);
        return { key: String(idx), post: typeof obj === "object" && obj ? obj : { text: String(obj ?? "") } };
      })
    };
  }

  return { source: keyName, items: [] };
}

export default async function handler(req, res) {
  if (req.method !== "POST" && req.method !== "GET") {
    return res.status(405).json({ error: "Method Not Allowed" });
  }

  // ಸರಳ ರಕ್ಷಣೆ: IMPORT_SECRET env ಇದ್ದರೆ ಮಾತ್ರ ಅನುಮತಿ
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
    if (!rawSa) {
      return res.status(500).json({ error: "FIREBASE_SERVICE_ACCOUNT missing" });
    }

    const keyName = String(req.query?.key || "posts");
    const dryRun = req.query?.dryRun === "1" || req.query?.dryRun === "true";

    const { source, items } = await readRedisPosts(redisUrl, redisToken, keyName);

    if (dryRun) {
      return res.status(200).json({
        dryRun: true,
        source,
        count: items.length,
        sample: items.slice(0, 3)
      });
    }

    const sa = JSON.parse(rawSa);
    const token = await getAccessToken(sa);
    const projectId = sa.project_id;

    let written = 0;
    const errors = [];

    for (const { key, post } of items) {
      const docId = makeDocId(key, post);
      const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/srinudi_posts/${encodeURIComponent(docId)}`;

      const fsRes = await fetch(url, {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ fields: toFirestoreFields(post, docId) })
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
      source,
      totalRead: items.length,
      written,
      errors
    });
  } catch (err) {
    console.error("import-redis error:", err);
    return res.status(500).json({ error: err?.message || "Import failed" });
  }
}
