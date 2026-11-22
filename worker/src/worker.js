// balloon-prep-qa: students ask their instructor, the instructor answers in a hub. Anyone can report a problem with a question.
// No accounts. A class has a public join code and a secret hub key; a student has a secret key. Only hashes are stored.
import { pushKey, subscribe, unsubscribe, notifyAnswer, dropSubs } from './push.js';
import { authRoute, AUTH_RATE, AUTH_SLOW } from './auth.js';  // optional student accounts: /api/auth/*, /api/me/*
// Rate limits key on a salted SHA-256 of the caller's IP (the raw IP is never stored; rows older than 2 days are pruned).
const PROD_ORIGINS = ['https://brianfliesballoons.github.io'];
const ALPHA = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const LIM = { name: 60, cls: 80, text: 2000, perDay: 50, topic: 40, qid: 20, report: 1000, own: 20 };
const HOUR = 36e5, DAY = 864e5;
// [window ms, max] per bucket, per IP. A whole class joining from one school Wi-Fi in an hour stays well under 'join'.
const RATE = {
  class: [[HOUR, 5], [DAY, 20]],
  join: [[HOUR, 60], [DAY, 300]],
  report: [[HOUR, 12], [DAY, 50]],
  score: [[HOUR, 30], [DAY, 200]],
  share: [[HOUR, 120], [DAY, 600]],
  ...AUTH_RATE,
};
const JOINS_PER_CLASS_DAY = 150;   // new students one class can take in 24 h
const REPORTS_MAX = 5000;          // open reports kept before new ones are refused
const KINDS = ['wrong', 'confusing', 'typo', 'other'];
const REF_RE = /^(q|lesson|card):[A-Za-z0-9_.-]{1,40}$/;
// Practice-test scores a student chose to send (added 2026-10-23): the score, time, per-area results and per-area flag counts.
// Since 2026-10-26 also how many were skipped (not answered, never counted as missed) out of the test's length, and, only when the
// student ticks "Include the questions I missed", each missed question's id with the answer they picked (0-2). Never question text.
const SC = {
  areas: ['REG', 'AIR', 'WXS', 'WXT', 'THY', 'OPS', 'ADM', 'DAC', 'FOI'], tracks: ['P', 'C'], pass: 70,
  maxN: 200, maxSec: 7 * 864e2, body: 12000,  // questions in one test, active seconds, bytes in one POST (200 missed questions fit)
  maxMiss: 200, qid: /^[A-Z]{2,6}-[A-Z0-9]{1,10}$/,   // missed questions in one score, and the bank's question id pattern (REG-001, REG-1001, DAC-S01)
  perDay: 20, keep: 200, list: 500,           // per student per 24 h, kept per student, rows the hub gets
  views: ['all', 'weekly'], week: 7 * 864e5,
};
// Shared study progress (added 2026-11-22): only when the student turns on "Share my progress with <instructor>".
// Question ids with the student's latest pick, never question text; the hub looks the questions up in its own bank.
const SH = { body: 40000, max: 1500, states: ['none', 'notyet', 'close', 'ready'] };
function shareIn(b, now) {
  const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
  if (!SC.tracks.includes(b.track)) return 'Unknown test';
  const list = v => {
    if (!Array.isArray(v) || v.length > SH.max) return null;
    const out = [];
    for (const x of v) { if (!Array.isArray(x) || x.length !== 2 || typeof x[0] !== 'string' || !SC.qid.test(x[0]) || !int(x[1], -1, 2)) return null; out.push([x[0], x[1]]); }
    return out;
  };
  const flags = list(b.flags), due = list(b.due);
  if (!flags || !due) return 'That progress does not add up';
  const r = b.rdy || {}, rdy = { state: SH.states.includes(r.state) ? r.state : 'none' };
  for (const k of ['shown', 'prof', 'keys', 'full', 'answered']) if (r[k] != null) { if (!int(r[k], 0, 100000)) return 'That progress does not add up'; rdy[k] = r[k]; }
  if (r.last != null) { if (!Array.isArray(r.last) || r.last.length > 3 || !r.last.every(x => int(x, 0, 100))) return 'That progress does not add up'; rdy.last = r.last; }
  return JSON.stringify({ track: b.track, at: now, flags, due, rdy });
}
// a sent score -> the row to store, or a string saying what is wrong with it
function scoreIn(b, now) {
  const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
  if (!SC.tracks.includes(b.track)) return 'Unknown test';
  if (!int(b.n, 1, SC.maxN) || !int(b.right, 0, b.n)) return 'That score does not add up';
  if (!int(b.sec, 0, SC.maxSec)) return 'That test time does not add up';
  if (!int(b.taken, now - 366 * DAY, now + DAY)) return 'That test date does not add up';
  const a = b.areas, f = b.flags == null ? {} : b.flags;
  if (!a || typeof a !== 'object' || Array.isArray(a) || typeof f !== 'object' || Array.isArray(f)) return 'That score does not add up';
  const areas = {}, flags = {}; let n = 0, r = 0;
  for (const [k, v] of Object.entries(a)) {
    if (!SC.areas.includes(k) || !Array.isArray(v) || v.length !== 2 || !int(v[1], 1, b.n) || !int(v[0], 0, v[1])) return 'That score does not add up';
    areas[k] = [v[0], v[1]]; n += v[1]; r += v[0];
  }
  if (n !== b.n || r !== b.right) return 'That score does not add up';
  for (const [k, v] of Object.entries(f)) {
    if (!areas[k] || !int(v, 0, areas[k][1])) return 'That flag count does not add up';
    if (v) flags[k] = v;
  }
  // optional (2026-10-26): of = questions in the test as it started, skipped = of - n (not answered), missed = [{id, pick}] for every wrong answer
  let of = null, skipped = null, missed = null;
  if (b.of != null) { if (!int(b.of, b.n, SC.maxN)) return 'That test length does not add up'; of = b.of; }
  if (b.skipped != null) {
    if (!int(b.skipped, 0, SC.maxN - b.n) || (of != null && b.skipped !== of - b.n)) return 'That skipped count does not add up';
    skipped = b.skipped;
  } else if (of != null) skipped = of - b.n;
  if (b.missed != null) {
    const m = b.missed;
    if (!Array.isArray(m) || m.length > SC.maxMiss) return 'That list of missed questions is too long';
    if (m.length !== b.n - b.right) return 'That list of missed questions does not add up';
    const seen = new Set(), out = [];
    for (const x of m) {
      if (!x || typeof x !== 'object' || Array.isArray(x) || Object.keys(x).some(k => k !== 'id' && k !== 'pick')) return 'That list of missed questions does not add up';
      if (typeof x.id !== 'string' || x.id.length > 40 || !SC.qid.test(x.id) || seen.has(x.id) || !int(x.pick, 0, 2)) return 'That list of missed questions does not add up';
      seen.add(x.id); out.push({ id: x.id, pick: x.pick });
    }
    missed = JSON.stringify(out);
  }
  const pct = Math.round(b.right / b.n * 100);
  return { track: b.track, n: b.n, r: b.right, pct, pass: pct >= SC.pass ? 1 : 0, sec: b.sec, areas: JSON.stringify(areas), flags: JSON.stringify(flags), taken: b.taken, missed, skipped, of };
}
const scoreOut = s => ({ id: s.id, sid: s.sid, track: s.track, n: s.n, right: s.r, pct: s.pct, pass: s.pass, sec: s.sec, areas: JSON.parse(s.areas), flags: JSON.parse(s.flags || '{}'), taken: s.taken, created: s.created,
  missed: s.missed ? JSON.parse(s.missed) : null, skipped: s.skipped ?? null, of: s.of_n ?? null });
