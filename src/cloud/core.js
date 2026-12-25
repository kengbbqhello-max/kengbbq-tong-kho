// Logic kho / đơn hàng / đăng nhập dùng chung cho 2 web (chuyển từ db.js + common.js bản SQLite, giữ nguyên nghiệp vụ).
import { HttpError, int, dec, r3, str, vnDate, HASH_SQL, isBcrypt, rateLimit } from './util.js';
import { signSession, verifySession, markRevoked, cookieStr } from './session-cookie.js';

// ---------- kho ----------
// Lấy hoặc tạo lô nhập của sản phẩm cho ngày hôm nay, cộng dồn số lượng nhập. SKU lô = SKU-YYMMDD.
export async function ensureLot(db, productId, qty, date = vnDate()) {
  const lot = await db.get(`INSERT INTO product_lots (product_id, lot_sku, received_date, qty_received, qty_left)
    SELECT id, sku || '-' || ?, ?, ?, ? FROM products WHERE id = ?
    ON CONFLICT (product_id, received_date) DO UPDATE
      SET qty_received = product_lots.qty_received + excluded.qty_received,
          qty_left = product_lots.qty_left + excluded.qty_left
    RETURNING *`, date.slice(2).replaceAll('-', ''), date, qty, qty, productId);
  if (!lot) throw new HttpError(400, 'Sản phẩm không tồn tại');
  return lot;
}

// Đổi tồn kho 1 sản phẩm và ghi lịch sử. Phải gọi bên trong db.tx(). FOR UPDATE: 2 người cùng bán 1 mặt hàng thì xếp hàng lần lượt.
export async function moveStock(db, productId, delta, reason, { orderId = null, stockInId = null, lotId = null, note = '', userId = null, unitCost = null } = {}) {
  const p = await db.get('SELECT stock, name, cost FROM products WHERE id = ? FOR UPDATE', productId);
  if (!p) throw new HttpError(400, 'Sản phẩm không tồn tại');
  const balance = r3(p.stock + delta);
  if (balance < 0) throw new HttpError(409, `Không đủ hàng: ${p.name} (còn ${p.stock})`);
  if (delta < 0) lotId = (await takeFromLots(db, productId, p.stock, -delta, lotId)) ?? lotId;
  await db.run('UPDATE products SET stock = ?, updated_at = now() WHERE id = ?', balance, productId);
  await db.run(`INSERT INTO stock_moves (product_id, delta, balance_after, reason, order_id, stock_in_id, lot_id, unit_cost, note, user_id)
                VALUES (?,?,?,?,?,?,?,?,?,?)`, productId, delta, balance, reason, orderId, stockInId, lotId, unitCost ?? p.cost, note, userId);
  return balance;
}

// Xuất kho theo lô: lô được quét (nếu có) trước, rồi hàng chưa theo lô, rồi các lô cũ nhất (FIFO).
// Trả về lô đầu tiên bị trừ để ghi vào lịch sử kho.
// shortcut: hàng hoàn kho (hủy đơn, kiểm kho tăng) vào nhóm "chưa theo lô", không trả về đúng lô cũ; đủ cho truy xuất theo ngày nhập.
async function takeFromLots(db, productId, stock, need, preferLotId) {
  const lots = await db.all('SELECT id, qty_left FROM product_lots WHERE product_id = ? AND qty_left > 0 ORDER BY received_date, id', productId);
  const unlotted = r3(stock - lots.reduce((s, l) => s + l.qty_left, 0));
  let first = null;
  const pick = async l => {
    const n = Math.min(need, l.qty_left);
    if (n > 0) { await db.run('UPDATE product_lots SET qty_left = qty_left - ? WHERE id = ?', n, l.id); l.qty_left = r3(l.qty_left - n); need = r3(need - n); first ??= l.id; }
  };
  const preferred = preferLotId && lots.find(l => l.id === preferLotId);
  if (preferred) await pick(preferred);
  need = r3(need - Math.min(need, Math.max(0, unlotted)));
  for (const l of lots) { if (need <= 0) break; await pick(l); }
  return first;
}

