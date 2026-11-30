// Werklinks API - Cloudflare Worker (served on werklinks.nl/api/* via the werklinks-web Worker)
//
//   POST /api/quote      customer quote request
//   POST /api/partner    provider / partner sign-up
//   POST /api/contact    general contact message
//   GET  /api/list?type=quotes|partners|contacts&status=new   (Authorization: Bearer ADMIN_TOKEN)
//   PATCH /api/item/:type/:id   {status, notes}                (Authorization: Bearer ADMIN_TOKEN)
//   GET  /api/health
//
// Every submission is stored in D1, emailed to MAIL_TO (offerte@werklinks.nl) and confirmed to the
// sender by email ("we will contact you soon"). Sending to the sender requires the Workers Paid plan;
// on the free plan that send fails and is recorded as confirm_status = 'failed', nothing else breaks.
// Note: this file avoids template literals on purpose (deploy tooling embeds it as a raw string).

const STATUSES = ['new', 'contacted', 'quoted', 'won', 'lost', 'partner', 'rejected', 'done'];

const FORMS = {
  quote: {
    table: 'quotes',
    prefix: 'WL',
    fields: { name: 120, company: 160, email: 200, phone: 40, customer_type: 80, service: 120, frequency: 60, location: 120, start_date: 10, message: 4000 },
    required: ['name', 'email', 'phone', 'customer_type', 'service', 'frequency', 'location', 'message'],
    labels: { name: 'Naam', company: 'Bedrijf', email: 'E-mail', phone: 'Telefoon', customer_type: 'Type klant', service: 'Dienst', frequency: 'Frequentie', location: 'Locatie', start_date: 'Startdatum', message: 'Omschrijving' },
    adminSubject: function (ref, q) { return 'Offerteaanvraag ' + ref + ': ' + q.service + ' (' + q.location + ')'; }
  },
  partner: {
    table: 'partners',
    prefix: 'WP',
    fields: { company: 160, contact_name: 120, email: 200, phone: 40, kvk: 20, services: 400, area: 200, team_size: 40, website_url: 200, message: 4000 },
    required: ['company', 'contact_name', 'email', 'phone', 'kvk', 'services', 'area'],
    labels: { company: 'Bedrijf', contact_name: 'Contactpersoon', email: 'E-mail', phone: 'Telefoon', kvk: 'KvK-nummer', services: 'Diensten', area: 'Werkgebied', team_size: 'Teamgrootte', website_url: 'Website', message: 'Toelichting' },
    adminSubject: function (ref, q) { return 'Nieuwe partner-aanmelding ' + ref + ': ' + q.company; }
  },
  contact: {
    table: 'contacts',
    prefix: 'WC',
    fields: { name: 120, email: 200, phone: 40, subject: 160, message: 4000 },
    required: ['name', 'email', 'message'],
    labels: { name: 'Naam', email: 'E-mail', phone: 'Telefoon', subject: 'Onderwerp', message: 'Bericht' },
    adminSubject: function (ref, q) { return 'Contactbericht ' + ref + ': ' + (q.subject || q.name); }
  }
};

const TYPE_BY_TABLE = { quotes: 'quote', partners: 'partner', contacts: 'contact' };

// ---------- helpers ----------
function json(body, status) {
  return new Response(JSON.stringify(body), { status: status || 200, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
}

function clean(v, max) {
  return typeof v === 'string' ? v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim().slice(0, max) : '';
}

function pad(n) { return String(n).padStart(2, '0'); }

function makeRef(prefix) {
  const d = new Date();
  const rand = Array.from(crypto.getRandomValues(new Uint8Array(3))).map(function (b) { return b.toString(16).padStart(2, '0'); }).join('').toUpperCase();
  return prefix + '-' + d.getUTCFullYear() + pad(d.getUTCMonth() + 1) + pad(d.getUTCDate()) + '-' + rand;
}

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; });
}

async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf)).map(function (b) { return b.toString(16).padStart(2, '0'); }).join('');
}

