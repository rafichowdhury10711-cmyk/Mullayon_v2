// FORGE AI Coach backend. Run: ANTHROPIC_API_KEY=sk-... node server.js
import express from "express";
import { DatabaseSync } from "node:sqlite";
import crypto from "node:crypto";

const KEY = process.env.ANTHROPIC_API_KEY;               // stays on the server, never in the app
const MODEL = process.env.COACH_MODEL || "claude-sonnet-5-5";
const db = new DatabaseSync(process.env.DB || "forge.db");
db.exec(`
create table if not exists users(id integer primary key, token text unique not null, created text default current_timestamp);
create table if not exists profile(user_id integer primary key, data text not null, step integer not null default 0);
create table if not exists logs(id integer primary key, user_id integer not null, kind text not null, date text not null, cid text not null, data text not null, unique(user_id,kind,cid));
create index if not exists logs_u on logs(user_id,date);
create table if not exists msgs(id integer primary key, user_id integer not null, role text not null, content text not null, created text default current_timestamp);
create index if not exists msgs_u on msgs(user_id,id);
create table if not exists plans(id integer primary key, user_id integer not null, data text not null, created text default current_timestamp);
`);

const app = express();
app.use(express.json({ limit: "20kb" }));
app.use(express.static("public"));

const sha = s => crypto.createHash("sha256").update(s).digest("hex");
const all = (sql, ...a) => db.prepare(sql).all(...a);
const one = (sql, ...a) => db.prepare(sql).get(...a);
const run = (sql, ...a) => db.prepare(sql).run(...a);
const today = () => new Date().toISOString().slice(0, 10);

// ---------- auth: anonymous token per user (swap for real login later). Every query is scoped by req.uid.
app.use("/api", (req, res, next) => {
  if (req.path === "/register") return next();
  const t = (req.get("authorization") || "").replace("Bearer ", "");
  const u = t && one("select id from users where token=?", sha(t));
  if (!u) return res.status(401).json({ error: "unauthorized" });
  req.uid = u.id; next();
});
app.post("/api/register", (req, res) => {
  const token = crypto.randomBytes(24).toString("hex");
  run("insert into users(token) values(?)", sha(token));
  res.json({ token });
});
app.delete("/api/me", (req, res) => {        // privacy: delete everything
  for (const t of ["logs", "msgs", "plans", "profile"]) run(`delete from ${t} where user_id=?`, req.uid);
  run("delete from users where id=?", req.uid); res.json({ ok: true });
});

// ---------- onboarding: one question at a time
const Q = [
  { k: "age", t: "How old are you?", type: "number", min: 8, max: 100 },
  { k: "height_cm", t: "What is your height in cm?", type: "number", min: 100, max: 230 },
  { k: "weight_kg", t: "Current weight in kg? (optional, type skip)", type: "number", min: 25, max: 300, opt: 1 },
  { k: "activity", t: "How active are you on a normal day?", type: "choice", c: ["mostly sitting", "some walking", "quite active", "very active"] },
  { k: "level", t: "How would you rate your workout experience?", type: "choice", c: ["beginner", "some experience", "regular trainer"] },
  { k: "routine", t: "Describe your usual day (school or work, wake-up and sleep time).", type: "text" },
  { k: "foods", t: "Which foods can you usually get? Cheap and easy ones too.", type: "text" },
  { k: "diet", t: "Any food preference or food you avoid? (or skip)", type: "text", opt: 1 },
  { k: "equipment", t: "What workout equipment do you have? (or none)", type: "text" },
  { k: "limits", t: "Any injury, health concern or limitation I should know about? (or none)", type: "text" },
  { k: "goal", t: "What is your main goal?", type: "choice", c: ["strength", "fitness", "stamina", "mobility", "general wellness"] },
];
const prof = uid => { const r = one("select data,step from profile where user_id=?", uid); return r ? { d: JSON.parse(r.data), step: r.step } : { d: {}, step: 0 }; };
app.get("/api/coach/state", (req, res) => {
  const p = prof(req.uid); res.json({ done: p.step >= Q.length, next: Q[p.step] || null, step: p.step, total: Q.length });
});
app.post("/api/coach/onboard", (req, res) => {
  const p = prof(req.uid), qs = Q[p.step];
  if (!qs) return res.json({ done: true });
  let a = String(req.body?.answer ?? "").trim().slice(0, 300);
  if (!a && !qs.opt) return res.status(400).json({ error: "Please answer" });
  if (/^skip$/i.test(a) && qs.opt) a = "";
  else if (qs.type === "number" && a) {
    const n = Number(a);
    if (!(n >= qs.min && n <= qs.max)) return res.status(400).json({ error: `Enter a number between ${qs.min} and ${qs.max}` });
    a = n;
  } else if (qs.type === "choice" && !qs.c.includes(a)) return res.status(400).json({ error: "Pick one of the options" });
  p.d[qs.k] = a;
  run("insert into profile(user_id,data,step) values(?,?,?) on conflict(user_id) do update set data=excluded.data, step=excluded.step", req.uid, JSON.stringify(p.d), p.step + 1);
  res.json({ done: p.step + 1 >= Q.length, next: Q[p.step + 1] || null });
});