// Trừ (sign = -1) hoặc hoàn (sign = +1) kho cho cả đơn theo số lượng giao thực tế (batch SQL: 4–5 query cố định thay vì N+1).
export async function applyOrderStock(db, orderId, sign, reason, userId) {
  const rows = await db.all('SELECT product_id, SUM(qty) AS qty FROM order_items WHERE order_id = ? GROUP BY product_id HAVING SUM(qty) > 0 ORDER BY product_id', orderId);
  if (!rows.length) return;
  const pids = rows.map(r => r.product_id);
  const prods = await db.all('SELECT id, stock, name, cost FROM products WHERE id = ANY(?::int[]) ORDER BY id FOR UPDATE', pids);
  const pMap = new Map(prods.map(p => [p.id, p]));
  const items = [];
  for (const r of rows) {
    const p = pMap.get(r.product_id);
    if (!p) throw new HttpError(400, 'Sản phẩm không tồn tại');
    const delta = r3(sign * r.qty), balance = r3(p.stock + delta);
    if (balance < 0) throw new HttpError(409, `Không đủ hàng: ${p.name} (còn ${p.stock})`);
    items.push({ pid: r.product_id, stock: p.stock, delta, balance, cost: p.cost, lotId: null });
  }
  if (sign < 0) {
    const allLots = await db.all('SELECT id, product_id, qty_left FROM product_lots WHERE product_id = ANY(?::int[]) AND qty_left > 0 ORDER BY product_id, received_date, id', pids);
    const lotsByPid = new Map();
    for (const l of allLots) (lotsByPid.get(l.product_id) || lotsByPid.set(l.product_id, []).get(l.product_id)).push(l);
    const lotIds = [], lotDeds = [];
    for (const it of items) {
      const lots = lotsByPid.get(it.pid) || [];
      const unlotted = r3(it.stock - lots.reduce((s, l) => s + l.qty_left, 0));
      let need = r3(-it.delta - Math.min(-it.delta, Math.max(0, unlotted)));
      for (const l of lots) {
        if (need <= 0) break;
        const n = Math.min(need, l.qty_left);
        if (n > 0) { lotIds.push(l.id); lotDeds.push(n); need = r3(need - n); it.lotId ??= l.id; }
      }
    }
    if (lotIds.length) {
      await db.run('UPDATE product_lots pl SET qty_left = pl.qty_left - u.ded FROM unnest(?::int[], ?::numeric[]) AS u(id, ded) WHERE pl.id = u.id', lotIds, lotDeds);
    }
  }
  await db.run('UPDATE products p SET stock = u.bal, updated_at = now() FROM unnest(?::int[], ?::numeric[]) AS u(id, bal) WHERE p.id = u.id',
    items.map(i => i.pid), items.map(i => i.balance));
  await db.run(`INSERT INTO stock_moves (product_id, delta, balance_after, reason, order_id, stock_in_id, lot_id, unit_cost, note, user_id)
                SELECT u.pid, u.delta, u.bal, ?, ?, NULL, u.lot_id, u.cost, '', ?
                FROM unnest(?::int[], ?::numeric[], ?::numeric[], ?::int[], ?::bigint[]) AS u(pid, delta, bal, lot_id, cost)`,
    reason, orderId, userId,
    items.map(i => i.pid), items.map(i => i.delta), items.map(i => i.balance), items.map(i => i.lotId), items.map(i => i.cost));
}

// ---------- đơn hàng ----------
// Kiểm tra giỏ hàng, lấy giá từ DB (không tin giá từ client), gộp dòng trùng. Không kiểm tồn ở đây.
// staffPrice = true (chỉ nhân viên bán quầy): sản phẩm "thời giá" lấy đơn giá nhân viên nhập; sản phẩm thường vẫn lấy giá hệ thống.
export async function buildLines(db, items, maxQty = 999, { staffPrice = false } = {}) {
  if (!Array.isArray(items) || !items.length || items.length > 100) throw new HttpError(400, 'Giỏ hàng cần từ 1 đến 100 sản phẩm');
  const qty = new Map(), price = new Map();
  for (const i of items) {
    const id = int(i.product_id, 'Sản phẩm', 1);
    qty.set(id, r3((qty.get(id) || 0) + dec(i.qty, 'Số lượng', 0.1, maxQty)));
    if (staffPrice && i.price !== undefined && i.price !== null && i.price !== '' && !price.has(id)) price.set(id, int(i.price, 'Đơn giá', 0, 1e12));
  }
  const ids = [...qty.keys()];
  const prods = await db.all('SELECT id, name, sku, price, cost, stock, market_price FROM products WHERE id = ANY(?::int[]) AND active = 1', ids);
  const pMap = new Map(prods.map(p => [p.id, p]));
  let total = 0;
  const lines = [];
  for (const [id, q] of qty) {
    const p0 = pMap.get(id);
    if (!p0) throw new HttpError(400, 'Có sản phẩm không còn bán, vui lòng tải lại trang');
    const p = { ...p0 };
    if (p.market_price && price.has(id)) p.price = price.get(id);
    total += Math.round(p.price * q); // tiền từng dòng làm tròn đến đồng
    lines.push({ ...p, qty: q });
  }
  return { lines, total };
}

