// Steady — Cloudflare Worker
// Serves the app, stores ONLY each phone's reminder schedule + push subscription,
// sends Web Push reminders every minute via a cron trigger, and proxies AI requests
// to Workers AI. Your meals, weight and side effects never leave your phone.

const TEXT_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
const VISION_MODEL = '@cf/meta/llama-3.2-11b-vision-instruct';

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(req);
    try {
      if (env.ACCESS_CODE && req.headers.get('x-steady-code') !== env.ACCESS_CODE) return json({ error: 'code' }, 401);
      return await api(req, env, url);
    } catch (e) {
      return json({ error: String(e && e.message || e) }, 500);
    }
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(tick(env, new Date(event.scheduledTime)));
  },
};

const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

async function api(req, env, url) {
  const p = url.pathname;
  const body = req.method === 'POST' ? await req.json().catch(() => ({})) : {};
  if (p === '/api/vapid') return json({ publicKey: (await vapid(env)).pub });

  if (p === '/api/subscribe') {
    const { id, sub, sched } = body;
    if (!id || !sub || !sub.endpoint || !sub.keys) return json({ error: 'bad request' }, 400);
    const devs = await devices(env);
    devs[id] = { sub, sched: clean(sched), done: (devs[id] && devs[id].done) || {}, origin: url.origin, at: Date.now() };
    await saveDevices(env, devs);
    return json({ ok: true });
  }
  if (p === '/api/schedule') {
    const devs = await devices(env);
    if (!devs[body.id]) return json({ error: 'not subscribed' }, 404);
    devs[body.id].sched = clean(body.sched);
    await saveDevices(env, devs);
    return json({ ok: true });
  }
  if (p === '/api/unsubscribe') {
    const devs = await devices(env);
    delete devs[body.id];
    await saveDevices(env, devs);
    return json({ ok: true });
  }
  if (p === '/api/done') { // dose marked taken -> skip the missed-dose follow-up
    const devs = await devices(env), d = devs[body.id];
    if (!d) return json({ ok: true });
    const prev = d.done && typeof d.done[body.date] === 'object' ? d.done[body.date] : {};
    d.done = { [body.date]: { ...prev, [String(body.key || 'any').slice(0, 60)]: !!body.taken } };
    await saveDevices(env, devs);
    return json({ ok: true });
  }
  if (p === '/api/test') {
    const devs = await devices(env), d = devs[body.id];
    if (!d) return json({ error: 'not subscribed' }, 404);
    const r = await sendPush(env, d, { title: '✅ Steady reminders are on', body: 'This is what your reminders will look like.', url: '/' });
    return json({ ok: r.ok, status: r.status, detail: r.ok ? '' : await r.text() });
  }
  if (p === '/api/ai') return json(await ai(env, body));
  if (p === '/api/food/search') return json(await foodSearch(env, url.searchParams.get('q') || ''));
  if (p.startsWith('/api/food/barcode/')) return json(await foodBarcode(env, p.split('/').pop()));
  if (p === '/api/estimate') return json(await estimate(env, body));
  if (p === '/api/health') return json(await health(env));
  return json({ error: 'not found' }, 404);
}

// ---------- reminder schedule ----------
function clean(s = {}) {
  const t = v => (/^\d\d:\d\d$/.test(v || '') ? v : null);
  return {
    tz: String(s.tz || 'UTC').slice(0, 64),
    medOn: s.medOn != null ? !!s.medOn : !!(s.dose && s.dose.on),
    follow: s.follow != null ? !!s.follow : !!(s.dose && s.dose.follow),
    meds: (Array.isArray(s.meds) ? s.meds : s.dose ? [{ id: 'm1', label: s.dose.label, freq: s.dose.freq, day: s.dose.day, times: [s.dose.time] }] : []).slice(0, 20).map(m => ({
      id: String(m.id || 'm').slice(0, 40), label: String(m.label || 'your medicine').slice(0, 60), icon: String(m.icon || '💊').slice(0, 4),
      freq: m.freq === 'weekly' ? 'weekly' : 'daily', day: (+m.day || 0) % 7, times: (Array.isArray(m.times) ? m.times : []).map(t).filter(Boolean).slice(0, 8) })),
    water: (Array.isArray(s.water) ? s.water : []).map(t).filter(Boolean).slice(0, 12),
    waterGoal: +s.waterGoal || 64,
    weigh: { on: !!(s.weigh && s.weigh.on), time: t(s.weigh && s.weigh.time) || '07:30' },
    log: { on: !!(s.log && s.log.on), time: t(s.log && s.log.time) || '20:00' },
  };
}
function localParts(date, tz) {
  let f;
  try { f = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }); }
  catch { f = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }); }
  const o = Object.fromEntries(f.formatToParts(date).map(x => [x.type, x.value]));
  return { wd: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(o.weekday), hm: `${o.hour}:${o.minute}`, date: `${o.year}-${o.month}-${o.day}` };
}
const addMin = (hm, m) => { const [h, mm] = hm.split(':').map(Number); const t = (h * 60 + mm + m + 1440) % 1440; return String(Math.floor(t / 60)).padStart(2, '0') + ':' + String(t % 60).padStart(2, '0'); };