// weekly summary: per student over the last 7 days, tests sent, average, per-area totals and flag counts added up
function scoreWeek(rows) {
  const by = new Map();
  for (const s of rows.map(scoreOut)) {
    const w = by.get(s.sid) || { sid: s.sid, tests: 0, sum: 0, pass: 0, tracks: {}, areas: {}, flags: {}, last: 0 };
    w.tests++; w.sum += s.pct; w.pass += s.pass; w.tracks[s.track] = (w.tracks[s.track] || 0) + 1; w.last = Math.max(w.last, s.created);
    for (const [k, [r, t]] of Object.entries(s.areas)) { const x = w.areas[k] || (w.areas[k] = [0, 0]); x[0] += r; x[1] += t; }
    for (const [k, v] of Object.entries(s.flags)) w.flags[k] = (w.flags[k] || 0) + v;
    by.set(s.sid, w);
  }
  return [...by.values()].map(({ sum, ...w }) => ({ ...w, avg: Math.round(sum / w.tests) })).sort((x, y) => y.last - x.last);
}
const SLOW = {
  class: 'A lot of classes have been started from this network recently. Please try again in an hour.',
  join: 'A lot of students have joined from this network in the last hour. Please wait a few minutes and try again.',
  report: 'Thanks, we have plenty of reports from you for now. Please try again in an hour.',
  score: 'A lot of scores have been sent from this network recently. Please try again in an hour.',
  ...AUTH_SLOW,
};

