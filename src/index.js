// Werklinks API — Cloudflare Worker
// Routes (served on werklinks.nl/api/*):
//   POST /api/quote        store a quote request in D1 and notify offerte@werklinks.nl
//   GET  /api/quotes       list recent requests (Authorization: Bearer <ADMIN_TOKEN>)
//   PATCH /api/quotes/:id  update status/notes (Authorization: Bearer <ADMIN_TOKEN>)
//   GET  /api/health

const STATUSES = ['new', 'contacted', 'quoted', 'won', 'lost'];
const LIMITS = { name: 120, company: 160, email: 200, phone: 40, customer_type: 80, service: 120, frequency: 60, location: 120, start_date: 10, message: 4000 };

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });

const clean = (v, max) => (typeof v === 'string' ? v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim().slice(0, max) : '');

function makeRef() {
  const d = new Date();
  const ymd = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
  const rand = crypto.getRandomValues(new Uint8Array(3));
  return `WL-${ymd}-${[...rand].map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase()}`;
}

function validate(body) {
  const q = {};
  for (const [k, max] of Object.entries(LIMITS)) q[k] = clean(body[k], max);
  q.lang = body.lang === 'en' ? 'en' : 'nl';
  const errors = [];
  for (const k of ['name', 'email', 'phone', 'customer_type', 'service', 'frequency', 'location', 'message']) if (!q[k]) errors.push(k);
  if (q.email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(q.email)) errors.push('email');
  if (q.phone && !/^[+()\d\s.-]{6,40}$/.test(q.phone)) errors.push('phone');
  if (q.start_date && !/^\d{4}-\d{2}-\d{2}$/.test(q.start_date)) q.start_date = '';
  if (body.consent !== true) errors.push('consent');
  return { q, errors: [...new Set(errors)] };
}

async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function isAdmin(request, env) {
  const auth = request.headers.get('authorization') || '';
  return env.ADMIN_TOKEN && auth === `Bearer ${env.ADMIN_TOKEN}`;
}

const escHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function notify(env, ref, q) {
  if (!env.EMAIL) return 'skipped';
  const rows = [
    ['Referentie', ref], ['Naam', q.name], ['Bedrijf', q.company || '-'], ['E-mail', q.email], ['Telefoon', q.phone],
    ['Type klant', q.customer_type], ['Dienst', q.service], ['Frequentie', q.frequency], ['Locatie', q.location],
    ['Startdatum', q.start_date || '-'], ['Taal', q.lang]
  ];
  const text = rows.map(([k, v]) => `${k}: ${v}`).join('\n') + `\n\nOmschrijving:\n${q.message}\n`;
  const html = `<h2>Nieuwe offerteaanvraag ${escHtml(ref)}</h2><table cellpadding="6" style="border-collapse:collapse">${rows
    .map(([k, v]) => `<tr><td style="color:#555"><b>${escHtml(k)}</b></td><td>${escHtml(v)}</td></tr>`)
    .join('')}</table><h3>Omschrijving</h3><p style="white-space:pre-wrap">${escHtml(q.message)}</p>`;
  try {
    await env.EMAIL.send({
      from: { email: env.MAIL_FROM, name: 'Werklinks website' },
      to: env.MAIL_TO,
      replyTo: q.email,
      subject: `Offerteaanvraag ${ref}: ${q.service} (${q.location})`,
      text,
      html
    });
    return 'sent';
  } catch (e) {
    console.error('email failed', e && e.message);
    return 'failed';
  }
}

async function createQuote(request, env, ctx) {
  if (!(request.headers.get('content-type') || '').includes('application/json')) return json({ ok: false, error: 'invalid' }, 415);
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: 'invalid' }, 400);
  }
  // honeypot: bots fill the hidden "website" field; pretend success
  if (clean(body.website, 200)) return json({ ok: true, reference: makeRef() });

  const { q, errors } = validate(body);
  if (errors.length) return json({ ok: false, error: 'invalid', fields: errors }, 422);

  // simple rate limit: max 5 requests per IP per hour
  const ipHash = await sha256((request.headers.get('cf-connecting-ip') || 'unknown') + (env.IP_SALT || ''));
  const recent = await env.DB.prepare("SELECT COUNT(*) AS n FROM quotes WHERE ip_hash = ? AND created_at > datetime('now','-1 hour')").bind(ipHash).first();
  if (recent && recent.n >= 5) return json({ ok: false, error: 'rate_limited' }, 429);

  const ref = makeRef();
  await env.DB.prepare(
    `INSERT INTO quotes (reference, name, company, email, phone, customer_type, service, frequency, location, start_date, message, lang, ip_hash, user_agent)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  )
    .bind(ref, q.name, q.company, q.email, q.phone, q.customer_type, q.service, q.frequency, q.location, q.start_date, q.message, q.lang, ipHash, clean(request.headers.get('user-agent'), 300))
    .run();

  ctx.waitUntil(
    notify(env, ref, q).then((status) => env.DB.prepare('UPDATE quotes SET email_status = ? WHERE reference = ?').bind(status, ref).run())
  );
  return json({ ok: true, reference: ref });
}

async function listQuotes(request, env) {
  if (!isAdmin(request, env)) return json({ ok: false, error: 'unauthorized' }, 401);
  const url = new URL(request.url);
  const status = url.searchParams.get('status');
  const limit = Math.min(parseInt(url.searchParams.get('limit') || '100', 10) || 100, 500);
  const stmt = status
    ? env.DB.prepare('SELECT * FROM quotes WHERE status = ? ORDER BY id DESC LIMIT ?').bind(status, limit)
    : env.DB.prepare('SELECT * FROM quotes ORDER BY id DESC LIMIT ?').bind(limit);
  const { results } = await stmt.all();
  return json({ ok: true, quotes: results.map(({ ip_hash, user_agent, ...r }) => r) });
}

async function updateQuote(request, env, id) {
  if (!isAdmin(request, env)) return json({ ok: false, error: 'unauthorized' }, 401);
  const body = await request.json().catch(() => ({}));
  const status = STATUSES.includes(body.status) ? body.status : null;
  const notes = typeof body.notes === 'string' ? body.notes.slice(0, 4000) : null;
  const r = await env.DB.prepare('UPDATE quotes SET status = COALESCE(?, status), notes = COALESCE(?, notes), updated_at = CURRENT_TIMESTAMP WHERE id = ?')
    .bind(status, notes, id)
    .run();
  return json({ ok: r.meta.changes > 0 });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '');
    try {
      if (path === '/api/health') return json({ ok: true });
      if (path === '/api/quote' && request.method === 'POST') return await createQuote(request, env, ctx);
      if (path === '/api/quotes' && request.method === 'GET') return await listQuotes(request, env);
      const m = path.match(/^\/api\/quotes\/(\d+)$/);
      if (m && request.method === 'PATCH') return await updateQuote(request, env, Number(m[1]));
      return json({ ok: false, error: 'not_found' }, 404);
    } catch (e) {
      console.error(e && e.stack);
      return json({ ok: false, error: 'server_error' }, 500);
    }
  }
};
