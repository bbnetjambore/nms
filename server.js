const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const express = require('express'), fs = require('fs');
const { RouterOSAPI } = require('node-routeros');
const app = express();
app.use(express.json());
const PUB = path.join(__dirname, 'public');
app.use(express.static(PUB));
app.get('/', (_, r) => {
  const f = path.join(PUB, 'index.html');
  fs.existsSync(f) ? r.sendFile(f) : r.status(500).send('File tidak ditemukan: ' + f + ' — pindahkan index.html ke folder public/');
});

const FILE = path.join(__dirname, 'data.json');
const load = () => fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE)) : { modems: [], odps: [] };
const save = d => fs.writeFileSync(FILE, JSON.stringify(d, null, 1));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

app.get('/api/config', (_, r) => r.json({ gmapsKey: process.env.GMAPS_KEY || '' }));
app.get('/api/data', (_, r) => r.json(load()));

// CRUD modems & odps
for (const k of ['modems', 'odps']) {
  app.post(`/api/${k}`, (q, r) => { const d = load(), o = { ...q.body, id: uid() }; d[k].push(o); save(d); r.json(o); });
  app.put(`/api/${k}/:id`, (q, r) => {
    const d = load(), i = d[k].findIndex(x => x.id === q.params.id);
    if (i < 0) return r.status(404).json({ error: 'not found' });
    d[k][i] = { ...d[k][i], ...q.body, id: q.params.id }; save(d); r.json(d[k][i]);
  });
  app.delete(`/api/${k}/:id`, (q, r) => {
    const d = load(); d[k] = d[k].filter(x => x.id !== q.params.id);
    if (k === 'odps') d.modems.forEach(m => { if (m.odpId === q.params.id) m.odpId = ''; });
    save(d); r.json({ ok: true });
  });
}

