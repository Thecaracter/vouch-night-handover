// Vercel serverless function. vercel.json rewrites POST /handover here.
import { handleHandover } from "../src/handler.js";

export default async function handler(req: any, res: any) {
  if (req.method !== "POST") {
    res.status(405).json({ error: "POST only" });
    return;
  }
  const raw = typeof req.body === "string" ? req.body : JSON.stringify(req.body ?? {});
  const out = handleHandover(raw);
  res.status(out.status).json(out.body);
}
