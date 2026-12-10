import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setApiKey, start, pause, snapshot, hotelRequest, performAction, suggestReply } from "./hotel-agent.js";

const app = express();
const port = Number(process.env.PORT) || 3001;
const rootDir = path.dirname(fileURLToPath(import.meta.url));

// Allow only the hosted dashboard on GitHub Pages to call this local agent.
// Access-Control-Allow-Private-Network lets an https page reach 127.0.0.1 in Chrome.
const ALLOWED_ORIGINS = new Set(["https://ravindrapal211050.github.io"]);
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    res.setHeader("Access-Control-Allow-Private-Network", "true");
    if (req.method === "OPTIONS") return res.sendStatus(204);
  }
  next();
});

app.use(express.json({ limit: "32kb" }));

app.get("/api/local/state", (_req, res) => res.json(snapshot()));

app.post("/api/local/connect", (req, res) => {
  const key = String(req.body?.apiKey || "").trim();
  if (!key && !snapshot().connected) return res.status(400).json({ error: "Enter your hotel API key." });
  if (key) setApiKey(key);
  res.json(snapshot());
});

app.post("/api/local/start", (_req, res) => {
  try {
    start();
    res.json(snapshot());
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post("/api/local/pause", (_req, res) => {
  pause();
  res.json(snapshot());
});

app.post("/api/local/suggest-reply", (req, res) => {
  const text = req.body?.text;
  if (typeof text !== "string" || !text.trim()) return res.status(400).json({ error: "Enter the guest message first." });
  res.json(suggestReply(text));
});

app.post("/api/local/action/:action", async (req, res) => {
  try {
    await performAction(req.params.action, req.body || {});
    res.json(snapshot());
  } catch (error) {
    res.status(error.statusCode === 400 ? 400 : 502).json({ error: error.message });
  }
});

app.get("/api/local/proxy/status", async (_req, res) => {
  try {
    res.json(await hotelRequest("/status"));
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

app.use(express.static(path.resolve(rootDir, "../dist")));
app.get("/{*path}", (_req, res, next) => {
  res.sendFile(path.resolve(rootDir, "../dist/index.html"), (error) => {
    if (error) next();
  });
});

app.listen(port, "127.0.0.1", () => {
  console.log(`Hotel operations service listening on http://127.0.0.1:${port}`);
});
