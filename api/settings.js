import { initializeApp, getApps, cert } from "firebase-admin/app";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { getAuth } from "firebase-admin/auth";

const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || "manjulachandumanjulachandu@gmail.com").toLowerCase();

function initAdmin() {
  if (getApps().length) return;
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) throw new Error("FIREBASE_SERVICE_ACCOUNT env missing");

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = JSON.parse(Buffer.from(raw, "base64").toString("utf8"));
  }

  if (parsed.private_key && typeof parsed.private_key === "string") {
    parsed.private_key = parsed.private_key.replace(/\\n/g, "\n");
  }

  initializeApp({
    credential: cert(parsed),
    projectId: parsed.project_id || "shree-nudi"
  });
}

function parseBody(req) {
  if (!req.body) return {};
  if (typeof req.body === "string") {
    try {
      return JSON.parse(req.body);
    } catch {
      return {};
    }
  }
  return req.body;
}

async function requireAdmin(req) {
  const authHeader = req.headers.authorization || "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  if (!token) return { ok: false, status: 401, error: "Missing Bearer token" };

  initAdmin();
  const decoded = await getAuth().verifyIdToken(token);
  const email = (decoded.email || "").toLowerCase();
  if (!email || email !== ADMIN_EMAIL) {
    return { ok: false, status: 403, error: "Forbidden: admin access only" };
  }
  return { ok: true, decoded };
}

export default async function handler(req, res) {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  let step = "init";
  try {
    initAdmin();
    const db = getFirestore();
    const docRef = db.collection("settings").doc("site");

    if (req.method === "GET") {
      step = "read_settings";
      const snap = await docRef.get();
      return res.status(200).json({ settings: snap.exists ? snap.data() : {} });
    }

    if (req.method === "POST") {
      step = "verify_admin";
      const authRes = await requireAdmin(req);
      if (!authRes.ok) return res.status(authRes.status).json({ error: authRes.error });

      step = "write_settings";
      const body = parseBody(req);
      const payload = {
        sharadaPhoto: String(body.sharadaPhoto ?? "").trim(),
        cornerPhoto: String(body.cornerPhoto ?? "").trim(),
        updatedAt: FieldValue.serverTimestamp()
      };

      await docRef.set(payload, { merge: true });
      return res.status(200).json({
        ok: true,
        settings: {
          sharadaPhoto: payload.sharadaPhoto,
          cornerPhoto: payload.cornerPhoto
        }
      });
    }

    return res.status(405).json({ error: "Method Not Allowed" });
  } catch (err) {
    console.error("api/settings error:", step, err);
    return res.status(500).json({
      error: err?.message || "Internal Server Error",
      step,
      code: err?.code || null
    });
  }
}
