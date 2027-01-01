import crypto from "crypto";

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

function decodeFirestoreValue(val) {
  if (!val || typeof val !== "object") return null;
  if ("stringValue" in val) return val.stringValue;
  if ("integerValue" in val) return Number(val.integerValue);
  if ("doubleValue" in val) return Number(val.doubleValue);
  if ("booleanValue" in val) return Boolean(val.booleanValue);
  if ("timestampValue" in val) return val.timestampValue;
  if ("nullValue" in val) return null;
  if ("arrayValue" in val) {
    return (val.arrayValue?.values || []).map(decodeFirestoreValue);
  }
  if ("mapValue" in val) {
    const out = {};
    for (const [k, v] of Object.entries(val.mapValue?.fields || {})) {
      out[k] = decodeFirestoreValue(v);
    }
    return out;
  }
  return null;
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
    const rawSa = process.env.FIREBASE_SERVICE_ACCOUNT;
    if (!rawSa) {
      return res.status(500).json({ error: "FIREBASE_SERVICE_ACCOUNT ಹೊಂದಿಸಿಲ್ಲ" });
    }

    const sa = JSON.parse(rawSa);
    const projectId = sa.project_id;
    const token = await getAccessToken(sa);

    const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/srinudi_posts?pageSize=200`;
    const fsRes = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store"
    });

    const fsData = await fsRes.json();
    if (!fsRes.ok) {
      return res.status(502).json({ error: fsData?.error?.message || `Firestore HTTP ${fsRes.status}` });
    }

    const docs = Array.isArray(fsData.documents) ? fsData.documents : [];
    const posts = docs
      .map((doc) => {
        const fields = {};
        for (const [k, v] of Object.entries(doc.fields || {})) {
          fields[k] = decodeFirestoreValue(v);
        }
        const createdAtMs = fields.createdAt ? Date.parse(fields.createdAt) || 0 : 0;
        return {
          id: doc.name?.split("/").pop() || "",
          date: fields.createdAt ? new Date(fields.createdAt).toLocaleString("kn-IN") : "",
          createdAtMs,
          photo: fields.photo || "",
          text: fields.text || "",
          likes: Number(fields.likes ?? 0) || 0,
          cmts: Array.isArray(fields.cmts) ? fields.cmts : []
        };
      })
      .sort((a, b) => (a.createdAtMs || 0) - (b.createdAtMs || 0));

    return res.status(200).json({ posts });
  } catch (err) {
    setCors(req, res);
    console.error("api/posts error:", err);
    return res.status(500).json({ error: err?.message || "Internal Server Error" });
  }
}
