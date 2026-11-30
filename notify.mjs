// Pohotovost – odesílání upozornění do telefonů.
// Spouští ho GitHub Actions (soubor .github/workflows/notify.yml) každých 10 minut.
// Přihlásí se jako robot, přečte z Firebase frontu zpráv a plán připomínek a pošle je.
import webpush from 'web-push';
import { pathToFileURL } from 'node:url';

const API_KEY = 'AIzaSyDAGHaMuyg4Vs6ntfhaEWBraEZ50hiTJNo';
const PROJECT = 'pohotovka-fbfb0';
const SITE = 'https://pohotovost-sluzby.github.io/';
const BOT_EMAIL = 'robot@pohotovost-sluzby.github.io';
const VAPID_PUBLIC = 'BFO_a3Zk-tZ1o0ta5Eclyos8plzkBrHnSCnZ5BhBFAFSbMMBE4PP2KT5uJjQ4SwiNIkH_AcV6J-UDi6XNv8zSHs';

const dec = v =>
  'stringValue' in v ? v.stringValue :
  'integerValue' in v ? Number(v.integerValue) :
  'doubleValue' in v ? v.doubleValue :
  'booleanValue' in v ? v.booleanValue :
  'timestampValue' in v ? Date.parse(v.timestampValue) :
  'mapValue' in v ? Object.fromEntries(Object.entries(v.mapValue.fields || {}).map(([k, x]) => [k, dec(x)])) :
  'arrayValue' in v ? (v.arrayValue.values || []).map(dec) : null;
const fieldsOf = d => Object.fromEntries(Object.entries(d.fields || {}).map(([k, v]) => [k, dec(v)]));

export async function run({ fetch = globalThis.fetch, push = webpush, env = process.env, now = Date.now(), log = console.log } = {}) {
  if (!env.BOT_PASSWORD || !env.VAPID_PRIVATE_KEY)
    throw new Error('Chybí tajné klíče BOT_PASSWORD nebo VAPID_PRIVATE_KEY (GitHub → Settings → Secrets and variables → Actions).');
  push.setVapidDetails('mailto:' + BOT_EMAIL, VAPID_PUBLIC, env.VAPID_PRIVATE_KEY.trim());

  // 1) přihlášení robota
  const r = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${API_KEY}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', referer: SITE },
    body: JSON.stringify({ email: BOT_EMAIL, password: env.BOT_PASSWORD.trim(), returnSecureToken: true })
  });
  if (!r.ok) throw new Error(`Robot ${BOT_EMAIL} se nepřihlásil (${r.status}). Je založený ve Firebase → Authentication a sedí heslo v BOT_PASSWORD? ${await r.text()}`);
  const { idToken } = await r.json();

  const base = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents`;
  const H = { authorization: 'Bearer ' + idToken, 'content-type': 'application/json' };
  const fail = async (what, q) => { throw new Error(`${what}: ${q.status} ${(await q.text()).slice(0, 300)}${q.status === 403 ? ' – je robot v pravidlech Firestore (Rules)?' : ''}`); };
  async function list(c) {
    const out = []; let tok = '';
    do {
      const q = await fetch(`${base}/${c}?pageSize=300${tok ? '&pageToken=' + encodeURIComponent(tok) : ''}`, { headers: H });
      if (!q.ok) await fail('Čtení ' + c, q);
      const j = await q.json();
      for (const d of j.documents || []) out.push({ id: d.name.split('/').pop(), ...fieldsOf(d) });
      tok = j.nextPageToken || '';
    } while (tok);
    return out;
  }
  async function get(p) {
    const q = await fetch(`${base}/${p}`, { headers: H });
    if (q.status === 404) return null;
    if (!q.ok) await fail('Čtení ' + p, q);
    return fieldsOf(await q.json());
  }
  async function setJ(p, obj) {
    const q = await fetch(`${base}/${p}`, { method: 'PATCH', headers: H, body: JSON.stringify({ fields: { j: { stringValue: JSON.stringify(obj) }, at: { integerValue: String(now) } } }) });
    if (!q.ok) await fail('Zápis ' + p, q);
  }
  async function del(p) {
    const q = await fetch(`${base}/${p}`, { method: 'DELETE', headers: H });
    if (!q.ok && q.status !== 404) await fail('Mazání ' + p, q);
  }

  const subs = await list('push');
  const st = { outbox: 0, reminders: 0, sent: 0, failed: 0, removed: 0 };
  async function deliver(to, msg) {
    for (const s of subs) {
      if (s.gone || !(to || []).includes(s.p)) continue;
      try {
        await push.sendNotification(JSON.parse(s.j), JSON.stringify(msg), { TTL: 12 * 3600, urgency: 'high' });
        st.sent++;
      } catch (e) {
        if (e.statusCode === 404 || e.statusCode === 410) { s.gone = true; await del('push/' + s.id); st.removed++; }
        else { st.failed++; log('Chyba odeslání', s.p, s.ua || '', e.statusCode || '', String(e.body || e.message).slice(0, 200)); }
      }
    }
  }

  // 2) zprávy hned po změně (nová žádost, odpověď, změna rozpisu, poznámka)
  for (const o of await list('outbox')) {
    const age = now - (o.at || 0);
    if (age < 60e3) continue; // minutu počkat – autor mohl dát „Zpět“
    let ev = null; try { ev = JSON.parse(o.j); } catch (_) {}
    if (ev && age < 2 * 864e5) { await deliver(ev.to, { title: ev.title, body: ev.body, url: ev.url, tag: ev.tag }); st.outbox++; }
    await del('outbox/' + o.id);
  }

  // 3) připomínky podle plánu (den předem, ráno v den předávky, svátky)
  const plan = await get('app/plan'), sentDoc = await get('app/sent');
  const sent = sentDoc && sentDoc.j ? JSON.parse(sentDoc.j) : {};
  let dirty = false;
  for (const it of plan && plan.j ? JSON.parse(plan.j) : []) {
    if (it.at <= now && now - it.at < 3 * 36e5 && !sent[it.id]) {
      await deliver(it.to, { title: it.title, body: it.body, url: it.url, tag: it.id });
      sent[it.id] = now; dirty = true; st.reminders++;
    }
  }
  for (const k of Object.keys(sent)) if (now - sent[k] > 60 * 864e5) { delete sent[k]; dirty = true; }
  if (dirty) await setJ('app/sent', sent);

  await setJ('app/bot', { at: now, ...st, subs: subs.length });
  log(`Hotovo: ${st.outbox} zpráv, ${st.reminders} připomínek, odesláno ${st.sent}, chyby ${st.failed}, zrušené odběry ${st.removed}, zařízení ${subs.length}.`);
  return st;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  run().catch(e => { console.error('CHYBA:', e.message || e); process.exit(1); });
