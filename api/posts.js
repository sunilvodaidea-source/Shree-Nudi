res.setHeader("Access-Control-Allow-Origin", "https://shree-nudi.vercel.app");
res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");

if (req.method === "OPTIONS") {
  return res.status(204).end();
}