function isAdmin(request, env) {
  return !!env.ADMIN_TOKEN && (request.headers.get('authorization') || '') === 'Bearer ' + env.ADMIN_TOKEN;
}

function validate(form, body) {
  const q = {};
  for (const k of Object.keys(form.fields)) q[k] = clean(body[k], form.fields[k]);
  q.lang = body.lang === 'en' ? 'en' : 'nl';
  const errors = [];
  for (const k of form.required) if (!q[k]) errors.push(k);
  if (q.email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(q.email)) errors.push('email');
  if (q.phone && !/^[+()\d\s.-]{6,40}$/.test(q.phone)) errors.push('phone');
  if (q.kvk && !/^\d{8}$/.test(q.kvk.replace(/\s/g, ''))) errors.push('kvk');
  if (q.kvk) q.kvk = q.kvk.replace(/\s/g, '');
  if (q.start_date && !/^\d{4}-\d{2}-\d{2}$/.test(q.start_date)) q.start_date = '';
  if (body.consent !== true) errors.push('consent');
  return { q: q, errors: Array.from(new Set(errors)) };
}

// ---------- emails ----------
const SIGN_NL = '<p>Met vriendelijke groet,<br>Sultan Alsalemi<br>Werklinks</p>';
const SIGN_EN = '<p>Kind regards,<br>Sultan Alsalemi<br>Werklinks</p>';
const FOOT = '<hr style="border:0;border-top:1px solid #dfe7e4;margin:24px 0"><p style="color:#6b7f7a;font-size:12px">Werklinks is een handelsnaam van Skill Wave · KvK 97054763 · werklinks.nl<br>Dit is een automatische bevestiging. U kunt deze e-mail gewoon beantwoorden.</p>';

function wrap(inner) {
  return '<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.55;color:#10231f;max-width:560px">' +
    '<p style="font-size:20px;font-weight:bold;color:#0f6b57;margin:0 0 16px">werklinks</p>' + inner + FOOT + '</div>';
}

function summaryTable(rows) {
  return '<table cellpadding="6" style="border-collapse:collapse;background:#f4f8f6;border-radius:8px">' +
    rows.filter(function (r) { return r[1]; }).map(function (r) {
      return '<tr><td style="color:#3d524d"><b>' + esc(r[0]) + '</b></td><td>' + esc(r[1]) + '</td></tr>';
    }).join('') + '</table>';
}

function textOf(html) {
  return html.replace(/<br\s*\/?>/g, '\n').replace(/<\/(p|tr|h\d)>/g, '\n').replace(/<td[^>]*>/g, ' ').replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\n{3,}/g, '\n\n').trim();
}

