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
    const decoded = Buffer.from(raw, "base64").toString("utf8");
    parsed = JSON.parse(decoded);
  }

  if (parsed.private_key && typeof parsed.private_key === "string") {
    parsed.private_key = parsed.private_key.replace(/\\n/g, "\n");
  }

  initializeApp({
    credential: cert(parsed),
    projectId: parsed.project_id || "shree-nudi"
  });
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
  try {
    initAdmin();
    const db = getFirestore();
    const col = db.collection("srinudi_posts");

    if (req.method === "GET") {
      const snap = await col.get();
      const posts = snap.docs.map((doc) => {
        const d = doc.data() || {};
        const createdAtMs =
          typeof d.createdAtMs === "number"
            ? d.createdAtMs
            : d.createdAt?.toMillis
              ? d.createdAt.toMillis()
              : 0;
        return {
          id: doc.id,
          text: d.text || "",
          photo: d.photo || "",
          likes: Number(d.likes || 0),
          cmts: Array.isArray(d.cmts) ? d.cmts : [],
          date: d.date || "",
          createdAtMs
        };
      });

      const settingsDoc = await db.collection("settings").doc("site").get();
      const settings = settingsDoc.exists ? settingsDoc.data() : {};

      return res.status(200).json({ posts, settings });
    }

    if (req.method === "POST") {
      const authRes = await requireAdmin(req);
      if (!authRes.ok) return res.status(authRes.status).json({ error: authRes.error });

      const { text = "", photo = "" } = req.body || {};
      if (!String(text).trim() && !String(photo).trim()) {
        return res.status(400).json({ error: "text or photo required" });
      }

      const nowMs = Date.now();
      const docRef = await col.add({
        text: String(text).trim(),
        photo: String(photo).trim(),
        likes: 0,
        cmts: [],
        createdAt: FieldValue.serverTimestamp(),
        createdAtMs: nowMs,
        date: new Date(nowMs).toLocaleString("kn-IN", { timeZone: "Asia/Kolkata" })
      });

      return res.status(201).json({ ok: true, id: docRef.id });
    }

    if (req.method === "PUT") {
      const authRes = await requireAdmin(req);
      if (!authRes.ok) return res.status(authRes.status).json({ error: authRes.error });

      const { id, text = "", photo = "" } = req.body || {};
      if (!id) return res.status(400).json({ error: "id required" });

      await col.doc(String(id)).set(
        {
          text: String(text).trim(),
          photo: String(photo).trim(),
          updatedAt: FieldValue.serverTimestamp()
        },
        { merge: true }
      );

      return res.status(200).json({ ok: true, id });
    }

    if (req.method === "DELETE") {
      const authRes = await requireAdmin(req);
      if (!authRes.ok) return res.status(authRes.status).json({ error: authRes.error });

      const id = req.query?.id || (req.body && req.body.id);
      if (!id) return res.status(400).json({ error: "id required" });

      await col.doc(String(id)).delete();
      return res.status(200).json({ ok: true, id });
    }

    return res.status(405).json({ error: "Method Not Allowed" });
  } catch (err) {
    console.error("api/posts error:", err);
    return res.status(500).json({ error: err?.message || "Internal Server Error" });
  }
}