export function dueMessages(s, d, done) {
  const out = [], today = done && done[d.date], took = key => today === true || (today && typeof today === 'object' && today[key]);
  for (const m of (s.medOn ? s.meds : [])) {
    if (m.freq === 'weekly' && d.wd !== m.day) continue;
    for (const t of m.times) {
      if (d.hm === t) out.push({ title: `${m.icon} Time for ${m.label}`, body: 'Tap to mark it taken in Steady.', url: '/?open=dose', tag: 'med-' + m.id });
      if (s.follow && d.hm === addMin(t, 180) && !took(m.id + '@' + t)) out.push({ title: `Did you take ${m.label}?`, body: 'Tap to log it so your record stays accurate.', url: '/?open=dose', tag: 'med-' + m.id });
    }
  }
  if (s.water.includes(d.hm)) out.push({ title: '💧 Water break', body: `Drink a glass now. Your goal is ${s.waterGoal} oz today.`, url: '/?open=water', tag: 'water' });
  if (s.weigh.on && d.hm === s.weigh.time) out.push({ title: '⚖️ Morning weigh-in', body: 'Step on the scale and log it in Steady.', url: '/?open=weight', tag: 'weight' });
  if (s.log.on && d.hm === s.log.time) out.push({ title: '🍽️ Log today’s meals', body: 'A quick log keeps your protein and fiber on track.', url: '/?open=meal', tag: 'meal' });
  return out;
}

async function tick(env, now) {
  const devs = await devices(env);
  const ids = Object.keys(devs);
  if (!ids.length) return;
  let changed = false;
  await Promise.all(ids.map(async id => {
    const d = devs[id];
    const sc = clean(d.sched), msgs = dueMessages(sc, localParts(now, sc.tz), d.done);
    for (const m of msgs) {
      const r = await sendPush(env, d, m).catch(() => null);
      if (r && (r.status === 404 || r.status === 410)) { delete devs[id]; changed = true; break; }
    }
  }));
  if (changed) await saveDevices(env, devs);
}

// ---------- storage (one KV key keeps free-tier usage tiny) ----------
async function devices(env) { return (await env.KV.get('devices', 'json')) || {}; }
async function saveDevices(env, d) { await env.KV.put('devices', JSON.stringify(d)); }

