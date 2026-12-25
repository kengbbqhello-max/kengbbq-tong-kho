import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { newEnv, ADMIN_PASSWORD } from './cloud-harness.js';
import { ensureLot, applyOrderStock, insertOrder } from '../src/cloud/core.js';

let env;
before(async () => { env = await newEnv(); });
after(() => env.close());

test('Cụm 2 Kho Tổng: remember=false không gắn Max-Age trên cả sid & sc_sid; sc_sid giảm 1 DB query & CTE dashboard/lookup khớp', async () => {
  // 1. remember: false -> không có Max-Age trên bất kỳ Set-Cookie nào
  const noRem = await env.fetch(env.base + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: ADMIN_PASSWORD, remember: false }),
  });
  assert.equal(noRem.status, 200);
  const noRemCookies = noRem.headers.getSetCookie();
  assert.ok(noRemCookies.some(c => c.startsWith('sid=')), 'phải có sid');
  assert.ok(noRemCookies.some(c => c.startsWith('sc_sid=')), 'phải có sc_sid');
  for (const c of noRemCookies) assert.doesNotMatch(c, /Max-Age/i, `remember=false không được có Max-Age: ${c}`);

  // 2. remember: true -> sc_sid có Max-Age=180
  const rem = await env.fetch(env.base + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: ADMIN_PASSWORD, remember: true }),
  });
  assert.equal(rem.status, 200);
  const remCookies = rem.headers.getSetCookie();
  const sidC = remCookies.find(c => c.startsWith('sid=')).split(';')[0];
  const scLine = remCookies.find(c => c.startsWith('sc_sid='));
  assert.match(scLine, /Max-Age=180/);
  const scC = scLine.split(';')[0];

  // Seed 1 sản phẩm + 1 lô để test CTE /api/products/lookup/:code và /api/dashboard
  const pRes = await env.fetch(env.base + '/api/products', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: `${sidC}; ${scC}` },
    body: JSON.stringify({ sku: 'PERF1', name: 'Ba chỉ bò', unit: 'kg', price: 150000, cost: 100000, low_stock: 5 }),
  });
  assert.equal(pRes.status, 201);
  const prod = await pRes.json();
  const lot = await ensureLot(env.db, prod.id, 4, '2026-12-18');

  // 3. Đếm DB query bằng cách wrap env.db tạm thời
  let qCount = 0;
  const origAll = env.db.all.bind(env.db), origGet = env.db.get.bind(env.db);
  env.db.all = (...a) => { qCount++; return origAll(...a); };
  env.db.get = (...a) => { qCount++; return origGet(...a); };
  try {
    qCount = 0;
    const d1 = await env.fetch(env.base + '/api/dashboard', { headers: { Cookie: sidC } });
    assert.equal(d1.status, 200);
    const qWithout = qCount;

    qCount = 0;
    const d2 = await env.fetch(env.base + '/api/dashboard', { headers: { Cookie: `${sidC}; ${scC}` } });
    assert.equal(d2.status, 200);
    const qWith = qCount;
    assert.equal(qWith, qWithout - 1, `có sc_sid phải giảm đúng 1 DB query (${qWithout} -> ${qWith})`);
    const dash = await d2.json();
    assert.ok(Array.isArray(dash.daily) && Array.isArray(dash.low_stock) && Array.isArray(dash.top));

    // CTE lookup sản phẩm & mã lô: chỉ 1 DB query khi có sc_sid!
    qCount = 0;
    const lkLot = await env.fetch(env.base + '/api/products/lookup/' + encodeURIComponent(lot.lot_sku), { headers: { Cookie: `${sidC}; ${scC}` } });
    assert.equal(lkLot.status, 200);
    assert.equal(qCount, 1, `lookup với sc_sid phải đúng 1 DB query, thực tế ${qCount}`);
    const lkData = await lkLot.json();
    assert.equal(lkData.id, prod.id);
    assert.equal(lkData.lot.lot_sku, lot.lot_sku);
  } finally {
    env.db.all = origAll;
    env.db.get = origGet;
  }
});


test('Gói C Kho Tổng: /api/auth/session trả 200 không lỗi 401 & applyOrderStock batch <= 6q cho đơn nhiều món', async () => {
  const anon = await env.fetch(env.base + '/api/auth/session');
  assert.equal(anon.status, 200);
  assert.deepEqual(await anon.json(), { authenticated: false, user: null });

  const login = await env.fetch(env.base + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: ADMIN_PASSWORD }),
  });
  const sidC = login.headers.getSetCookie().find(c => c.startsWith('sid=')).split(';')[0];
  const authed = await env.fetch(env.base + '/api/auth/session', { headers: { Cookie: sidC } });
  assert.equal(authed.status, 200);
  const aData = await authed.json();
  assert.equal(aData.authenticated, true);
  assert.equal(aData.user.username, 'admin');

  // Tạo 5 sản phẩm có tồn + lô, tạo đơn 5 món rồi đo số query trong applyOrderStock
  const lines = [];
  for (let i = 1; i <= 5; i++) {
    const r = await env.fetch(env.base + '/api/products', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: sidC },
      body: JSON.stringify({ sku: `BATCH${i}`, name: `Món batch ${i}`, unit: 'kg', price: 100000, cost: 60000, low_stock: 2 }),
    });
    const p = await r.json();
    await env.db.run('UPDATE products SET stock = 10 WHERE id = ?', p.id);
    await ensureLot(env.db, p.id, 10, '2026-12-20');
    lines.push({ id: p.id, name: p.name, sku: p.sku, price: 100000, cost: 60000, qty: 2.5 });
  }
  const orderId = await insertOrder(env.db, { channel: 'online', status: 'da_xac_nhan', lines, total: 1250000, customer: { name: 'CN Test' } });

  let qCount = 0;
  const origAll = env.db.all.bind(env.db), origGet = env.db.get.bind(env.db), origRun = env.db.run.bind(env.db);
  env.db.all = (...a) => { qCount++; return origAll(...a); };
  env.db.get = (...a) => { qCount++; return origGet(...a); };
  env.db.run = (...a) => { qCount++; return origRun(...a); };
  try {
    await applyOrderStock(env.db, orderId, -1, 'don_online', 1);
    assert.ok(qCount <= 6, `applyOrderStock batch cho 5 món phải <= 6q, thực tế ${qCount}q`);
  } finally {
    env.db.all = origAll; env.db.get = origGet; env.db.run = origRun;
  }
  const rem = await env.db.all("SELECT stock FROM products WHERE sku LIKE 'BATCH%' ORDER BY sku");
  assert.deepEqual(rem.map(r => Number(r.stock)), [7.5, 7.5, 7.5, 7.5, 7.5]);
});
