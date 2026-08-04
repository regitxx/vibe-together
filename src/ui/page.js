/**
 * The dashboard, served from localhost. Self-contained: no CDN, no fonts, no
 * build step. Everything it renders arrives over SSE from the local server.
 *
 * Visual language matches the CLI: ochre for live human presence, cool slate
 * for infrastructure, brick reserved exclusively for collisions.
 */
export const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>vibe</title>
<style>
  :root {
    --ground:#F4F5F7; --raise:#FFFFFF; --ink:#12161B; --ink-mid:#46505C;
    --ink-soft:#6E7885; --rule:#DCDFE4; --rule-soft:#E7E9ED;
    --accent:#B8721C; --accent-soft:#F5EADA; --cool:#3F6273; --cool-soft:#E4EBEF;
    --alert:#A8433A; --alert-soft:#F8E9E7; --live:#1F8A5B;
    --mono:ui-monospace,"SF Mono",SFMono-Regular,"Cascadia Mono","JetBrains Mono",Menlo,Consolas,monospace;
    --sans:system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",sans-serif;
  }
  @media (prefers-color-scheme:dark){
    :root{
      --ground:#0E1216; --raise:#161B21; --ink:#E6EAEF; --ink-mid:#A8B2BE;
      --ink-soft:#7C8794; --rule:#262D35; --rule-soft:#1E242B;
      --accent:#E5A053; --accent-soft:#2B2318; --cool:#7FA6BA; --cool-soft:#1A2228;
      --alert:#D9776C; --alert-soft:#2B1C1A; --live:#4ECB8D;
    }
  }
  *{box-sizing:border-box;margin:0;padding:0}
  body{
    background:var(--ground);color:var(--ink);font-family:var(--sans);
    font-size:15px;line-height:1.5;-webkit-font-smoothing:antialiased;
    padding:2rem 1.25rem 4rem;
  }
  .wrap{max-width:56rem;margin:0 auto;display:flex;flex-direction:column;gap:1.5rem}

  header{display:flex;align-items:baseline;justify-content:space-between;gap:1rem;flex-wrap:wrap}
  .repo{font-family:var(--mono);font-size:1.15rem;font-weight:600;letter-spacing:-.02em}
  .meta{font-family:var(--mono);font-size:.75rem;color:var(--ink-soft);display:flex;align-items:center;gap:.5rem}
  .conn{width:7px;height:7px;border-radius:50%;background:var(--live);flex:none}
  .conn.down{background:var(--alert)}
  .conn.live{animation:pulse 2.6s ease-in-out infinite}
  @keyframes pulse{0%,100%{opacity:1}50%{opacity:.3}}
  @media (prefers-reduced-motion:reduce){.conn.live{animation:none}}

  /* collisions come first — the only thing worth interrupting for */
  .alerts{display:flex;flex-direction:column;gap:.5rem}
  .alert{
    background:var(--alert-soft);border:1px solid var(--rule);
    border-left:3px solid var(--alert);border-radius:4px;padding:.75rem 1rem;
    display:flex;gap:.65rem;align-items:baseline;
  }
  .alert .sym{color:var(--alert);font-weight:700;flex:none}
  .alert .txt{font-size:.9rem;color:var(--ink)}
  .alert code{font-family:var(--mono);font-size:.85em;color:var(--alert)}

  .people{display:flex;flex-direction:column;gap:.5rem}
  .person{
    background:var(--raise);border:1px solid var(--rule);border-radius:5px;
    padding:.9rem 1.1rem;display:grid;
    grid-template-columns:2.2rem 1fr auto;gap:.25rem .9rem;align-items:center;
  }
  .person.idle{opacity:.55}
  .person.self{border-left:3px solid var(--accent)}
  /* Every cell is placed explicitly. Implicit placement reorders rows when
     some children carry an explicit grid-row and others do not. */
  .avatar{
    grid-column:1;grid-row:1/3;width:2.2rem;height:2.2rem;border-radius:50%;
    background:var(--cool-soft);color:var(--cool);
    display:grid;place-items:center;font-family:var(--mono);
    font-size:.8rem;font-weight:600;position:relative;
  }
  .person.self .avatar{background:var(--accent-soft);color:var(--accent)}
  .avatar .dot{
    position:absolute;right:-1px;bottom:-1px;width:9px;height:9px;border-radius:50%;
    background:var(--live);border:2px solid var(--raise);
  }
  .person.idle .avatar .dot{background:var(--ink-soft)}
  .name{
    grid-column:2;grid-row:1;font-weight:600;
    display:flex;align-items:center;gap:.5rem;flex-wrap:wrap;
  }
  .tool{
    font-family:var(--mono);font-size:.65rem;text-transform:uppercase;
    letter-spacing:.08em;color:var(--ink-soft);border:1px solid var(--rule);
    border-radius:3px;padding:.1rem .35rem;
  }
  .when{
    grid-column:3;grid-row:1;font-family:var(--mono);font-size:.75rem;
    color:var(--ink-soft);text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap;
  }
  .files{grid-column:2;grid-row:2;font-family:var(--mono);font-size:.8rem;color:var(--ink-mid);word-break:break-all}
  .files .hit{color:var(--alert);font-weight:600}
  .branch{grid-column:3;grid-row:2;font-family:var(--mono);font-size:.75rem;color:var(--cool);text-align:right;white-space:nowrap}

  .empty{
    background:var(--raise);border:1px dashed var(--rule);border-radius:5px;
    padding:2.5rem 1.5rem;text-align:center;color:var(--ink-soft);
  }
  .empty .big{font-family:var(--mono);font-size:.95rem;color:var(--ink-mid);margin-bottom:.35rem}

  section > h2{
    font-family:var(--mono);font-size:.7rem;text-transform:uppercase;
    letter-spacing:.14em;color:var(--ink-soft);font-weight:500;
    padding-bottom:.5rem;border-bottom:1px solid var(--rule);margin-bottom:.75rem;
  }
  .feed{display:flex;flex-direction:column;gap:0}
  .ev{
    display:grid;grid-template-columns:4.5rem 1fr;gap:.75rem;
    padding:.45rem 0;border-bottom:1px solid var(--rule-soft);
    font-size:.85rem;
  }
  .ev:last-child{border-bottom:0}
  .ev .t{font-family:var(--mono);font-size:.75rem;color:var(--ink-soft);font-variant-numeric:tabular-nums}
  .ev .d{color:var(--ink-mid)}
  .ev .d b{color:var(--ink);font-weight:600}
  .ev .d code{font-family:var(--mono);font-size:.85em}

  footer{font-size:.78rem;color:var(--ink-soft);border-top:1px solid var(--rule);padding-top:1rem;display:flex;flex-direction:column;gap:.3rem}
  footer code{font-family:var(--mono)}
  @media (max-width:34rem){
    body{padding:1.25rem .9rem 3rem}
    .person{grid-template-columns:2.2rem 1fr;row-gap:.15rem}
    .avatar{grid-row:1/4}
    .when{grid-column:2;grid-row:3;text-align:left}
    .files{grid-row:2}
    .branch{grid-column:2;grid-row:3;text-align:right}
    .ev{grid-template-columns:1fr;gap:.1rem}
  }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div class="repo" id="repo">…</div>
    <div class="meta"><span class="conn live" id="conn"></span><span id="count">connecting</span></div>
  </header>

  <div class="alerts" id="alerts"></div>
  <div class="people" id="people"></div>

  <section id="feedwrap" hidden>
    <h2>Recent activity</h2>
    <div class="feed" id="feed"></div>
  </section>

  <footer>
    <div>Metadata only — file paths, branch, timestamps. Never code, diffs, or prompts.</div>
    <div>Served from your machine. Presence travels over your own git remote via <code>refs/vibe/live/*</code>.</div>
  </footer>
</div>

<script>
const $ = (id) => document.getElementById(id);

// Everything here originates on someone else's machine. It is inserted with
// textContent only — never innerHTML with record data.
function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

function initials(name) {
  const parts = String(name || '?').trim().split(/\\s+/).filter(Boolean);
  if (!parts.length) return '?';
  return (parts[0][0] + (parts[1]?.[0] || '')).toUpperCase();
}

function ago(ms, now) {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return s + 's';
  const m = Math.round(s / 60);
  if (m < 60) return m + 'm';
  const h = Math.round(m / 60);
  return h < 48 ? h + 'h' : Math.round(h / 24) + 'd';
}

let feedSeen = new Map();

function render(state) {
  const now = state.now;
  $('repo').textContent = state.repo;
  const active = state.people.filter(p => !p.idle).length;
  $('count').textContent = active + (active === 1 ? ' active' : ' active');

  // ---- collisions
  const alerts = $('alerts');
  alerts.replaceChildren();
  for (const c of state.collisions) {
    const box = el('div', 'alert');
    box.append(el('span', 'sym', '⚠'));
    const txt = el('div', 'txt');
    txt.append(el('span', null, 'You and '));
    txt.append(el('b', null, c.who));
    txt.append(el('span', null, ' are both editing '));
    c.files.forEach((f, i) => {
      if (i) txt.append(el('span', null, ', '));
      txt.append(el('code', null, f));
    });
    box.append(txt);
    alerts.append(box);
  }

  // ---- people
  const people = $('people');
  people.replaceChildren();

  if (!state.people.length) {
    const e = el('div', 'empty');
    e.append(el('div', 'big', 'Nobody is working in this repo right now.'));
    e.append(el('div', null, 'Teammates appear here within about 15 seconds of their first edit.'));
    people.append(e);
  }

  for (const p of state.people) {
    const row = el('div', 'person' + (p.idle ? ' idle' : '') + (p.self ? ' self' : ''));

    const av = el('div', 'avatar', initials(p.name));
    av.append(el('span', 'dot'));
    row.append(av);

    const name = el('div', 'name');
    name.append(el('span', null, p.self ? 'You' : p.name));
    if (p.tool && p.tool !== 'unknown') name.append(el('span', 'tool', p.tool));
    row.append(name);

    row.append(el('div', 'when', p.self && !p.idle ? 'now' : ago(p.lastEditAt, now)));

    const files = el('div', 'files');
    if (!p.files.length) files.append(el('span', null, '—'));
    p.files.forEach((f, i) => {
      if (i) files.append(el('span', null, ', '));
      files.append(el('span', p.collides.includes(f) ? 'hit' : null, f));
    });
    row.append(files);

    row.append(el('div', 'branch', p.branch || ''));
    people.append(row);
  }

  // ---- activity feed, accumulated client-side from state deltas
  for (const p of state.people) {
    if (p.self) continue;
    for (const f of p.files) {
      const key = p.id + '|' + f;
      const prev = feedSeen.get(key);
      if (prev !== p.lastEditAt) feedSeen.set(key, p.lastEditAt);
    }
  }
  const events = [...feedSeen.entries()]
    .map(([key, at]) => {
      const [id, file] = key.split('|');
      const person = state.people.find(x => x.id === id);
      return person ? { who: person.name, file, at } : null;
    })
    .filter(Boolean)
    .sort((a, b) => b.at - a.at)
    .slice(0, 12);

  const feed = $('feed');
  feed.replaceChildren();
  $('feedwrap').hidden = events.length === 0;
  for (const e of events) {
    const row = el('div', 'ev');
    row.append(el('div', 't', ago(e.at, now) + ' ago'));
    const d = el('div', 'd');
    d.append(el('b', null, e.who));
    d.append(el('span', null, ' edited '));
    d.append(el('code', null, e.file));
    row.append(d);
    feed.append(row);
  }
}

let es;
function connect() {
  es = new EventSource('/events');
  es.onopen = () => { $('conn').className = 'conn live'; };
  es.onmessage = (m) => {
    try { render(JSON.parse(m.data)); } catch {}
  };
  es.onerror = () => {
    $('conn').className = 'conn down';
    $('count').textContent = 'reconnecting';
    es.close();
    setTimeout(connect, 2000);
  };
}
connect();
</script>
</body>
</html>`;