function confirmation(type, ref, q) {
  const en = q.lang === 'en';
  let subject, body;
  if (type === 'quote') {
    subject = en ? 'We received your quote request (' + ref + ')' : 'We hebben uw offerteaanvraag ontvangen (' + ref + ')';
    body = en
      ? '<p>Dear ' + esc(q.name) + ',</p><p>Thank you for your request. We have received it and <b>will contact you within 24 hours (working days)</b> with a quote or a few short questions.</p>' +
        summaryTable([['Reference', ref], ['Service', q.service], ['Location', q.location], ['Frequency', q.frequency]]) +
        '<p>Anything to add? Simply reply to this email.</p>' + SIGN_EN
      : '<p>Beste ' + esc(q.name) + ',</p><p>Bedankt voor uw aanvraag. We hebben deze goed ontvangen en <b>nemen binnen 24 uur (werkdagen) contact met u op</b> met een offerte of een paar korte vragen.</p>' +
        summaryTable([['Referentie', ref], ['Dienst', q.service], ['Locatie', q.location], ['Frequentie', q.frequency]]) +
        '<p>Wilt u nog iets aanvullen? Beantwoord dan gewoon deze e-mail.</p>' + SIGN_NL;
  } else if (type === 'partner') {
    subject = en ? 'Thank you for registering as a Werklinks partner (' + ref + ')' : 'Bedankt voor uw aanmelding als partner van Werklinks (' + ref + ')';
    body = en
      ? '<p>Dear ' + esc(q.contact_name) + ',</p><p>Thank you for registering ' + esc(q.company) + ' as a partner. <b>We will contact you within 2 working days</b> for a short introduction call.</p>' +
        '<p>To speed things up, please have these ready: a recent Chamber of Commerce (KvK) extract, proof of business liability insurance, and your rates.</p>' +
        summaryTable([['Reference', ref], ['Services', q.services], ['Service area', q.area]]) + SIGN_EN
      : '<p>Beste ' + esc(q.contact_name) + ',</p><p>Bedankt voor de aanmelding van ' + esc(q.company) + ' als partner. <b>We nemen binnen 2 werkdagen contact met u op</b> voor een kort kennismakingsgesprek.</p>' +
        '<p>Om snel te kunnen starten vragen we u alvast klaar te leggen: een recent KvK-uittreksel, bewijs van uw bedrijfsaansprakelijkheidsverzekering en uw tarieven.</p>' +
        summaryTable([['Referentie', ref], ['Diensten', q.services], ['Werkgebied', q.area]]) + SIGN_NL;
  } else {
    subject = en ? 'We received your message (' + ref + ')' : 'We hebben uw bericht ontvangen (' + ref + ')';
    body = en
      ? '<p>Dear ' + esc(q.name) + ',</p><p>Thank you for your message. <b>We will get back to you within 24 hours (working days).</b></p>' + summaryTable([['Reference', ref], ['Subject', q.subject]]) + SIGN_EN
      : '<p>Beste ' + esc(q.name) + ',</p><p>Bedankt voor uw bericht. <b>We reageren binnen 24 uur (werkdagen).</b></p>' + summaryTable([['Referentie', ref], ['Onderwerp', q.subject]]) + SIGN_NL;
  }
  const html = wrap(body);
  return { subject: subject, html: html, text: textOf(html) };
}

function adminMail(type, form, ref, q) {
  const rows = [['Referentie', ref]].concat(Object.keys(form.fields).filter(function (k) { return k !== 'message'; }).map(function (k) { return [form.labels[k], q[k]]; }));
  rows.push(['Taal', q.lang]);
  const html = '<h2>' + esc(form.adminSubject(ref, q)) + '</h2>' + summaryTable(rows) +
    (q.message ? '<h3>' + esc(form.labels.message) + '</h3><p style="white-space:pre-wrap">' + esc(q.message) + '</p>' : '') +
    '<p style="color:#6b7f7a">Beantwoord deze e-mail om direct te reageren aan ' + esc(q.email) + '.</p>';
  return { subject: form.adminSubject(ref, q), html: html, text: textOf(html) };
}

async function send(env, to, replyTo, mail, fromName) {
  if (!env.EMAIL) return 'skipped';
  try {
    await env.EMAIL.send({ from: { email: env.MAIL_FROM, name: fromName }, to: to, replyTo: replyTo, subject: mail.subject, html: mail.html, text: mail.text });
    return 'sent';
  } catch (e) {
    console.error('email to ' + (to === env.MAIL_TO ? 'admin' : 'sender') + ' failed: ' + (e && (e.code || e.message)));
    return 'failed';
  }
}

