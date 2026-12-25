// Phần dùng chung cho 2 web: trang quản trị (server.js) và web đặt hàng của khách (shop-server.js).
import crypto from 'node:crypto';
import os from 'node:os';
import { HttpError, hashPassword, verifyPassword } from './db.js';

export const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

// ---------- kiểm tra input ----------
export function int(v, name, min = 0, max = 1e12) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `${name} không hợp lệ`);
  return n;
}
export function str(v, name, { max = 200, required = false } = {}) {
  const s = (v ?? '').toString().trim();
  if (required && !s) throw new HttpError(400, `Vui lòng nhập ${name}`);
  if (s.length > max) throw new HttpError(400, `${name} quá dài (tối đa ${max} ký tự)`);
  return s;
}

// Bỏ dấu tiếng Việt + chữ thường để tìm "ba chi" ra "Ba chỉ bò", "MÌ" ra "mì".
export const norm = s => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/gi, 'd').toLowerCase().trim();

// Qua Cloudflare (Worker → đường hầm), yêu cầu tới từ chính máy này (127.0.0.1); Worker gửi kèm IP thật và https.
// Chỉ tin 2 header này khi yêu cầu đến từ máy này, người trong mạng LAN không giả được.
const fromTunnel = req => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
export const clientIp = req => (fromTunnel(req) && req.get('x-client-ip')) || req.ip;
export const isHttps = req => req.secure || (fromTunnel(req) && req.get('x-client-proto') === 'https');

// shortcut: giới hạn theo IP lưu trong RAM, mất khi khởi động lại; đủ cho 1 kho.
export function rateLimit(max, windowMs, message) {
  const hits = new Map();
  return (req, res, next) => {
    const now = Date.now();
    const ip = clientIp(req);
    const list = (hits.get(ip) || []).filter(t => now - t < windowMs);
    if (list.length >= max) return res.status(429).json({ error: message });
    list.push(now); hits.set(ip, list);
    next();
  };
}

// Địa chỉ trong mạng LAN để điện thoại truy cập (hoặc biến môi trường nếu có tên miền riêng).
export function lanUrl(port, envUrl) {
  if (envUrl) return envUrl.replace(/\/$/, '');
  for (const list of Object.values(os.networkInterfaces()))
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) return `http://${a.address}:${port}`;
  return `http://localhost:${port}`;
}

/**
 * Đăng nhập bằng cookie phiên. Mỗi web có tên cookie riêng và chỉ nhận một nhóm vai trò,
 * nên tài khoản khách không đăng nhập được trang quản trị và ngược lại.
 * remember = false: cookie mất khi đóng trình duyệt (phiên phía server 1 ngày).
 */
