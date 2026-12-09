// Drop-in client for forge.html (serve forge.html as public/index.html and add <script src="coach.js"></script>)
const FC = (() => {
  let tok = localStorage.getItem("forge_token");
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  async function api(p, o = {}) {
    if (!tok) { tok = (await (await fetch("/api/register", { method: "POST" })).json()).token; localStorage.setItem("forge_token", tok); }
    const r = await fetch("/api" + p, { ...o, headers: { "content-type": "application/json", authorization: "Bearer " + tok } });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || "Request failed");
    return j;
  }
  const post = (p, b) => api(p, { method: "POST", body: JSON.stringify(b || {}) });
  // Sends unsynced sessions and check-ins from FORGE's local state S. Safe to call repeatedly or offline.
  async function sync(S) {
    try {
      for (const s of S.ses.filter(x => !x.sy)) { await post("/log", { kind: "workout", date: s.date, cid: "w" + s.id, data: { dur: s.dur, ex: s.ex.map(e => ({ name: e.id, sets: e.sets })) } }); s.sy = 1; }
      for (const c of S.ci.filter(x => !x.sy)) { await post("/log", { kind: "checkin", date: c.date, cid: "c" + c.date, data: { sleep: c.sleep, energy: c.energy, sore: c.sore } }); c.sy = 1; }
    } catch (e) { /* offline: retry next time */ }
  }
  const logMeal = (date, d) => post("/log", { kind: "meal", date, cid: "m" + date, data: d }); // {foods:[],protein:bool,veg:bool,water_ml:n}
  async function mount(el) {
    el.innerHTML = `<h1>Coach</h1><div class=c id=cc>Loading…</div>`;
    const box = el.querySelector("#cc");
    try { const st = await api("/coach/state"); st.done ? chat(box) : ob(box, st.next); } catch (e) { box.textContent = e.message; }
  }
  function ob(box, qs) {
    box.innerHTML = `<h2>QUESTION</h2><p><b>${esc(qs.t)}</b></p>` + (qs.type === "choice"
      ? qs.c.map(c => `<button data-c="${esc(c)}" style="margin:0 6px 6px 0">${esc(c)}</button>`).join("")
      : `<input id=oa ${qs.type === "number" ? "type=number inputmode=decimal" : ""}><button class=b id=on>Next</button>`) + `<p class=wn id=oe></p>`;
    const go = async a => { try { const r = await post("/coach/onboard", { answer: a }); r.done ? chat(box) : ob(box, r.next); } catch (e) { box.querySelector("#oe").textContent = e.message; } };
    box.querySelectorAll("[data-c]").forEach(b => b.onclick = () => go(b.dataset.c));
    const n = box.querySelector("#on"); if (n) n.onclick = () => go(box.querySelector("#oa").value);
  }
  async function chat(box) {
    const hist = await api("/coach/messages").catch(() => []);
    const bub = m => `<p style="text-align:${m.role === "user" ? "right" : "left"}"><span class=c style="display:inline-block;margin:0;max-width:85%;text-align:left;${m.role === "user" ? "border-color:var(--pri)" : ""}">${esc(m.content)}</span></p>`;
    box.innerHTML = `<div id=cm>${hist.map(bub).join("") || `<p class=m>Ask your coach anything. It uses your real logs.</p>`}</div><div class=f><input id=ci2 placeholder="Talk to your coach"><button class=p id=cs>Send</button></div><button id=cp>Today's plan</button><p class=wn id=ce></p>`;
    const cm = box.querySelector("#cm"), inp = box.querySelector("#ci2"), er = box.querySelector("#ce");
    const add = m => { cm.insertAdjacentHTML("beforeend", bub(m)); scrollTo(0, document.body.scrollHeight); };
    const send = async () => {
      const t = inp.value.trim(); if (!t) return; inp.value = ""; er.textContent = ""; add({ role: "user", content: t });
      try { const r = await post("/coach/chat", { message: t }); add({ role: "assistant", content: r.reply }); } catch (e) { er.textContent = e.message; }
    };
    box.querySelector("#cs").onclick = send; inp.onkeydown = e => { if (e.key === "Enter") send(); };
    box.querySelector("#cp").onclick = async () => {
      er.textContent = "Building your plan…";
      try { const p = await post("/coach/plan"); er.textContent = ""; add({ role: "assistant", content: `${p.workout.title}\n` + p.workout.exercises.map(x => `• ${x.name}: ${x.sets} x ${x.reps}`).join("\n") + `\nWhy: ${p.workout.why}\n\nMeals: ` + p.meals.map(m => m.name).join(", ") + `\nRecovery: ${p.recovery}\nGoals: ` + p.goals.join(" | ") }); } catch (e) { er.textContent = e.message; }
    };
  }
  return { mount, sync, logMeal, api };
})();