// ---------- handlers ----------
async function submit(type, request, env, ctx) {
  const form = FORMS[type];
  if ((request.headers.get('content-type') || '').indexOf('application/json') === -1) return json({ ok: false, error: 'invalid' }, 415);
  let body;
  try { body = await request.json(); } catch (e) { return json({ ok: false, error: 'invalid' }, 400); }
  if (clean(body.website, 200)) return json({ ok: true, reference: makeRef(form.prefix) }); // honeypot

  const v = validate(form, body);
  if (v.errors.length) return json({ ok: false, error: 'invalid', fields: v.errors }, 422);
  const q = v.q;

  const ipHash = await sha256((request.headers.get('cf-connecting-ip') || 'unknown') + (env.IP_SALT || ''));
  const recent = await env.DB.prepare('SELECT COUNT(*) AS n FROM ' + form.table + " WHERE ip_hash = ? AND created_at > datetime('now','-1 hour')").bind(ipHash).first();
  if (recent && recent.n >= 5) return json({ ok: false, error: 'rate_limited' }, 429);

  const ref = makeRef(form.prefix);
  const cols = ['reference'].concat(Object.keys(form.fields), ['lang', 'ip_hash', 'user_agent']);
  const vals = [ref].concat(Object.keys(form.fields).map(function (k) { return q[k]; }), [q.lang, ipHash, clean(request.headers.get('user-agent'), 300)]);
  await env.DB.prepare('INSERT INTO ' + form.table + ' (' + cols.join(',') + ') VALUES (' + cols.map(function () { return '?'; }).join(',') + ')').bind(...vals).run();

  ctx.waitUntil((async function () {
    const adminStatus = await send(env, env.MAIL_TO, q.email, adminMail(type, form, ref, q), 'Werklinks website');
    const confirmStatus = await send(env, q.email, env.REPLY_TO || env.MAIL_TO, confirmation(type, ref, q), 'Werklinks');
    await env.DB.prepare('UPDATE ' + form.table + ' SET email_status = ?, confirm_status = ? WHERE reference = ?').bind(adminStatus, confirmStatus, ref).run();
  })());

  return json({ ok: true, reference: ref });
}

async function list(request, env) {
  if (!isAdmin(request, env)) return json({ ok: false, error: 'unauthorized' }, 401);
  const url = new URL(request.url);
  const table = url.searchParams.get('type') || 'quotes';
  if (!TYPE_BY_TABLE[table]) return json({ ok: false, error: 'invalid' }, 400);
  const status = url.searchParams.get('status');
  const limit = Math.min(parseInt(url.searchParams.get('limit') || '100', 10) || 100, 500);
  const stmt = status
    ? env.DB.prepare('SELECT * FROM ' + table + ' WHERE status = ? ORDER BY id DESC LIMIT ?').bind(status, limit)
    : env.DB.prepare('SELECT * FROM ' + table + ' ORDER BY id DESC LIMIT ?').bind(limit);
  const res = await stmt.all();
  return json({ ok: true, items: res.results.map(function (r) { delete r.ip_hash; delete r.user_agent; return r; }) });
}

async function update(request, env, table, id) {
  if (!isAdmin(request, env)) return json({ ok: false, error: 'unauthorized' }, 401);
  if (!TYPE_BY_TABLE[table]) return json({ ok: false, error: 'invalid' }, 400);
  const body = await request.json().catch(function () { return {}; });
  const status = STATUSES.indexOf(body.status) >= 0 ? body.status : null;
  const notes = typeof body.notes === 'string' ? body.notes.slice(0, 4000) : null;
  const r = await env.DB.prepare('UPDATE ' + table + ' SET status = COALESCE(?, status), notes = COALESCE(?, notes), updated_at = CURRENT_TIMESTAMP WHERE id = ?').bind(status, notes, id).run();
  return json({ ok: r.meta.changes > 0 });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '');
    try {
      if (path === '/api/health') return json({ ok: true });
      if (request.method === 'POST') {
        if (path === '/api/quote') return await submit('quote', request, env, ctx);
        if (path === '/api/partner') return await submit('partner', request, env, ctx);
        if (path === '/api/contact') return await submit('contact', request, env, ctx);
      }
      if (request.method === 'GET' && path === '/api/list') return await list(request, env);
      if (request.method === 'GET' && path === '/api/quotes') { url.searchParams.set('type', 'quotes'); return await list(new Request(url.toString(), request), env); }
      const m = path.match(/^\/api\/item\/(quotes|partners|contacts)\/(\d+)$/);
      if (m && request.method === 'PATCH') return await update(request, env, m[1], Number(m[2]));
      return json({ ok: false, error: 'not_found' }, 404);
    } catch (e) {
      console.error(e && e.stack);
      return json({ ok: false, error: 'server_error' }, 500);
    }
  }
};