// ---- Redaman: GenieACS (TR-069) dan OLT VSOL (SNMP) ----
const num = v => { v = parseFloat(v); return isNaN(v) ? null : v; };
const findRx = o => {
  if (o && typeof o === 'object') for (const k of Object.keys(o)) {
    if (/^(rxpower|opticalsignallevel|rx_power)$/i.test(k) && o[k] && o[k]._value !== undefined) return o[k]._value;
    const r = findRx(o[k]); if (r != null) return r;
  }
  return null;
};
const httpGet = (url, headers) => new Promise((ok, no) => {
  const u = new URL(url), lib = u.protocol === 'https:' ? require('https') : require('http');
  const rq = lib.get(u, { headers, timeout: 8000, rejectUnauthorized: false }, res => {
    let b = ''; res.on('data', d => b += d);
    res.on('end', () => ok({ status: res.statusCode, body: b }));
  });
  rq.on('timeout', () => rq.destroy(new Error('timeout 8 detik ke GenieACS')));
  rq.on('error', no);
});
const gget = async path => {
  if (!process.env.GENIE_URL) throw new Error('GENIE_URL belum diisi');
  const h = process.env.GENIE_USER ? { Authorization: 'Basic ' + Buffer.from(process.env.GENIE_USER + ':' + (process.env.GENIE_PASS || '')).toString('base64') } : {};
  const r = await httpGet(process.env.GENIE_URL.replace(/\/$/, '') + path, h);
  if (r.status !== 200) throw new Error('HTTP ' + r.status + (r.status === 401 ? ' (cek GENIE_URL port 7557 / GENIE_USER / GENIE_PASS)' : ''));
  return JSON.parse(r.body);
};
const norm = x => String(x == null ? '' : x).toUpperCase().replace(/[^A-Z0-9]/g, '');
const leaves = (o, out = []) => {
  if (o && typeof o === 'object') for (const k of Object.keys(o)) {
    if (k === '_value') continue;
    if (o[k] && o[k]._value !== undefined) out.push([k, o[k]._value]); else if (k[0] !== '_') leaves(o[k], out);
  }
  return out;
};
// Indeks ONU di GenieACS (SN + semua username PPPoE), disimpan 5 menit
let gidx = { t: 0, list: [] };
async function genieIndex(force) {
  if (Date.now() - gidx.t < (force ? 30000 : 300000)) return gidx.list;
  const proj = '_id,_deviceId,InternetGatewayDevice.WANDevice.1.WANConnectionDevice,Device.PPP,VirtualParameters';
  const arr = await gget('/devices?projection=' + encodeURIComponent(proj));
  gidx = { t: Date.now(), list: arr.map(d => ({
    id: d._id, serial: d._deviceId && d._deviceId._SerialNumber, sn: norm(d._deviceId && d._deviceId._SerialNumber), idn: norm(d._id),
    users: leaves(d).filter(([k]) => /user/i.test(k)).map(([, v]) => String(v).trim().toLowerCase()) })) };
  return gidx.list;
}
const findDev = (list, m) => {
  const sn = norm(m.onuSn), us = String(m.username || '').trim().toLowerCase();
  return list.find(d => sn && d.sn && d.sn === sn) || list.find(d => us && d.users.includes(us)) ||
    (sn.length >= 6 ? list.find(d => (d.sn && d.sn.endsWith(sn)) || (d.sn.length >= 6 && sn.endsWith(d.sn)) || d.idn.includes(sn)) : null);
};
async function genieDev(m, full) {
  let d = findDev(await genieIndex(), m) || findDev(await genieIndex(true), m);
  if (!d) throw new Error(`ONU tidak ditemukan (SN: ${m.onuSn || '-'}, user: ${m.username || '-'})`);
  const proj = full ? '' : '&projection=' + encodeURIComponent('_id,_deviceId,_lastInform,InternetGatewayDevice.WANDevice,InternetGatewayDevice.DeviceInfo,InternetGatewayDevice.LANDevice.1.LANEthernetInterfaceConfig,Device.Optical,Device.DeviceInfo,VirtualParameters' + (process.env.GENIE_RX_PATH ? ',' + process.env.GENIE_RX_PATH : ''));
  const arr = await gget('/devices?query=' + encodeURIComponent(JSON.stringify({ _id: d.id })) + proj);
  if (!arr.length) throw new Error('data ONU kosong di GenieACS');
  return arr[0];
}
const getPath = (o, p) => p.split('.').reduce((a, k) => (a == null ? a : a[k]), o);
const RXRE = /^(rxpower|opticalsignallevel|rx_power|rxopticalpower)$/i;
const findRxP = (o, p = '') => {
  if (o && typeof o === 'object') for (const k of Object.keys(o)) {
    if (k[0] === '_') continue;
    if (RXRE.test(k) && o[k] && o[k]._value !== undefined) return { path: p + k, raw: o[k]._value };
    const r = findRxP(o[k], p + k + '.'); if (r) return r;
  }
  return null;
};
const gval = (o, p) => { const x = getPath(o, p); return x && x._value !== undefined ? x._value : null; };
const leavesP = (o, p = '', out = []) => {
  if (o && typeof o === 'object') for (const k of Object.keys(o)) {
    if (k[0] === '_') continue;
    if (o[k] && o[k]._value !== undefined) out.push([p + k, o[k]._value]); else leavesP(o[k], p + k + '.', out);
  }
  return out;
};
function genieInfo(d) {
  const id = d._deviceId || {};
  const pick = (...ps) => { for (const p of ps) { const v = gval(d, p); if (v != null && v !== '') return v; } return null; };
  const vp = leavesP(d.VirtualParameters, 'VirtualParameters.'), all = leavesP(d);
  const mac = (vp.find(([p, v]) => /mac/i.test(p) && /^([0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i.test(String(v))) ||
    all.find(([p, v]) => /WANPPPConnection\.\d+\.MACAddress$/.test(p) && v) ||
    all.find(([p, v]) => /LANEthernetInterfaceConfig\.\d+\.MACAddress$/.test(p) && v) ||
    all.find(([p, v]) => /MACAddress$/.test(p) && v) || [])[1];
  return {
    brand: id._Manufacturer || pick('InternetGatewayDevice.DeviceInfo.Manufacturer', 'Device.DeviceInfo.Manufacturer'),
    model: pick('InternetGatewayDevice.DeviceInfo.ModelName', 'Device.DeviceInfo.ModelName') || id._ProductClass || null,
    sn: id._SerialNumber || pick('InternetGatewayDevice.DeviceInfo.SerialNumber', 'Device.DeviceInfo.SerialNumber'),
    mac: mac || null };
}
async function genieRx(m) {
  const d = await genieDev(m), p = process.env.GENIE_RX_PATH;
  let f = null;
  if (p) { const x = gval(d, p); if (x != null) f = { path: p, raw: x }; }
  else f = findRxP(d.VirtualParameters, 'VirtualParameters.') || findRxP(d);
  const v = f && num(f.raw);
  return { v: v == null ? null : v / (+process.env.GENIE_RX_DIV || 1), path: f && f.path, raw: f && f.raw, device: d._id, info: genieInfo(d) };
}
app.get('/api/genie/index', async (_, r) => {
  try { r.json((await genieIndex(true)).slice(0, 500).map(d => ({ id: d.id, serial: d.serial, users: d.users }))); }
  catch (e) { r.json({ error: e.message }); }
});
const listP = (o, p = '', out = []) => {
  if (o && typeof o === 'object') for (const k of Object.keys(o)) {
    if (k[0] === '_') continue;
    if (o[k] && o[k]._value !== undefined) { if (/rx|tx|power|optical|signal|redaman/i.test(p + k)) out.push(p + k + ' = ' + o[k]._value); }
    else listP(o[k], p + k + '.', out);
  }
  return out;
};
app.get('/api/redaman/:id/debug', async (q, r) => {
  const m = load().modems.find(x => x.id === q.params.id);
  if (!m) return r.status(404).json({ error: 'modem tidak ditemukan' });
  try { const d = await genieDev(m, true); r.json({ device: d._id, params: listP(d) }); }
  catch (e) { r.json({ error: e.message }); }
});
// ---- OLT VSOL via SNMP ----
const snmpLib = () => require('net-snmp');
const oltSession = () => { const sn = snmpLib(); return sn.createSession(process.env.OLT_HOST, process.env.OLT_COMMUNITY || 'public',
  { timeout: 5000, retries: 1, version: process.env.OLT_SNMP_VERSION === '1' ? sn.Version1 : sn.Version2c }); };
const vstr = v => Buffer.isBuffer(v) ? (/^[\x20-\x7e]*$/.test(v.toString('latin1')) ? v.toString('latin1') : v.toString('hex').toUpperCase()) : String(v);
const walk = (oid, max = 60000) => new Promise((ok, no) => {
  const snmp = snmpLib(), s = oltSession(), rows = [];
  s.subtree(oid, 40, vbs => vbs.forEach(v => { if (!snmp.isVarbindError(v) && rows.length < max) rows.push({ oid: v.oid, val: vstr(v.value) }); }),
    e => { s.close(); e ? no(e) : ok(rows); });
});
const snmpGet = oid => new Promise((ok, no) => {
  const snmp = snmpLib(), s = oltSession();
  s.get([oid], (e, vb) => { s.close(); if (e) return no(e); if (snmp.isVarbindError(vb[0])) return no(new Error(snmp.varbindError(vb[0]))); ok(vstr(vb[0].value)); });
});
let oltc = { t: 0, oid: '', rows: [] };
const oltTable = async (oid, force) => {
  if (oltc.oid === oid && Date.now() - oltc.t < (force ? 30000 : 300000)) return oltc.rows;
  oltc = { t: Date.now(), oid, rows: await walk(oid) }; return oltc.rows;
};
async function oltRx(m, sn) {
  const e = process.env;
  if (!e.OLT_HOST || !e.OLT_ID_OID || !e.OLT_RX_OID) throw new Error('OLT_HOST / OLT_ID_OID / OLT_RX_OID belum diisi');
  const f = (e.OLT_ID_FIELD || 'sn').toLowerCase(), key = norm(f === 'username' ? m.username : f === 'nama' ? m.nama : sn);
  if (!key) throw new Error(f === 'sn' ? 'SN modem belum diketahui (butuh data GenieACS)' : 'data pencocokan kosong');
  const base = e.OLT_ID_OID.replace(/^\./, '');
  const find = rows => rows.find(r => norm(r.val) === key) || (key.length >= 8 ? rows.find(r => norm(r.val).includes(key)) : null);
  const hit = find(await oltTable(base)) || find(await oltTable(base, true));
  if (!hit) throw new Error('ONU "' + key + '" tidak ditemukan di tabel OLT');
  const idx = hit.oid.slice(base.length), raw = await snmpGet(e.OLT_RX_OID.replace(/^\./, '') + idx);
  const v = num(raw) / (+e.OLT_RX_DIV || 1);
  if (!(v > -60 && v < 10)) throw new Error('ONU tidak ada sinyal / nilai SNMP di luar rentang (raw ' + raw + ')');
  return { v, path: 'OLT ' + e.OLT_RX_OID + idx, raw, device: hit.val };
}

const rcache = {};
app.get('/api/redaman/:id', async (q, r) => {
  const m = load().modems.find(x => x.id === q.params.id);
  if (!m) return r.status(404).json({ error: 'modem tidak ditemukan' });
  const c = rcache[m.id]; if (c && Date.now() - c.t < 60000) return r.json(c.v);
  const src = (process.env.REDAMAN_SOURCE || 'olt').toLowerCase(), errs = [];
  let g = null, o = null;
  if (process.env.GENIE_URL) try { g = await genieRx(m); } catch (e) { errs.push('GenieACS: ' + e.message); }
  if (src !== 'genieacs') try { o = await oltRx(m, g && g.info && g.info.sn); } catch (e) { errs.push('OLT: ' + e.message); }
  if (src === 'genieacs' && g && g.v == null) errs.push('GenieACS: parameter RX tidak ditemukan');
  const pick = src === 'genieacs' ? g : (o || (src === 'auto' && g && g.v != null ? g : null));
  const out = pick && pick.v != null
    ? { rx: +pick.v.toFixed(3), source: pick === o ? 'OLT VSOL' : 'GenieACS', path: pick.path, raw: pick.raw, device: pick.device, info: g && g.info }
    : { rx: null, error: errs.join(' | ') || 'redaman tidak tersedia', info: g && g.info };
  rcache[m.id] = { t: Date.now(), v: out }; r.json(out);
});

// Tes koneksi SNMP cepat: /api/olt/ping
app.get('/api/olt/ping', async (_, r) => {
  const t = process.env.OLT_HOST;
  if (!t) return r.json({ error: 'OLT_HOST belum diisi di .env' });
  try { r.json({ ok: true, host: t, sysDescr: await snmpGet('1.3.6.1.2.1.1.1.0') }); }
  catch (e) { r.json({ error: e.message, host: t, community: process.env.OLT_COMMUNITY || 'public', versi: process.env.OLT_SNMP_VERSION === '1' ? 'v1' : 'v2c' }); }
});
// Alat bantu: cari OID tabel SN & redaman di OLT. Contoh: /api/olt/find?sn=VSOL12345678&rx=-23.45
app.get('/api/olt/find', async (q, r) => {
  try {
    const rows = await walk(q.query.oid || '1.3.6.1.4.1.37950'), key = norm(q.query.sn), rx = parseFloat(q.query.rx), tol = parseFloat(q.query.tol) || 0.3;
    const hits = rows.filter(w => key && norm(w.val) === key);
    if (!hits.length) return r.json({ rows: rows.length, error: 'SN tidak ditemukan di SNMP OLT (cek SN, community, atau coba parameter oid lain)' });
    const cand = [], seen = new Set();
    for (const h of hits) {
      const parts = h.oid.split('.');
      for (let k = 1; k <= 3; k++) {
        const suf = '.' + parts.slice(-k).join('.'), idBase = h.oid.slice(0, h.oid.length - suf.length);
        if (isNaN(rx)) continue;
        for (const w of rows) {
          if (w.oid === h.oid || !w.oid.endsWith(suf) || isNaN(parseFloat(w.val))) continue;
          for (const div of [1, 10, 100, 1000]) {
            const d = Math.abs(parseFloat(w.val) / div - rx);
            if (d > tol) continue;
            const rxBase = w.oid.slice(0, w.oid.length - suf.length), id = idBase + '|' + rxBase + '|' + div;
            if (!seen.has(id)) { seen.add(id); cand.push({ k, OLT_ID_OID: idBase, OLT_RX_OID: rxBase, OLT_RX_DIV: div, index: suf, nilai_mentah: w.val, selisih: +d.toFixed(3) }); }
          }
        }
      }
    }
    cand.sort((x, y) => y.k - x.k || x.selisih - y.selisih);
    r.json({ rows: rows.length, sn_cocok: hits.map(h => h.oid + ' = ' + h.val), kandidat: cand.slice(0, 10) });
  } catch (e) { r.json({ error: e.message + ' [OLT ' + process.env.OLT_HOST + ', community ' + (process.env.OLT_COMMUNITY || 'public') + ']' }); }
});
// Lihat isi SNMP OLT: /api/olt/walk?oid=1.3.6.1.4.1.37950&grep=teks&max=300
app.get('/api/olt/walk', async (q, r) => {
  try {
    const re = q.query.grep ? new RegExp(q.query.grep, 'i') : null;
    const rows = (await walk(q.query.oid || '1.3.6.1.4.1.37950')).map(w => w.oid + ' = ' + w.val).filter(t => !re || re.test(t));
    r.json({ total: rows.length, rows: rows.slice(0, +q.query.max || 300) });
  } catch (e) { r.json({ error: e.message + ' [OLT ' + process.env.OLT_HOST + ', community ' + (process.env.OLT_COMMUNITY || 'public') + ']' }); }
});

// Status PPPoE dari MikroTik (API port 8728)
let cache = { t: 0, v: null };
app.get('/api/status', async (_, res) => {
  if (cache.v && Date.now() - cache.t < 10000) return res.json(cache.v);
  const c = new RouterOSAPI({ host: process.env.MT_HOST, port: +(process.env.MT_PORT || 8728),
    user: process.env.MT_USER, password: process.env.MT_PASS, timeout: 10 });
  try {
    await c.connect();
    const secrets = await c.write('/ppp/secret/print');
    const active = await c.write('/ppp/active/print');
    const users = {};
    secrets.forEach(s => users[s.name] = { online: false, disabled: s.disabled === 'true', lastOut: s['last-logged-out'] });
    active.forEach(a => users[a.name] = { online: true, address: a.address, uptime: a.uptime, callerId: a['caller-id'] });
    cache = { t: Date.now(), v: { ok: true, users, secrets: secrets.map(s => ({ name: s.name, profile: s.profile })) } };
  } catch (e) {
    cache = { t: Date.now(), v: { ok: false, error: (e.message || String(e)) + ` [${process.env.MT_HOST}:${process.env.MT_PORT || 8728}]`, users: {}, secrets: [] } };
  } finally { c.close().catch(() => {}); }
  res.json(cache.v);
});

console.log(`MikroTik target: ${process.env.MT_HOST}:${process.env.MT_PORT || 8728} user=${process.env.MT_USER} (.env: ${fs.existsSync(path.join(__dirname, '.env')) ? 'terbaca' : 'TIDAK ADA'})`);
app.listen(process.env.PORT || 3000, () => console.log('Buka http://localhost:' + (process.env.PORT || 3000)));