export function setupAuth(app, db, { cookie, roles, rememberDays, home, wrongAppMessage }) {
  const cookieRe = new RegExp(`(?:^|;\\s*)${cookie}=([a-f0-9]{64})`);
  const clean = () => db.prepare(`DELETE FROM sessions WHERE expires_at < ${NOW}`).run();
  clean();
  setInterval(clean, 3600_000).unref();

  app.use((req, res, next) => {
    const sid = cookieRe.exec(req.headers.cookie || '')?.[1];
    if (sid) {
      const u = db.prepare(`SELECT u.id, u.username, u.full_name, u.role FROM sessions s JOIN users u ON u.id = s.user_id
                            WHERE s.token = ? AND s.expires_at > ${NOW} AND u.active = 1`).get(sid);
      if (u && roles.includes(u.role)) req.user = u;
      req.sid = sid;
    }
    next();
  });

  const need = (...allowed) => (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Vui lòng đăng nhập' });
    if (allowed.length && !allowed.includes(req.user.role)) return res.status(403).json({ error: 'Bạn không có quyền thực hiện thao tác này' });
    next();
  };

  app.post('/api/auth/login', rateLimit(10, 60_000, 'Đăng nhập sai quá nhiều lần, thử lại sau 1 phút'), (req, res) => {
    const b = req.body ?? {};
    const u = db.prepare('SELECT * FROM users WHERE username = ? AND active = 1').get(str(b.username, 'tên đăng nhập'));
    if (!u || !verifyPassword(String(b.password ?? ''), u.password_hash)) throw new HttpError(401, 'Sai tên đăng nhập hoặc mật khẩu');
    if (!roles.includes(u.role)) throw new HttpError(403, wrongAppMessage(u));
    const remember = b.remember !== false;
    const days = remember ? rememberDays : 1;
    const token = crypto.randomBytes(32).toString('hex');
    db.prepare(`INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now','+${days} days'))`).run(token, u.id);
    res.setHeader('Set-Cookie', `${cookie}=${token}; HttpOnly; SameSite=Lax; Path=/${remember ? `; Max-Age=${days * 86400}` : ''}${isHttps(req) ? '; Secure' : ''}`);
    res.json({ user: { id: u.id, username: u.username, full_name: u.full_name, role: u.role }, home: home(u.role) });
  });

  app.post('/api/auth/logout', (req, res) => {
    if (req.sid) db.prepare('DELETE FROM sessions WHERE token = ?').run(req.sid);
    res.setHeader('Set-Cookie', `${cookie}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
    res.json({ ok: true });
  });

  app.get('/api/auth/me', need(), (req, res) => res.json({ user: req.user, home: home(req.user.role) }));
  app.get('/api/auth/session', (req, res) => req.user
    ? res.json({ authenticated: true, user: req.user, home: home(req.user.role) })
    : res.json({ authenticated: false, user: null }));

  app.post('/api/auth/password', need(), (req, res) => {
    const b = req.body ?? {};
    const u = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user.id);
    if (!verifyPassword(String(b.old_password ?? ''), u.password_hash)) throw new HttpError(400, 'Mật khẩu cũ không đúng');
    const pw = str(b.new_password, 'mật khẩu mới', { required: true, max: 100 });
    if (pw.length < 6) throw new HttpError(400, 'Mật khẩu mới tối thiểu 6 ký tự');
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(pw), req.user.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ? AND token <> ?').run(req.user.id, req.sid);
    res.json({ ok: true });
  });

  return need;
}

export function errorHandlers(app) {
  app.use('/api', (req, res) => res.status(404).json({ error: 'Không tìm thấy' }));
  app.use((err, req, res, next) => {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Dữ liệu gửi lên không hợp lệ' });
    if (String(err.message).includes('CHECK constraint failed: stock')) return res.status(409).json({ error: 'Không đủ hàng trong kho' });
    console.error(err);
    res.status(500).json({ error: 'Lỗi hệ thống, vui lòng thử lại' });
  });
}

// ---------- đơn hàng ----------
// Kiểm tra giỏ hàng, lấy giá từ DB (không tin giá từ client), gộp dòng trùng. Không kiểm tồn ở đây.
// staffPrice = true (chỉ nhân viên bán quầy): sản phẩm "thời giá" lấy đơn giá nhân viên nhập; sản phẩm thường vẫn lấy giá hệ thống.
export function buildLines(db, items, maxQty = 999, { staffPrice = false } = {}) {
  if (!Array.isArray(items) || !items.length || items.length > 100) throw new HttpError(400, 'Giỏ hàng cần từ 1 đến 100 sản phẩm');
  const qty = new Map(), price = new Map();
  for (const i of items) {
    const id = int(i.product_id, 'Sản phẩm', 1);
    qty.set(id, (qty.get(id) || 0) + int(i.qty, 'Số lượng', 1, maxQty));
    if (staffPrice && i.price !== undefined && i.price !== null && i.price !== '' && !price.has(id)) price.set(id, int(i.price, 'Đơn giá', 0, 1e12));
  }
  let total = 0;
  const lines = [...qty].map(([id, q]) => {
    const p = db.prepare('SELECT id, name, sku, price, cost, stock, market_price FROM products WHERE id = ? AND active = 1').get(id);
    if (!p) throw new HttpError(400, 'Có sản phẩm không còn bán, vui lòng tải lại trang');
    if (p.market_price && price.has(id)) p.price = price.get(id);
    total += p.price * q;
    return { ...p, qty: q };
  });
  return { lines, total };
}

export function insertOrder(db, { channel, status, lines, total, paid = 0, customer = {}, customerId = null, userId = null }) {
  const r = db.prepare(`INSERT INTO orders (code, channel, status, customer_id, customer_name, phone, address, note, total, paid, created_by, updated_by)
                        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(crypto.randomUUID(), channel, status, customerId, customer.name ?? '', customer.phone ?? '', customer.address ?? '', customer.note ?? '',
      total, paid, userId, userId);
  const id = Number(r.lastInsertRowid);
  db.prepare('UPDATE orders SET code = ? WHERE id = ?').run('DH' + String(id).padStart(6, '0'), id);
  const add = db.prepare('INSERT INTO order_items (order_id, product_id, name, sku, price, cost, qty) VALUES (?,?,?,?,?,?,?)');
  for (const l of lines) add.run(id, l.id, l.name, l.sku, l.price, l.cost, l.qty);
  return id;
}

// Dòng hàng của đơn, kèm tồn kho hiện tại (chỉ trang quản trị dùng cột stock).
export const itemsOf = (db, id) => db.prepare(`SELECT i.product_id, i.name, i.sku, i.price, i.qty, COALESCE(i.ordered_qty, i.qty) AS ordered_qty, p.stock, p.market_price
                                               FROM order_items i JOIN products p ON p.id = i.product_id WHERE i.order_id = ? ORDER BY i.id`).all(id);