export async function insertOrder(db, { channel, status, lines, total, paid = 0, customer = {}, customerId = null, userId = null }) {
  const id = await db.insert(`INSERT INTO orders (code, channel, status, customer_id, customer_name, phone, address, note, total, paid, created_by, updated_by)
                              VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    crypto.randomUUID(), channel, status, customerId, customer.name ?? '', customer.phone ?? '', customer.address ?? '', customer.note ?? '',
    total, paid, userId, userId);
  await db.run('UPDATE orders SET code = ? WHERE id = ?', 'DH' + String(id).padStart(6, '0'), id);
  if (lines.length) {
    await db.run(`INSERT INTO order_items (order_id, product_id, name, sku, price, cost, qty)
      SELECT ?, u.pid, u.nm, u.sku, u.pr, u.co, u.q
      FROM unnest(?::int[], ?::text[], ?::text[], ?::bigint[], ?::bigint[], ?::double precision[]) AS u(pid, nm, sku, pr, co, q)`,
      id, lines.map(l => l.id), lines.map(l => l.name), lines.map(l => l.sku), lines.map(l => l.price), lines.map(l => l.cost), lines.map(l => l.qty));
  }
  return id;
}

// Dòng hàng của đơn, kèm tồn kho hiện tại (chỉ trang quản trị dùng cột stock).
export const itemsOf = (db, id) => db.all(`SELECT i.product_id, i.name, i.sku, i.price, i.qty, COALESCE(i.ordered_qty, i.qty) AS ordered_qty, p.stock, p.unit, p.market_price
                                           FROM order_items i JOIN products p ON p.id = i.product_id WHERE i.order_id = ? ORDER BY i.id`, id);

// ---------- đăng nhập bằng cookie phiên ----------
// Mỗi web có tên cookie riêng và chỉ nhận một nhóm vai trò, nên tài khoản khách không đăng nhập được trang quản trị và ngược lại.
// remember = false: cookie mất khi đóng trình duyệt (phiên phía server 1 ngày).
export function setupAuth(app, { cookie, roles, rememberDays, home, wrongAppMessage, sessionSecret = '', scope = '' }) {
  const cookieRe = new RegExp(`(?:^|;\\s*)${cookie}=([a-f0-9]{64})`);
  const scName = `sc_${cookie}`;
  const scRe = new RegExp(`(?:^|;\\s*)${scName}=([^;\\s]+)`);
  const scScope = scope || `order_${cookie}`;

  app.use(async (req, res) => {
    const rawCk = req.headers.cookie || '';
    const sid = cookieRe.exec(rawCk)?.[1];
    if (!sid) return;
    req.sid = sid;
    if (['/api/auth/login', '/api/auth/logout', '/sso'].includes(req.path) || req.path.startsWith('/api/public/') || req.path.startsWith('/internal/')) return;
    const scVal = scRe.exec(rawCk)?.[1] || '';
    const forceDb = req.path === '/api/auth/me' || req.path === '/api/auth/session' || req.path === '/api/auth/password';
    if (!forceDb && sessionSecret && scVal) {
      const cached = await verifySession(sessionSecret, scScope, sid, scVal);
      if (cached && roles.includes(cached.role)) { req.user = cached; return; }
    }
    const u = await req.db.get(`SELECT u.id, u.username, u.full_name, u.role FROM sessions s JOIN users u ON u.id = s.user_id
                                WHERE s.token = ? AND s.expires_at > now() AND u.active = 1`, sid);
    if (u && roles.includes(u.role)) {
      req.user = u;
      if (sessionSecret) {
        const sv = await signSession(sessionSecret, scScope, sid, u, 180);
        if (sv) res.setHeader('Set-Cookie', cookieStr(scName, sv, { secure: req.secure }));
      }
    } else if (scVal) {
      res.setHeader('Set-Cookie', cookieStr(scName, '', { maxAge: 0, secure: req.secure }));
    }
  });

  const need = (...allowed) => req => {
    if (!req.user) throw new HttpError(401, 'Vui lòng đăng nhập');
    if (allowed.length && !allowed.includes(req.user.role)) throw new HttpError(403, 'Bạn không có quyền thực hiện thao tác này');
  };

  const checkPassword = async (db, user, pw) =>
    isBcrypt(user.password_hash) && (await db.get('SELECT (password_hash = extensions.crypt(?, password_hash)) AS ok FROM users WHERE id = ?', pw, user.id)).ok === true;

  app.post('/api/auth/login', rateLimit(10, 60_000, 'Đăng nhập sai quá nhiều lần, thử lại sau 1 phút'), async (req, res) => {
    const { db } = req, b = req.body ?? {};
    const u = await db.get('SELECT * FROM users WHERE username = ? AND active = 1', str(b.username, 'tên đăng nhập'));
    if (u?.password_hash === '!') throw new HttpError(401, 'Tài khoản chưa được cấp mật khẩu. Vui lòng liên hệ tổng kho để được cấp.');
    if (!u || !(await checkPassword(db, u, String(b.password ?? '')))) throw new HttpError(401, 'Sai tên đăng nhập hoặc mật khẩu');
    if (!roles.includes(u.role)) throw new HttpError(403, wrongAppMessage(u));
    const remember = b.remember !== false;
    const days = remember ? rememberDays : 1;
    const token = [...crypto.getRandomValues(new Uint8Array(32))].map(x => x.toString(16).padStart(2, '0')).join('');
    await db.run('DELETE FROM sessions WHERE expires_at < now()');
    await db.run('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, now() + make_interval(days => ?))', token, u.id, days);
    res.setHeader('Set-Cookie', `${cookie}=${token}; HttpOnly; SameSite=Lax; Path=/${remember ? `; Max-Age=${days * 86400}` : ''}${req.secure ? '; Secure' : ''}`);
    const slim = { id: u.id, username: u.username, full_name: u.full_name, role: u.role };
    if (sessionSecret) {
      const sv = await signSession(sessionSecret, scScope, token, slim, 180);
      if (sv) res.setHeader('Set-Cookie', cookieStr(scName, sv, { ...(remember ? { maxAge: 180 } : {}), secure: req.secure }));
    }
    res.json({ user: slim, home: home(u.role) });
  });

  app.post('/api/auth/logout', async (req, res) => {
    if (req.sid) await req.db.run('DELETE FROM sessions WHERE token = ?', req.sid);
    res.setHeader('Set-Cookie', `${cookie}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
    res.setHeader('Set-Cookie', cookieStr(scName, '', { maxAge: 0, secure: req.secure }));
    res.json({ ok: true });
  });

  app.get('/api/auth/me', need(), (req, res) => res.json({ user: req.user, home: home(req.user.role) }));
  app.get('/api/auth/session', (req, res) => req.user
    ? res.json({ authenticated: true, user: req.user, home: home(req.user.role) })
    : res.json({ authenticated: false, user: null }));

  app.post('/api/auth/password', need(), async (req, res) => {
    const { db } = req, b = req.body ?? {};
    const u = await db.get('SELECT id, password_hash FROM users WHERE id = ?', req.user.id);
    if (!(await checkPassword(db, u, String(b.old_password ?? '')))) throw new HttpError(400, 'Mật khẩu cũ không đúng');
    const pw = str(b.new_password, 'mật khẩu mới', { required: true, max: 100 });
    if (pw.length < 6) throw new HttpError(400, 'Mật khẩu mới tối thiểu 6 ký tự');
    await db.tx(async t => {
      await t.run(`UPDATE users SET password_hash = ${HASH_SQL} WHERE id = ?`, pw, req.user.id);
      await t.run('DELETE FROM sessions WHERE user_id = ? AND token <> ?', req.user.id, req.sid);
    });
    markRevoked(scScope, req.user.id);
    if (sessionSecret && req.sid) {
      const sv = await signSession(sessionSecret, scScope, req.sid, req.user, 180);
      if (sv) res.setHeader('Set-Cookie', cookieStr(scName, sv, { secure: req.secure }));
    }
    res.json({ ok: true });
  });

  return need;
}