// ---------- Web Push (VAPID + aes128gcm, RFC 8291/8292) ----------
const enc = new TextEncoder();
export const b64u = {
  enc: buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
  dec: s => { s = s.replace(/-/g, '+').replace(/_/g, '/'); s += '='.repeat((4 - s.length % 4) % 4); return Uint8Array.from(atob(s), c => c.charCodeAt(0)); },
};
const concat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
async function hmac(key, data) { const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']); return new Uint8Array(await crypto.subtle.sign('HMAC', k, data)); }

let vapidCache = null;
async function vapid(env) {
  if (vapidCache) return vapidCache;
  let v = await env.KV.get('vapid', 'json');
  if (!v) { // first run: create this Worker's own key pair — nothing to configure
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    v = { pub: b64u.enc(await crypto.subtle.exportKey('raw', kp.publicKey)), jwk: await crypto.subtle.exportKey('jwk', kp.privateKey) };
    await env.KV.put('vapid', JSON.stringify(v));
  }
  v.key = await crypto.subtle.importKey('jwk', v.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  return (vapidCache = v);
}
export async function vapidAuth(v, endpoint, subject) {
  const aud = new URL(endpoint).origin;
  const h = b64u.enc(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const p = b64u.enc(enc.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject })));
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, v.key, enc.encode(h + '.' + p));
  return `vapid t=${h}.${p}.${b64u.enc(sig)}, k=${v.pub}`;
}
export async function encryptPayload(sub, plaintext) {
  const uaPub = b64u.dec(sub.keys.p256dh), auth = b64u.dec(sub.keys.auth);
  const eph = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, eph.privateKey, 256));
  const prkKey = await hmac(auth, shared);
  const ikm = await hmac(prkKey, concat(enc.encode('WebPush: info\0'), uaPub, asPub, new Uint8Array([1])));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, concat(enc.encode('Content-Encoding: aes128gcm\0'), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmac(prk, concat(enc.encode('Content-Encoding: nonce\0'), new Uint8Array([1])))).slice(0, 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, concat(enc.encode(plaintext), new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 16, 0]); // record size 4096
  return concat(salt, rs, new Uint8Array([asPub.length]), asPub, ct);
}
async function sendPush(env, dev, msg) {
  const v = await vapid(env);
  const body = await encryptPayload(dev.sub, JSON.stringify(msg));
  return fetch(dev.sub.endpoint, {
    method: 'POST',
    headers: { Authorization: await vapidAuth(v, dev.sub.endpoint, dev.origin || 'mailto:steady@example.com'), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '3600', Urgency: 'high' },
    body,
  });
}