// ---------- tracking logs (workout / meal / checkin). Upsert by client id = safe offline re-sync.
const KINDS = new Set(["workout", "meal", "checkin"]);
app.post("/api/log", (req, res) => {
  const { kind, date, cid, data } = req.body || {};
  if (!KINDS.has(kind) || !/^\d{4}-\d\d-\d\d$/.test(date || "") || typeof data !== "object" || !data) return res.status(400).json({ error: "invalid log" });
  const s = JSON.stringify(data);
  if (s.length > 4000) return res.status(413).json({ error: "too large" });
  run("insert into logs(user_id,kind,date,cid,data) values(?,?,?,?,?) on conflict(user_id,kind,cid) do update set data=excluded.data, date=excluded.date",
    req.uid, kind, date, String(cid || crypto.randomUUID()).slice(0, 40), s);
  res.json({ ok: true });
});

// ---------- analytics from real rows only
function stats(uid, days = 14) {
  const from = new Date(Date.now() - days * 864e5).toISOString().slice(0, 10);
  const rows = all("select kind,date,data from logs where user_id=? and date>=? order by date", uid, from).map(r => ({ ...r, data: JSON.parse(r.data) }));
  const by = k => rows.filter(r => r.kind === k);
  const avg = (a, f) => { const v = a.map(f).filter(Number.isFinite); return v.length ? +(v.reduce((x, y) => x + y, 0) / v.length).toFixed(1) : null; };
  const days_ = a => new Set(a.map(r => r.date)).size;
  const w = by("workout"), m = by("meal"), c = by("checkin"), best = {};
  w.forEach(r => (r.data.ex || []).forEach(e => (e.sets || []).forEach(s => { const v = s.r * (s.w || 1); if (v > (best[e.name] || 0)) best[e.name] = v; })));
  return {
    window_days: days, from, workouts: w.length, workout_days: days_(w), best_set_score: best,
    checkins: c.length, avg_sleep_h: avg(c, r => r.data.sleep), avg_energy_1to5: avg(c, r => r.data.energy), avg_soreness_1to5: avg(c, r => r.data.sore),
    meal_days_logged: days_(m), protein_days: days_(m.filter(r => r.data.protein)), veg_days: days_(m.filter(r => r.data.veg)), avg_water_ml: avg(m, r => r.data.water_ml),
    recent: rows.slice(-12).map(r => `${r.date} ${r.kind} ${JSON.stringify(r.data).slice(0, 160)}`),
  };
}
app.get("/api/summary", (req, res) => res.json(stats(req.uid, Math.min(90, +req.query.days || 14))));

// ---------- the coach
const RULES = `You are COMMANDER, the personal fitness and wellness coach inside the FORGE app.
Rules:
- Use only the PROFILE and DATA below. If something is missing, say it is missing. Never invent workouts, numbers, progress or history. Missing data is not poor performance.
- Talk like a knowledgeable, supportive, disciplined coach: conversational, practical, usually under 180 words. Always explain WHY. Do not use repeated motivational quotes.
- Never shame or judge anyone's body. No weight targets, calorie targets or fat-loss pressure. Never use exercise as punishment.
- If MINOR is true: focus on healthy development, balanced meals, strength, energy and safe activity. No dieting, no weight-loss advice.
- Food advice: use only foods the user says they can get. Suggest simple balanced meals, never restrictive diets.
- Pain, injury, dizziness, illness or a medical worry: advise rest and a doctor. Never diagnose. Never train through pain.
- Missed workout: respond constructively and offer a smaller option.
- Safety and recovery outrank progression. Raise intensity only when logged data shows steady improvement.
- If the user mentions self-harm, an eating disorder or a crisis: respond with care and encourage contacting a trusted adult or a local emergency or crisis service.`;
const system = uid => { const p = prof(uid); return `${RULES}\n\nTODAY: ${today()}\nMINOR: ${p.d.age < 18}\nPROFILE: ${JSON.stringify(p.d)}\nDATA (real logs only): ${JSON.stringify(stats(uid, 14))}`; };