const rand = n => { const b = crypto.getRandomValues(new Uint8Array(n)); return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const code6 = () => { const b = crypto.getRandomValues(new Uint8Array(6)); return [...b].map(x => ALPHA[x % ALPHA.length]).join(''); };
const sha = async s => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map(x => x.toString(16).padStart(2, '0')).join('');
const clean = (s, n) => String(s ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, n);
// "Brian  Lynch", "brian lynch.", "BRIAN-LYNCH" all compare equal
const norm = s => String(s ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

const origins = env => PROD_ORIGINS.concat(String(env.DEV_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean));
function cors(req, env) {
  const o = req.headers.get('Origin'), ok = origins(env);
  return { 'Access-Control-Allow-Origin': ok.includes(o) ? o : ok[0], 'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-Student', 'Vary': 'Origin' };
}

let SALT = null;
async function salt(env) {
  if (SALT) return SALT;
  await env.DB.prepare("INSERT OR IGNORE INTO meta(k,v) VALUES('salt',?)").bind(rand(32)).run();
  SALT = (await env.DB.prepare("SELECT v FROM meta WHERE k='salt'").first()).v;
  return SALT;
}
// null when allowed (and the hit is recorded), otherwise the friendly message
async function limited(env, req, bucket) {
  const ip = req.headers.get('CF-Connecting-IP') || 'unknown';
  const who = await sha((await salt(env)) + '|' + ip), now = Date.now();
  for (const [win, max] of RATE[bucket]) {
    const r = await env.DB.prepare('SELECT COUNT(*) n FROM hits WHERE bucket=? AND who=? AND t>?').bind(bucket, who, now - win).first();
    if (r.n >= max) return SLOW[bucket];
  }
  await env.DB.batch([
    env.DB.prepare('INSERT INTO hits(bucket,who,t) VALUES(?,?,?)').bind(bucket, who, now),
    env.DB.prepare('DELETE FROM hits WHERE t<?').bind(now - 2 * DAY),
  ]);
  return null;
}

async function body(req) { try { const b = await req.json(); return b && typeof b === 'object' ? b : {}; } catch { return {}; } }
// like body(), but null when the request is bigger than max bytes
async function bodyMax(req, max) { const t = await req.text().catch(() => ''); if (new TextEncoder().encode(t).length > max) return null; try { const b = JSON.parse(t); return b && typeof b === 'object' ? b : {}; } catch { return {}; } }
async function admin(env, req, code) {
  const k = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/, '');
  if (!k) return null;
  const c = await env.DB.prepare('SELECT * FROM classes WHERE code=?').bind(code).first();
  return c && c.admin_hash === await sha(k) ? c : null;
}
async function student(env, req, code) {
  const [sid, key] = (req.headers.get('X-Student') || '').split('.');
  if (!sid || !key) return null;
  const s = await env.DB.prepare('SELECT * FROM students WHERE sid=? AND code=?').bind(sid, code).first();
  return s && s.key_hash === await sha(key) ? s : null;
}
// a student's questions and scores go first (they reference the student row)
const dropStudent = (env, code, sid) => env.DB.batch([
  dropSubs(env, sid, code),
  env.DB.prepare('DELETE FROM shares WHERE sid=? AND code=?').bind(sid, code),
  env.DB.prepare('DELETE FROM scores WHERE sid=? AND code=?').bind(sid, code),
  env.DB.prepare('DELETE FROM questions WHERE sid=? AND code=?').bind(sid, code),
  env.DB.prepare('DELETE FROM students WHERE sid=? AND code=?').bind(sid, code),
]);

async function sameName(env, inorm) {
  const missing = await env.DB.prepare('SELECT code,instructor FROM classes WHERE inorm IS NULL LIMIT 500').all();
  if (missing.results.length) await env.DB.batch(missing.results.map(c => env.DB.prepare('UPDATE classes SET inorm=? WHERE code=?').bind(norm(c.instructor), c.code)));
  return (await env.DB.prepare('SELECT code,admin_hash FROM classes WHERE inorm=?').bind(inorm).all()).results;
}

export default {
  async fetch(req, env, ctx) {
    const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors(req, env) } });
    const err = (status, msg) => json({ error: msg }, status);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req, env) });
    const url = new URL(req.url), p = url.pathname.split('/').filter(Boolean);
    if (p[0] !== 'api') return new Response('Not found', { status: 404 });
    try {
      if (p[1] === 'auth' || p[1] === 'me') return await authRoute(req, env, p, { json, err, limited, origins, salt });
      // POST /api/reports {ref, kind, text} -> {ok}. Anonymous.
      if (p[1] === 'reports' && p.length === 2 && req.method === 'POST') {
        const b = await body(req), ref = clean(b.ref, 60), kind = clean(b.kind, 20), text = clean(b.text, LIM.report);
        if (!REF_RE.test(ref)) return err(400, 'That report is not about anything we know');
        if (!KINDS.includes(kind)) return err(400, 'Pick what is wrong first');
        const slow = await limited(env, req, 'report'); if (slow) return err(429, slow);
        const n = await env.DB.prepare('SELECT COUNT(*) n FROM reports').first();
        if (n.n >= REPORTS_MAX) return err(503, 'We cannot take new reports right now. Please try again tomorrow.');
        await env.DB.prepare('INSERT INTO reports(id,ref,kind,text,created) VALUES(?,?,?,?,?)').bind(rand(9), ref, kind, text || null, Date.now()).run();
        return json({ ok: true });
      }

      // POST /api/classes {name, instructor, own?:[{code,key}]} -> {code, adminKey, name, instructor}
      if (p[1] === 'classes' && p.length === 2 && req.method === 'POST') {
        const b = await body(req), name = clean(b.name, LIM.cls), instructor = clean(b.instructor, LIM.name), inorm = norm(instructor);
        if (!instructor || !inorm) return err(400, 'Instructor name is required');
        const slow = await limited(env, req, 'class'); if (slow) return err(429, slow);
        const twins = await sameName(env, inorm);
        if (twins.length) {
          const own = Array.isArray(b.own) ? b.own.slice(0, LIM.own) : [];
          let proven = false;
          for (const o of own) {
            if (!o || typeof o.code !== 'string' || typeof o.key !== 'string') continue;
            const t = twins.find(c => c.code === o.code.toUpperCase());
            if (t && t.admin_hash === await sha(o.key)) { proven = true; break; }
          }
          if (!proven) return err(409, `There is already a class for an instructor named ${instructor.replace(/[\s.,;:!?]+$/, '')}. If that is you, open your instructor hub on this device first (use your private hub link), then start the new class. If you are a different instructor with the same name, add a middle initial.`);
        }
        const adminKey = rand(24), cname = name || `${instructor}'s class`;
        for (let i = 0; i < 5; i++) {
          const code = code6();
          const r = await env.DB.prepare('INSERT OR IGNORE INTO classes(code,name,instructor,admin_hash,created,inorm) VALUES(?,?,?,?,?,?)')
            .bind(code, cname, instructor, await sha(adminKey), Date.now(), inorm).run();
          if (r.meta.changes) return json({ code, adminKey, name: cname, instructor });
        }
        return err(500, 'Could not make a class code');
      }
      if (p[1] !== 'classes' || !p[2]) return err(404, 'Not found');
      // the class's 6-character code, or its easy word code (alias, set by hand with wrangler only; never 6 characters, so it can't clash)
      let typed = p[2]; try { typed = decodeURIComponent(typed); } catch {}
      typed = typed.toUpperCase().replace(/[^A-Z0-9]/g, '');
      const cls = await env.DB.prepare('SELECT code,name,instructor,verified FROM classes WHERE code=?1 OR alias=?1').bind(typed).first();
      if (!cls) return err(404, 'No class with that code');
      const code = cls.code;

      // GET /api/classes/:code -> public class info (for the join screen), incl. verified 0/1
      if (p.length === 3 && req.method === 'GET') return json(cls);

      if (p[3] === 'students') {
        // POST /api/classes/:code/students {name} -> {sid, key, name, class}
        if (p.length === 4 && req.method === 'POST') {
          const name = clean((await body(req)).name, LIM.name);
          if (!name) return err(400, 'Your name is required');
          const slow = await limited(env, req, 'join'); if (slow) return err(429, slow);
          const n = await env.DB.prepare('SELECT COUNT(*) n FROM students WHERE code=? AND created>?').bind(code, Date.now() - DAY).first();
          if (n.n >= JOINS_PER_CLASS_DAY) return err(429, 'This class has had a lot of new students today. Please try again tomorrow, or ask your instructor.');
          const sid = rand(9), key = rand(24);
          await env.DB.prepare('INSERT INTO students(sid,code,name,key_hash,created) VALUES(?,?,?,?,?)').bind(sid, code, name, await sha(key), Date.now()).run();
          return json({ sid, key, name, class: cls });
        }
        // DELETE /api/classes/:code/students/me (X-Student) -> the student leaves and their questions are deleted
        if (p[4] === 'me' && p.length === 5 && req.method === 'DELETE') {
          const s = await student(env, req, code); if (!s) return err(401, 'Not in this class');
          await dropStudent(env, code, s.sid);
          return json({ ok: true });
        }
        // DELETE /api/classes/:code/students/:sid (hub) -> the instructor removes a student and their questions
        if (p[4] && p.length === 5 && req.method === 'DELETE') {
          if (!await admin(env, req, code)) return err(401, 'Hub key not recognised');
          const r = await dropStudent(env, code, p[4]);
          return r[r.length - 1].meta.changes ? json({ ok: true }) : err(404, 'That student is not in this class');
        }
      }

      if (p[3] === 'questions') {
        // student: GET mine, POST new, POST :id/seen
        if (p[4] === 'mine' && req.method === 'GET') {
          const s = await student(env, req, code); if (!s) return err(401, 'Not in this class');
          const r = await env.DB.prepare('SELECT id,topic,qid,picked,text,created,answer,answered,seen FROM questions WHERE sid=? ORDER BY created DESC LIMIT 200').bind(s.sid).all();
          return json({ name: s.name, class: cls, questions: r.results });
        }
        if (p.length === 4 && req.method === 'POST') {
          const s = await student(env, req, code); if (!s) return err(401, 'Not in this class');
          const b = await body(req), text = clean(b.text, LIM.text);
          if (!text) return err(400, 'Type your question first');
          const n = await env.DB.prepare('SELECT COUNT(*) n FROM questions WHERE sid=? AND created>?').bind(s.sid, Date.now() - DAY).first();
          if (n.n >= LIM.perDay) return err(429, 'That is a lot of questions for one day. Try again tomorrow.');
          const picked = [0, 1, 2].includes(b.picked) ? b.picked : null;
          const q = { id: rand(9), topic: clean(b.topic, LIM.topic) || null, qid: clean(b.qid, LIM.qid) || null, picked, text, created: Date.now() };
          await env.DB.prepare('INSERT INTO questions(id,code,sid,topic,qid,picked,text,created) VALUES(?,?,?,?,?,?,?,?)').bind(q.id, code, s.sid, q.topic, q.qid, q.picked, q.text, q.created).run();
          return json(q);
        }
        if (p[5] === 'seen' && req.method === 'POST') {
          const s = await student(env, req, code); if (!s) return err(401, 'Not in this class');
          await env.DB.prepare('UPDATE questions SET seen=1 WHERE id=? AND sid=?').bind(p[4], s.sid).run();
          return json({ ok: true });
        }
        // instructor: POST :id/answer {text}
        if (p[5] === 'answer' && req.method === 'POST') {
          if (!await admin(env, req, code)) return err(401, 'Hub key not recognised');
          const text = clean((await body(req)).text, LIM.text);
          if (!text) return err(400, 'Type an answer first');
          const r = await env.DB.prepare('UPDATE questions SET answer=?, answered=?, seen=0 WHERE id=? AND code=?').bind(text, Date.now(), p[4], code).run();
          if (r.meta.changes) ctx.waitUntil(notifyAnswer(env, code, p[4])); // phone notification; never holds up or breaks the answer
          return r.meta.changes ? json({ ok: true }) : err(404, 'Question not found');
        }
        // instructor (or a helper holding the hub key): POST :id/draft {text} -> a suggested answer, shown only in the hub.
        // Never touches answer/seen; only for questions still waiting. Empty text clears the draft.
        if (p[5] === 'draft' && req.method === 'POST') {
          if (!await admin(env, req, code)) return err(401, 'Hub key not recognised');
          const text = clean((await body(req)).text, LIM.text);
          const r = await env.DB.prepare('UPDATE questions SET draft=? WHERE id=? AND code=? AND answered IS NULL').bind(text || null, p[4], code).run();
          if (r.meta.changes) return json({ ok: true });
          const q = await env.DB.prepare('SELECT answered FROM questions WHERE id=? AND code=?').bind(p[4], code).first();
          return q ? err(409, 'That question is already answered') : err(404, 'Question not found');
        }
      }
      // push (student): GET -> {key} (null = notifications off), POST subscribe {endpoint, keys}, POST unsubscribe {endpoint?}
      if (p[3] === 'push') {
        const s = await student(env, req, code); if (!s) return err(401, 'Not in this class');
        if (p.length === 4 && req.method === 'GET') return json(pushKey(env));
        if ((p[4] === 'subscribe' || p[4] === 'unsubscribe') && req.method === 'POST') { const r = await (p[4] === 'subscribe' ? subscribe : unsubscribe)(env, s, await body(req)); return r.error ? err(400, r.error) : json(r); }
      }
      if (p[3] === 'scores') {
        // POST /api/classes/:code/scores (student) {track, n, right, sec, areas:{AREA:[right,total]}, flags?:{AREA:count}, taken, of?, skipped?, missed?:[{id,pick}]} -> {ok, id, created, dup?, updated?, withMissed?}
        // n = questions answered; skipped ones are never missed. The same test (same student, same taken time) is stored once; sending it again
        // returns the first copy's time. If the first copy went without its missed questions and this one carries them (same n and right),
        // they are added to that copy (updated:true, and it counts as new again in the hub); a copy that already has them is never changed.
        if (p.length === 4 && req.method === 'POST') {
          const s = await student(env, req, code); if (!s) return err(401, 'Not in this class');
          const b = await bodyMax(req, SC.body); if (!b) return err(413, 'That score is too big to send');
          const now = Date.now(), row = scoreIn(b, now);
          if (typeof row === 'string') return err(400, row);
          const had = await env.DB.prepare('SELECT id,created,n,r,missed FROM scores WHERE sid=? AND taken=?').bind(s.sid, row.taken).first();
          if (had) {
            if (row.missed && had.missed == null && had.n === row.n && had.r === row.r) {
              // created moves to now, so the copy counts as new in the hub and comes to the top of that student's scores
              const r = await env.DB.prepare('UPDATE scores SET missed=?, skipped=COALESCE(skipped,?), of_n=COALESCE(of_n,?), created=? WHERE id=? AND missed IS NULL').bind(row.missed, row.skipped, row.of, now, had.id).run();
              if (r.meta.changes) return json({ ok: true, dup: true, updated: true, id: had.id, created: now });
            }
            return json({ ok: true, dup: true, id: had.id, created: had.created, ...(had.missed != null ? { withMissed: true } : {}) });
          }
          const n = await env.DB.prepare('SELECT COUNT(*) n FROM scores WHERE sid=? AND created>?').bind(s.sid, now - DAY).first();
          if (n.n >= SC.perDay) return err(429, 'That is a lot of scores for one day. Try again tomorrow.');
          const slow = await limited(env, req, 'score'); if (slow) return err(429, slow);
          const id = rand(9);
          await env.DB.batch([
            env.DB.prepare('INSERT OR IGNORE INTO scores(id,code,sid,track,n,r,pct,pass,sec,areas,flags,taken,created,missed,skipped,of_n) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
              .bind(id, code, s.sid, row.track, row.n, row.r, row.pct, row.pass, row.sec, row.areas, row.flags, row.taken, now, row.missed, row.skipped, row.of),
            env.DB.prepare('DELETE FROM scores WHERE sid=? AND id NOT IN (SELECT id FROM scores WHERE sid=? ORDER BY created DESC LIMIT ?)').bind(s.sid, s.sid, SC.keep),
          ]);
          const got = await env.DB.prepare('SELECT id,created FROM scores WHERE sid=? AND taken=?').bind(s.sid, row.taken).first();
          return json({ ok: true, id: got ? got.id : id, created: got ? got.created : now, ...(got && got.id !== id ? { dup: true } : {}) });
        }
        // DELETE /api/classes/:code/scores/mine (student) -> every score this student sent is deleted (the app calls it when they leave the class)
        if (p[4] === 'mine' && p.length === 5 && req.method === 'DELETE') {
          const s = await student(env, req, code); if (!s) return err(401, 'Not in this class');
          const r = await env.DB.prepare('DELETE FROM scores WHERE sid=? AND code=?').bind(s.sid, code).run();
          return json({ ok: true, deleted: r.meta.changes });
        }
        const c = await admin(env, req, code); if (!c) return err(401, 'Hub key not recognised');
        // GET /api/classes/:code/scores (hub) -> {view, seen, scores} with every score (each with missed|null, skipped|null, of|null), or {view:'weekly', seen, since, weekly} with the 7-day summary only
        if (p.length === 4 && req.method === 'GET') {
          const view = c.score_view || 'all', seen = c.scores_seen || 0;
          if (view === 'weekly') {
            const since = Date.now() - SC.week;
            const r = await env.DB.prepare('SELECT * FROM scores WHERE code=? AND created>? ORDER BY created DESC LIMIT 2000').bind(code, since).all();
            const f = await env.DB.prepare('SELECT COUNT(*) n FROM scores WHERE code=? AND created>?').bind(code, seen).first();
            return json({ view, seen, since, fresh: f.n, weekly: scoreWeek(r.results) });
          }
          const r = await env.DB.prepare('SELECT * FROM scores WHERE code=? ORDER BY created DESC LIMIT ?').bind(code, SC.list).all();
          return json({ view, seen, scores: r.results.map(scoreOut) });
        }
        // POST /api/classes/:code/scores/seen (hub) {t?} -> scores sent up to t (default now) stop counting as new
        if (p[4] === 'seen' && p.length === 5 && req.method === 'POST') {
          const now = Date.now(), t = Number((await body(req)).t), upto = Number.isFinite(t) && t > 0 ? Math.min(t, now) : now;
          await env.DB.prepare('UPDATE classes SET scores_seen=MAX(scores_seen,?) WHERE code=?').bind(Math.floor(upto), code).run();
          return json({ ok: true });
        }
      }
      if (p[3] === 'share') {
        // POST /api/classes/:code/share (student) {track, flags:[[qid,pick]], due:[[qid,pick]], rdy} -> {ok, at}: replaces this student's shared progress
        // DELETE /api/classes/:code/share (student) -> sharing off, the shared copy is deleted
        if (p.length === 4 && (req.method === 'POST' || req.method === 'DELETE')) {
          const s = await student(env, req, code); if (!s) return err(401, 'Not in this class');
          if (req.method === 'DELETE') { await env.DB.prepare('DELETE FROM shares WHERE sid=? AND code=?').bind(s.sid, code).run(); return json({ ok: true }); }
          const b = await bodyMax(req, SH.body); if (!b) return err(413, 'That progress is too big to send');
          const now = Date.now(), snap = shareIn(b, now);
          if (!snap.startsWith('{')) return err(400, snap);
          const slow = await limited(env, req, 'share'); if (slow) return err(429, slow);
          await env.DB.prepare('INSERT INTO shares(sid,code,snap,updated) VALUES(?,?,?,?) ON CONFLICT(sid) DO UPDATE SET code=excluded.code, snap=excluded.snap, updated=excluded.updated').bind(s.sid, code, snap, now).run();
          return json({ ok: true, at: now });
        }
        // GET /api/classes/:code/share (hub) -> {shares:[{sid, updated, ...snap}]}
        if (p.length === 4 && req.method === 'GET') {
          if (!await admin(env, req, code)) return err(401, 'Hub key not recognised');
          const r = await env.DB.prepare('SELECT sid,snap,updated FROM shares WHERE code=? ORDER BY updated DESC').bind(code).all();
          return json({ shares: r.results.map(x => ({ sid: x.sid, updated: x.updated, ...JSON.parse(x.snap) })) });
        }
      }
      // POST /api/classes/:code/settings (hub) {scoreView:'all'|'weekly'} -> how much of the sent scores the instructor sees
      if (p[3] === 'settings' && p.length === 4 && req.method === 'POST') {
        if (!await admin(env, req, code)) return err(401, 'Hub key not recognised');
        const v = (await body(req)).scoreView;
        if (!SC.views.includes(v)) return err(400, 'Pick Every score or Weekly summary');
        await env.DB.prepare('UPDATE classes SET score_view=? WHERE code=?').bind(v, code).run();
        return json({ ok: true, scoreView: v });
      }
      // GET /api/classes/:code/hub -> everything for the instructor
      if (p[3] === 'hub' && req.method === 'GET') {
        const c = await admin(env, req, code); if (!c) return err(401, 'Hub key not recognised');
        const st = await env.DB.prepare('SELECT sid,name,created FROM students WHERE code=? ORDER BY created').bind(code).all();
        const qs = await env.DB.prepare('SELECT id,sid,topic,qid,picked,text,created,answer,answered,draft FROM questions WHERE code=? ORDER BY created DESC LIMIT 500').bind(code).all();
        const sc = await env.DB.prepare('SELECT COUNT(*) n, COALESCE(SUM(created>?),0) f FROM scores WHERE code=?').bind(c.scores_seen || 0, code).first();
        const sh = await env.DB.prepare('SELECT COUNT(*) n, MAX(updated) u FROM shares WHERE code=?').bind(code).first();
        return json({ class: cls, students: st.results, questions: qs.results, owner: c.owner ? 1 : 0, scores: { total: sc.n, fresh: sc.f, view: c.score_view || 'all' }, shares: { n: sh.n, updated: sh.u || 0 } });
      }
      // GET /api/classes/:code/reports, DELETE /api/classes/:code/reports/:id -> the app owner's problem reports (hub key of an owner class)
      if (p[3] === 'reports') {
        const c = await admin(env, req, code); if (!c) return err(401, 'Hub key not recognised');
        if (!c.owner) return err(403, 'Only the app owner can see problem reports');
        if (p.length === 4 && req.method === 'GET') {
          const r = await env.DB.prepare('SELECT id,ref,kind,text,created FROM reports ORDER BY created DESC LIMIT 500').all();
          return json({ reports: r.results });
        }
        if (p.length === 5 && req.method === 'DELETE') {
          const r = await env.DB.prepare('DELETE FROM reports WHERE id=?').bind(p[4]).run();
          return r.meta.changes ? json({ ok: true }) : err(404, 'Report not found');
        }
      }
      return err(404, 'Not found');
    } catch (e) {
      return err(500, 'Something went wrong');
    }
  }
};