// ---------- AI (Workers AI free tier) ----------
async function ai(env, { messages, image }) {
  if (!Array.isArray(messages) || !messages.length) return { error: 'no messages' };
  const msgs = messages.slice(-14).map(m => ({ role: m.role === 'assistant' ? 'assistant' : m.role === 'system' ? 'system' : 'user', content: String(m.content || '').slice(0, 6000) }));
  if (image) {
    try {
      const bytes = Array.from(b64u.dec(String(image).replace(/^data:[^,]+,/, '').replace(/\+/g, '-').replace(/\//g, '_')));
      const run = () => env.AI.run(VISION_MODEL, { messages: msgs, image: bytes, max_tokens: 600 });
      let r;
      try { r = await run(); } catch (e) {
        if (!/agree/i.test(String(e))) throw e;
        await env.AI.run(VISION_MODEL, { prompt: 'agree' }); // one-time license acceptance
        r = await run();
      }
      return { text: asText(r) };
    } catch (e) { /* fall back to text-only */ }
  }
  const r = await env.AI.run(TEXT_MODEL, { messages: msgs, max_tokens: 700 });
  return { text: asText(r) };
}
// Workers AI sometimes hands back already-parsed JSON instead of a string — normalise it.
const asText = r => { const v = r && (r.response !== undefined ? r.response : r.result && r.result.response); return v == null ? '' : typeof v === 'string' ? v : JSON.stringify(v); };
function parseJSON(v) {
  if (v && typeof v === 'object') return v;
  const t = String(v || ''), a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a < 0 || b <= a) throw new Error('AI reply had no JSON');
  return JSON.parse(t.slice(a, b + 1));
}

// ---------- food database: USDA FoodData Central (US store brands + generic foods) + Open Food Facts (worldwide barcodes) ----------
const UA = 'Steady/1.0 (personal health tracker; https://github.com/mswasee-dotcom/steady)';
const num = v => { const n = +v; return isFinite(n) ? Math.round(n * 10) / 10 : 0; };
function fromUSDA(f) {
  const g = id => { const x = (f.foodNutrients || []).find(n => n.nutrientId === id || n.nutrientNumber === String(id)); return x ? x.value : null; };
  const kcal = g(1008) ?? g(208) ?? g(2047) ?? g(2048);
  if (kcal == null) return null;
  const unit = (f.servingSizeUnit || '').toLowerCase(), sg = unit === 'g' || unit === 'grm' || unit === 'ml' || unit === 'mlt' ? +f.servingSize : null;
  return {
    id: 'usda:' + f.fdcId, src: 'USDA', name: titleCase(f.description || ''), brand: titleCase(f.brandName || f.brandOwner || ''),
    per100: { kcal: num(kcal), p: num(g(1003) ?? g(203)), f: num(g(1079) ?? g(291)), c: num(g(1005) ?? g(205)), fat: num(g(1004) ?? g(204)) },
    serving: sg ? { label: (f.householdServingFullText ? f.householdServingFullText + ' · ' : '') + Math.round(sg) + (unit.startsWith('m') ? ' ml' : ' g'), g: sg } : null,
    upc: f.gtinUpc || '', kind: f.dataType || '',
  };
}
function fromOFF(p) {
  const n = p.nutriments || {}; const kcal = n['energy-kcal_100g'] ?? (n.energy_100g != null ? n.energy_100g / 4.184 : null);
  if (kcal == null || !p.product_name) return null;
  const sg = +p.serving_quantity || null;
  return {
    id: 'off:' + (p.code || p._id), src: 'Open Food Facts', name: p.product_name, brand: (p.brands || '').split(',')[0].trim(),
    per100: { kcal: num(kcal), p: num(n.proteins_100g), f: num(n.fiber_100g), c: num(n.carbohydrates_100g), fat: num(n.fat_100g) },
    serving: sg ? { label: (p.serving_size || Math.round(sg) + ' g'), g: sg } : null, upc: p.code || '', img: p.image_front_small_url || '',
  };
}
const titleCase = t => t.length > 3 && t === t.toUpperCase() ? t.toLowerCase().replace(/\b\w/g, c => c.toUpperCase()) : t;
async function cached(key, ttl, fn) {
  const c = caches.default, req = new Request('https://steady-cache.local/' + encodeURIComponent(key));
  const hit = await c.match(req); if (hit) return hit.json();
  const v = await fn();
  await c.put(req, new Response(JSON.stringify(v), { headers: { 'cache-control': 'public, max-age=' + ttl } }));
  return v;
}
async function usdaSearch(env, q, types) {
  const u = new URL('https://api.nal.usda.gov/fdc/v1/foods/search');
  u.searchParams.set('api_key', env.USDA_KEY || 'DEMO_KEY'); u.searchParams.set('query', q); u.searchParams.set('pageSize', '25');
  u.searchParams.set('dataType', types);
  const r = await fetch(u, { headers: { 'user-agent': UA } });
  if (!r.ok) throw new Error('USDA ' + r.status);
  const j = await r.json();
  return (j.foods || []).map(fromUSDA).filter(Boolean);
}
async function offSearch(q) {
  const u = new URL('https://world.openfoodfacts.org/cgi/search.pl');
  u.searchParams.set('search_terms', q); u.searchParams.set('search_simple', '1'); u.searchParams.set('json', '1'); u.searchParams.set('page_size', '20');
  u.searchParams.set('fields', 'code,product_name,brands,nutriments,serving_size,serving_quantity,image_front_small_url');
  const r = await fetch(u, { headers: { 'user-agent': UA } });
  if (!r.ok) throw new Error('OFF ' + r.status);
  const j = await r.json();
  return (j.products || []).map(fromOFF).filter(Boolean);
}
async function foodSearch(env, q) {
  q = q.trim().slice(0, 80); if (q.length < 2) return { results: [] };
  return cached('s3:' + q.toLowerCase(), 86400, async () => {
    const [gen, brand, off] = await Promise.allSettled([
      usdaSearch(env, q, 'Foundation,SR Legacy,Survey (FNDDS)'),
      usdaSearch(env, q, 'Branded'),
      offSearch(q),
    ]);
    const take = (x, n) => x.status === 'fulfilled' ? x.value.slice(0, n) : [];
    const errors = [gen, brand, off].filter(x => x.status === 'rejected').map(x => String(x.reason && x.reason.message || x.reason));
    // generic foods first, then store brands, then worldwide products; drop near-duplicates
    const seen = new Set(), out = [];
    for (const f of [...take(gen, 8), ...take(brand, 14), ...take(off, 12)]) { const k = (f.brand + '|' + f.name).toLowerCase(); if (!seen.has(k)) { seen.add(k); out.push(f); } }
    return { results: out, errors };
  });
}
async function foodBarcode(env, code) {
  code = String(code).replace(/\D/g, ''); if (code.length < 6) return { error: 'bad code' };
  return cached('b2:' + code, 604800, async () => {
    try {
      const r = await fetch(`https://world.openfoodfacts.org/api/v2/product/${code}?fields=code,product_name,brands,nutriments,serving_size,serving_quantity,image_front_small_url`, { headers: { 'user-agent': UA } });
      if (r.ok) { const j = await r.json(); const f = j.product && fromOFF({ ...j.product, code }); if (f) return { food: f }; }
    } catch (e) {}
    try {
      const list = await usdaSearch(env, code, 'Branded');
      const hit = list.find(f => f.upc && (f.upc.replace(/^0+/, '') === code.replace(/^0+/, '')));
      if (hit) return { food: hit };
    } catch (e) {}
    return { error: 'not found' };
  });
}

// ---------- AI meal estimate: break a description or photo into items ----------
const EST_SCHEMA = { type: 'object', properties: { items: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, portion: { type: 'string' }, grams: { type: 'number' }, kcal: { type: 'number' }, protein_g: { type: 'number' }, fiber_g: { type: 'number' }, carbs_g: { type: 'number' }, fat_g: { type: 'number' } }, required: ['name', 'portion', 'kcal', 'protein_g'] } }, tip: { type: 'string' } }, required: ['items'] };
async function estimate(env, { text, image }) {
  const prompt = `You are a nutrition estimator for a personal food journal (the person tracks calories, protein and fiber for their health and weight goals). You know US grocery and restaurant foods and also Bangladeshi, Bengali and wider South Asian home cooking (bhaat, dal, bhorta, shak, ilish, rui, shutki, kacchi, tehari, khichuri, haleem, pitha, mishti) including the oil and ghee typically used.
Split the meal into separate food items. For each give a realistic portion (use the quantities stated; otherwise a typical single serving), its weight in grams, calories, protein, fiber, carbs and fat for THAT portion.
Reply ONLY with JSON like {"items":[{"name":"Plain rice","portion":"1 cup","grams":158,"kcal":205,"protein_g":4,"fiber_g":0.6,"carbs_g":45,"fat_g":0.4}],"tip":"one short friendly tip to add protein or fiber"}.
Meal: ${String(text || '(see photo)').slice(0, 800)}`;
  let raw;
  if (image) {
    try {
      const bytes = Array.from(b64u.dec(String(image).replace(/^data:[^,]+,/, '')));
      const run = () => env.AI.run(VISION_MODEL, { messages: [{ role: 'user', content: prompt }], image: bytes, max_tokens: 900 });
      try { raw = await run(); } catch (e) { if (!/agree/i.test(String(e))) throw e; await env.AI.run(VISION_MODEL, { prompt: 'agree' }); raw = await run(); }
      raw = raw && raw.response;
    } catch (e) { raw = null; if (!text) return { error: 'Couldn’t read the photo (' + String(e && e.message || e).slice(0, 120) + '). Try describing the meal instead.' }; }
  }
  if (raw == null) {
    const msgs = [{ role: 'system', content: 'You output only valid JSON.' }, { role: 'user', content: prompt }];
    try { raw = (await env.AI.run(TEXT_MODEL, { messages: msgs, max_tokens: 900, response_format: { type: 'json_schema', json_schema: EST_SCHEMA } })).response; }
    catch (e) { raw = (await env.AI.run(TEXT_MODEL, { messages: msgs, max_tokens: 900 })).response; }
  }
  const j = parseJSON(raw);
  const items = (j.items || []).slice(0, 15).map(x => ({ name: String(x.name || 'Food').slice(0, 60), portion: String(x.portion || '').slice(0, 40), grams: num(x.grams), kcal: Math.max(0, Math.round(+x.kcal || 0)), p: Math.max(0, num(x.protein_g)), f: Math.max(0, num(x.fiber_g)), c: Math.max(0, num(x.carbs_g)), fat: Math.max(0, num(x.fat_g)) }));
  if (!items.length) return { error: 'The AI couldn’t split that meal into foods. Try naming each item, e.g. “2 eggs, 1 ruti, dal”.' };
  return { items, tip: String(j.tip || '').slice(0, 200) };
}

async function health(env) {
  const out = { ai: false, usda: false, off: false, usdaKey: env.USDA_KEY ? 'own key' : 'DEMO_KEY (shared, low limit)' };
  try { const r = await env.AI.run(TEXT_MODEL, { messages: [{ role: 'user', content: 'Reply with OK' }], max_tokens: 5 }); out.ai = !!asText(r); } catch (e) { out.aiError = String(e && e.message || e).slice(0, 200); }
  try { out.usda = (await usdaSearch(env, 'apple', 'Foundation')).length > 0; } catch (e) { out.usdaError = String(e.message || e); }
  try { out.off = (await offSearch('nutella')).length > 0; } catch (e) { out.offError = String(e.message || e); }
  return out;
}