async function ask(sys, messages, max) {
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: MODEL, max_tokens: max, system: sys, messages }),
  });
  if (!r.ok) throw new Error("API " + r.status + " " + (await r.text()).slice(0, 200));
  return (await r.json()).content.filter(b => b.type === "text").map(b => b.text).join("\n");
}
function history(uid) {                         // API needs alternating roles starting with user
  const o = [];
  for (const m of all("select role,content from msgs where user_id=? order by id desc limit 20", uid).reverse()) {
    const l = o.at(-1);
    if (l && l.role === m.role) l.content += "\n" + m.content; else o.push({ role: m.role, content: m.content });
  }
  while (o[0]?.role === "assistant") o.shift();
  return o;
}
const hits = new Map();
const limited = uid => { const n = Date.now(), a = (hits.get(uid) || []).filter(t => n - t < 36e5); a.push(n); hits.set(uid, a); return a.length > 30; };
const CRISIS = /suicid|kill myself|self.?harm|starv|purge|eating disorder/i;
const fallback = uid => {                       // honest non-AI reply when no key is set
  const s = stats(uid, 7);
  return "Basic mode (no AI key set on the server). " + (s.workouts
    ? `Last 7 days: ${s.workouts} workout(s) on ${s.workout_days} day(s)` + (s.avg_sleep_h ? `, average sleep ${s.avg_sleep_h}h.` : ", no sleep data.") + " Log a check-in daily so your plan can adapt."
    : "No workouts are logged in the last 7 days, so there is nothing to analyze yet. Log one session and I will use it.");
};
app.get("/api/coach/messages", (req, res) => res.json(all("select role,content from msgs where user_id=? order by id desc limit 40", req.uid).reverse()));
app.post("/api/coach/chat", async (req, res) => {
  if (prof(req.uid).step < Q.length) return res.status(409).json({ error: "Finish onboarding first" });
  const msg = String(req.body?.message || "").trim().slice(0, 1000);
  if (!msg) return res.status(400).json({ error: "Empty message" });
  if (limited(req.uid)) return res.status(429).json({ error: "Too many messages. Try again in a while." });
  run("insert into msgs(user_id,role,content) values(?,?,?)", req.uid, "user", msg);
  let reply, source = "ai";
  if (CRISIS.test(msg)) { reply = "I'm glad you told me. This matters more than any workout. Please talk to a trusted adult, a doctor, or a local emergency or crisis service today. I can stay and talk with you too."; source = "safety"; }
  else if (!KEY) { reply = fallback(req.uid); source = "rules"; }
  else try { reply = await ask(system(req.uid), history(req.uid), 600); }
  catch (e) { console.error(e.message); return res.status(502).json({ error: "Coach is unavailable right now." }); }
  run("insert into msgs(user_id,role,content) values(?,?,?)", req.uid, "assistant", reply);
  res.json({ reply, source });
});
app.post("/api/coach/plan", async (req, res) => {
  if (!KEY) return res.status(501).json({ error: "Set ANTHROPIC_API_KEY to generate plans" });
  if (prof(req.uid).step < Q.length) return res.status(409).json({ error: "Finish onboarding first" });
  try {
    const t = await ask(system(req.uid) + `\nReturn ONLY JSON: {"workout":{"title":"","exercises":[{"name":"","sets":0,"reps":""}],"why":""},"meals":[{"name":"","uses":[""],"why":""}],"recovery":"","goals":["","",""]}. Use only foods the user listed. If recent check-ins show fatigue, soreness or poor sleep, make the workout lighter.`,
      [{ role: "user", content: "Create my plan for today." }], 900);
    const j = JSON.parse(t.replace(/```json|```/g, "").trim());
    run("insert into plans(user_id,data) values(?,?)", req.uid, JSON.stringify(j));
    res.json(j);
  } catch (e) { console.error(e.message); res.status(502).json({ error: "Could not generate a plan. Try again." }); }
});

app.listen(process.env.PORT || 3000, () => console.log("FORGE server on :" + (process.env.PORT || 3000)));
