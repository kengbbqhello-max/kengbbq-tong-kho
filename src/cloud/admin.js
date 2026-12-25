// Web quản trị TỔNG KHO: chuyển từ server.js (Express + SQLite) sang Pages Functions + Postgres. Nghiệp vụ giữ nguyên.
import { registerDiffRoutes } from './branch-diff.js';
import { renderSVG } from 'uqr';
import { code128Svg } from './code128.js';
import { edgeCacheJson } from './pg.js';
import { createRouter } from './mini.js';
import { HttpError, int, dec, r3, str, norm, HASH_SQL } from './util.js';
import { moveStock, ensureLot, applyOrderStock, buildLines, insertOrder, itemsOf, setupAuth } from './core.js';
import { registerDeleteRoutes } from './delete.js';
import { registerExportRoutes } from './export.js';
import { registerStockReportRoutes } from './stock-report.js';
import { registerProductImportRoutes } from './product-import.js';
import { registerEditRoutes } from './edit-orders.js';
import { verifySsoWeb, ssoFail } from './sso.js';
import { khoSummary } from './summary.js';
import { signSession, markRevoked, cookieStr } from './session-cookie.js';

const ROLES = ['admin', 'kho', 'nhan_vien'];          // nhân sự nội bộ: chỉ những vai trò này vào được web quản trị
const ALL_ROLES = [...ROLES, 'khach'];
const isBoss = u => u.role === 'admin' || u.role === 'kho';                 // + tài khoản khách (đăng nhập ở web đặt hàng riêng)

// Trang quản trị: ai được mở. Chưa đăng nhập thì chuyển về trang đăng nhập.
export const PAGES = {
  '/ban-hang.html': ROLES,
  '/don-hang.html': ROLES,
  '/san-pham.html': ROLES,
  '/nhap-hang.html': ['admin', 'kho'],
  '/kho.html': ['admin', 'kho'],
  '/in-tem.html': ['admin', 'kho'],
  '/dashboard.html': ['admin'],
  '/nguoi-dung.html': ['admin'],
  '/qr-cua-hang.html': ROLES,
  '/xuat-du-lieu.html': ['admin', 'kho'],
  '/ton-kho.html': ['admin', 'kho'],
  '/nhap-file.html': ['admin', 'kho'],
  '/khach-hang.html': ROLES,
  '/nha-cung-cap.html': ['admin', 'kho'],
};
const HOME = { admin: '/dashboard', kho: '/san-pham', nhan_vien: '/ban-hang' };

// Luồng trạng thái đơn hợp lệ.
const NEXT = {
  cho_xac_nhan: ['da_xac_nhan', 'da_huy'],
  da_xac_nhan: ['dang_giao', 'da_giao', 'da_huy'],
  dang_giao: ['da_giao', 'da_huy'],
  hoan_thanh: ['da_huy'],
  da_huy: ['cho_xac_nhan'], // soạn hàng lại đơn khách đặt đã hủy (kho đã hoàn lúc hủy, xác nhận lại mới trừ)
};

// Ngày theo giờ Việt Nam (UTC+7), dạng chữ YYYY-MM-DD để so sánh và hiển thị.
const VN = 'Asia/Ho_Chi_Minh';
const DAY_RE = /^\d{4}-\d\d-\d\d$/;
const checkDay = (v, label) => {
  const s = str(v, label, { max: 10 });
  const d = new Date(s + 'T00:00:00Z');
  if (!DAY_RE.test(s) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) throw new HttpError(400, `${label} không hợp lệ (dạng YYYY-MM-DD)`);
  return s;
};
const vnDay = col => `to_char(${col} AT TIME ZONE '${VN}', 'YYYY-MM-DD')`;
const vnToday = days => `to_char((now() AT TIME ZONE '${VN}') - interval '${days} days', 'YYYY-MM-DD')`;

// Đơn tính công nợ: đã chốt giao (không tính đơn chờ xác nhận / đã hủy). Nợ mỗi đơn = tổng - đã trả (không âm).
const DEBT_ORDER = "status NOT IN ('cho_xac_nhan','da_huy')";
const debtOf = `CASE WHEN ${DEBT_ORDER} THEN GREATEST(total - paid, 0) ELSE 0 END`;
const custDebt = `(SELECT COALESCE(SUM(GREATEST(total - paid, 0)), 0) FROM orders WHERE customer_id = u.id AND ${DEBT_ORDER})`;
// has_login = 1: đã có mật khẩu đăng nhập web đặt hàng (mật khẩu '!' = chưa được cấp)
const hasLogin = "CASE WHEN u.password_hash LIKE '$2%' THEN 1 ELSE 0 END";
const supDebt = '(SELECT COALESCE(SUM(GREATEST(total - paid, 0)), 0) FROM stock_ins WHERE supplier_id = s.id)';
const userCols = 'id, username, full_name, role, phone, address, active, created_at';
const prodCols = 'id, sku, barcode, name, unit, price, cost, stock, low_stock, active, updated_at, category_id, sort_order, market_price';
const prodColsP = prodCols.split(', ').map(c => 'p.' + c).join(', ');

// ---------- công nợ, thanh toán, trả hàng (dùng chung cho khách và NCC) ----------
// source: cong_no (mặc định) | ban_quay | nhap_hang | hoan_tien. Mọi tiền vào/ra đều ghi ở đây để làm sổ dòng tiền.
const addPayment = (db, kind, { customerId = null, supplierId = null, orderId = null, stockInId = null, amount, note = '', userId, source = 'cong_no' }) =>
  amount > 0 ? db.run('INSERT INTO payments (kind, customer_id, supplier_id, order_id, stock_in_id, amount, note, user_id, source) VALUES (?,?,?,?,?,?,?,?,?)',
    kind, customerId, supplierId, orderId, stockInId, amount, note, userId, source) : null;

// Trả nợ cho danh sách chứng từ (đơn bán: kind thu, đơn nhập: kind chi), cũ trước mới sau. amount trống = trả hết.
async function payDebt(db, kind, docs, amount, { note = '', userId }) {
  const table = kind === 'thu' ? 'orders' : 'stock_ins';
  const debt = docs.reduce((s, d) => s + Math.max(d.total - d.paid, 0), 0);
  if (!debt) throw new HttpError(400, 'Không còn công nợ để thanh toán');
  let rest = amount === undefined || amount === null || amount === '' ? debt : int(amount, 'Số tiền', 1, 1e12);
  if (rest > debt) throw new HttpError(400, `Số tiền lớn hơn công nợ (${debt.toLocaleString('vi-VN')} ₫)`);
  for (const d of docs) {
    const n = Math.min(rest, Math.max(d.total - d.paid, 0)); if (!n) continue;
    await db.run(`UPDATE ${table} SET paid = GREATEST(paid, 0) + ? WHERE id = ?`, n, d.id);
    await addPayment(db, kind, kind === 'thu' ? { customerId: d.customer_id, orderId: d.id, amount: n, note, userId } : { supplierId: d.supplier_id, stockInId: d.id, amount: n, note, userId });
    rest -= n;
  }
}

// Kiểm tra dòng trả hàng: [{product_id, qty}] so với các dòng của chứng từ (rows có id, product_id, qty, price).
async function returnLines(db, items, rows) {
  if (!Array.isArray(items)) throw new HttpError(400, 'Chọn sản phẩm cần trả');
  const wanted = items.filter(i => Number(i.qty) > 0).map(i => ({
    productId: int(i.product_id, 'Sản phẩm', 1),
    qty: dec(i.qty, 'Số lượng trả', 0.1, 1e6),
  }));
  if (!wanted.length) throw new HttpError(400, 'Nhập số lượng trả cho ít nhất 1 sản phẩm');
  const nameMap = new Map((await db.all('SELECT id, name FROM products WHERE id = ANY(?::int[])', wanted.map(w => w.productId))).map(p => [p.id, p.name]));
  const lines = [];
  for (const { productId, qty } of wanted) {
    const row = rows.find(r => r.product_id === productId);
    if (!row) throw new HttpError(400, 'Sản phẩm không có trong chứng từ');
    const name = nameMap.get(productId) || '';
    if (qty > row.qty) throw new HttpError(400, `Chỉ trả được tối đa ${row.qty} ${name}`);
    lines.push({ product_id: productId, qty, price: row.price, row, name });
  }
  return lines;
}

// Sau khi trả hàng: phần đã thanh toán vượt tổng mới được hoàn lại (paid > total ở đơn quầy là tiền khách đưa, có tiền thối).
const afterReturn = (paid, oldTotal, newTotal) => {
  const eff = Math.min(Math.max(paid, 0), oldTotal), refund = Math.max(0, eff - newTotal);
  return { refund, paid: eff - refund };
};
const insertReturn = (db, kind, { orderId = null, stockInId = null, customerId = null, supplierId = null, value, refund, lines, note, userId }) =>
  db.run('INSERT INTO returns (kind, order_id, stock_in_id, customer_id, supplier_id, value, refund, items, note, user_id) VALUES (?,?,?,?,?,?,?,?,?,?)',
    kind, orderId, stockInId, customerId, supplierId, value, refund,
    JSON.stringify(lines.map(l => ({ product_id: l.product_id, name: l.name, qty: l.qty, price: l.price }))), str(note, 'lý do', { max: 300 }), userId);

// ---------- khách hàng ----------
async function getCustomer(db, id) {
  const c = await db.get(`SELECT u.id, u.username, u.full_name, u.phone, u.address, u.active, u.created_at, u.kk_branch_id, ${custDebt} AS debt, ${hasLogin} AS has_login
                          FROM users u WHERE u.id = ? AND u.role = 'khach'`, id);
  if (!c) throw new HttpError(404, 'Không tìm thấy khách hàng');
  return c;
}
const custInput = b => ({ full_name: str(b.full_name, 'tên khách hàng', { required: true, max: 100 }),
  phone: str(b.phone, 'số điện thoại', { max: 20 }), address: str(b.address, 'địa chỉ', { max: 300 }) });

// ---------- nhà cung cấp ----------
async function getSupplier(db, id) {
  const s = await db.get(`SELECT s.*, ${supDebt} AS debt FROM suppliers s WHERE s.id = ?`, id);
  if (!s) throw new HttpError(404, 'Không tìm thấy nhà cung cấp');
  return s;
}
const supInput = b => ({ name: str(b.name, 'tên nhà cung cấp', { required: true, max: 200 }), phone: str(b.phone, 'số điện thoại', { max: 20 }),
  address: str(b.address, 'địa chỉ', { max: 300 }), note: str(b.note, 'ghi chú', { max: 500 }), active: b.active === undefined ? 1 : (b.active ? 1 : 0) });

// ---------- sản phẩm ----------
async function productInput(db, b, old = {}, ctx = null) {
  const pick = (k, fn) => (b[k] !== undefined ? fn(b[k]) : old[k]);
  const p = {
    sku: pick('sku', v => str(v, 'SKU', { required: true, max: 64 })),
    barcode: pick('barcode', v => str(v, 'mã vạch', { max: 64 }) || null) ?? null,
    name: pick('name', v => str(v, 'tên sản phẩm', { required: true, max: 200 })),
    unit: pick('unit', v => str(v, 'đơn vị', { max: 20 }) || 'cái') ?? 'cái',
    price: pick('price', v => int(v, 'Giá bán')),
    cost: pick('cost', v => int(v, 'Giá vốn')) ?? 0,
    low_stock: pick('low_stock', v => dec(v, 'Tồn tối thiểu', 0, 1e6)),
    active: pick('active', v => (v ? 1 : 0)) ?? 1,
    category_id: pick('category_id', v => (v === null || v === '' ? null : int(v, 'Phân loại', 1))) ?? null,
    market_price: pick('market_price', v => (v ? 1 : 0)) ?? 0,
  };
  if (p.category_id && (ctx ? !ctx.catIds.has(p.category_id) : !(await db.get('SELECT 1 AS x FROM categories WHERE id = ?', p.category_id)))) throw new HttpError(400, 'Phân loại không tồn tại');
  if (!p.sku || !p.name || p.price === undefined) throw new HttpError(400, 'Cần có SKU, tên và giá bán');
  if (p.low_stock === undefined) throw new HttpError(400, 'Vui lòng nhập tồn tối thiểu (min) để hệ thống cảnh báo hết hàng');
  const selfId = old.id ?? 0;
  for (const [val, label] of [[p.sku, 'SKU'], [p.barcode, 'Mã vạch']]) {
    if (!val) continue;
    let dup;
    if (ctx) {
      const owner = ctx.prodKeys.get(val);
      dup = (owner !== undefined && owner !== selfId) || ctx.lotSkus.has(val);
    } else {
      dup = await db.get('SELECT id FROM products WHERE (sku = ? OR barcode = ?) AND id <> ?', val, val, selfId)
        || await db.get('SELECT id FROM product_lots WHERE lot_sku = ?', val);
    }
    if (dup) throw new HttpError(409, `${label} "${val}" đã được dùng cho sản phẩm hoặc lô hàng khác`);
  }
  return p;
}

// ---------- kho ----------
// Nhật ký sửa đơn (mới nhất trước): ai sửa, lúc nào, lý do, trước và sau.
const editsOf = (db, kind, id) => db.all('SELECT e.id, e.reason, e.before, e.after, e.created_at, u.full_name AS user_name FROM edit_log e LEFT JOIN users u ON u.id = e.user_id WHERE e.kind = ? AND e.ref_id = ? ORDER BY e.id DESC', kind, id)
  .then(rows => rows.map(e => { for (const k of ['before', 'after']) if (typeof e[k] === 'string') e[k] = JSON.parse(e[k]); return e; })); // dòng cũ trên web thật lưu dạng chuỗi
async function getStockIn(db, id) {
  const [s, items, returns, edits] = await Promise.all([
    db.get('SELECT s.*, u.full_name AS user_name FROM stock_ins s LEFT JOIN users u ON u.id = s.user_id WHERE s.id = ?', id),
    db.all(`SELECT i.product_id, p.name, p.sku, p.unit, i.qty, i.cost, l.lot_sku FROM stock_in_items i
            JOIN products p ON p.id = i.product_id LEFT JOIN product_lots l ON l.id = i.lot_id WHERE i.stock_in_id = ? ORDER BY i.id`, id),
    db.all('SELECT * FROM returns WHERE stock_in_id = ? ORDER BY id', id),
    editsOf(db, 'don_nhap', id),
  ]);
  if (!s) throw new HttpError(404, 'Không tìm thấy đơn nhập');
  return Object.assign(s, { items, returns, edits });
}

// ---------- đơn hàng ----------
async function getOrder(db, id) {
  const [o, items, returns, edits] = await Promise.all([
    db.get('SELECT o.*, u.full_name AS updated_by_name FROM orders o LEFT JOIN users u ON u.id = o.updated_by WHERE o.id = ?', id),
    itemsOf(db, id),
    db.all('SELECT * FROM returns WHERE order_id = ? ORDER BY id', id),
    editsOf(db, 'don_xuat', id),
  ]);
  if (!o) throw new HttpError(404, 'Không tìm thấy đơn hàng');
  Object.assign(o, { items, returns, edits });
  delete o.token;
  return o;
}

export function createAdminApp(env = {}) {
  const app = createRouter();
  const shopUrl = () => (env.SHOP_URL || '').replace(/\/$/, '');
  const sessionSecret = env.SESSION_SECRET || env.SYNC_SECRET || '';
  const baseNeed = setupAuth(app, {
    cookie: 'sid', roles: ROLES, rememberDays: 7, home: role => HOME[role],
    sessionSecret, scope: 'order_admin',
    wrongAppMessage: () => `Tài khoản khách hàng đăng nhập ở web đặt hàng: ${shopUrl()}`,
  });
  // Quản lý kho được mọi việc như admin (kể cả xóa), trừ Dashboard và trang Tài khoản (adminOnly).
  const need = (...r) => baseNeed(...(r.includes('admin') ? [...r, 'kho'] : r)), adminOnly = baseNeed('admin');
  const needAny = need(...ROLES);
  // KẺNG BBQ TỔNG: đăng nhập một lần bằng mã 30 giây ký SYNC_SECRET (xem sso.js); không có tên tài khoản trong mã thì vào bằng tài khoản admin.
  app.get('/sso', async (req, res) => {
    try {
      const p = await verifySsoWeb(req.query.code, env.SYNC_SECRET, 'kho'), { db } = req;
      const token = [...crypto.getRandomValues(new Uint8Array(32))].map(x => x.toString(16).padStart(2, '0')).join('');
      const wantsHtml = (req.raw?.headers.get('accept') || '').includes('text/html') && typeof req.assets === 'function';
      const preAsset = wantsHtml && !p.a ? Promise.resolve().then(() => req.assets(new Request(new URL('/dashboard', req.raw.url)))).catch(() => null) : null;
      const u = p.a
        ? await db.get("WITH u AS (SELECT id, username, full_name, role FROM users WHERE username = ? AND role IN ('admin','kho','nhan_vien') AND active = 1), ins AS (INSERT INTO sessions (token, user_id, expires_at) SELECT ?, u.id, now() + make_interval(days => 7) FROM u RETURNING user_id) SELECT u.id, u.username, u.full_name, u.role FROM u JOIN ins ON ins.user_id = u.id", p.a, token)
        : await db.get("WITH u AS (SELECT id, username, full_name, role FROM users WHERE role = 'admin' AND active = 1 ORDER BY (username = 'admin') DESC, id LIMIT 1), ins AS (INSERT INTO sessions (token, user_id, expires_at) SELECT ?, u.id, now() + make_interval(days => 7) FROM u RETURNING user_id) SELECT u.id, u.username, u.full_name, u.role FROM u JOIN ins ON ins.user_id = u.id", token);
      if (!u) throw Object.assign(new Error('Chưa có tài khoản admin'), { status: 403 });
      const target = HOME[u.role];
      res.setHeader('Set-Cookie', `sid=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${7 * 86400}${req.secure ? '; Secure' : ''}`);
      if (sessionSecret) {
        const sv = await signSession(sessionSecret, 'order_admin', token, { id: u.id, username: u.username, full_name: u.full_name, role: u.role }, 180);
        if (sv) res.setHeader('Set-Cookie', cookieStr('sc_sid', sv, { maxAge: 180, secure: req.secure }));
      }
      res.set('Cache-Control', 'no-store');
      if (wantsHtml) {
        try {
          const assetRes = preAsset && target === '/dashboard' ? await preAsset : await req.assets(new Request(new URL(target, req.raw.url)));
          if (assetRes?.ok && (assetRes.headers.get('content-type') || '').includes('text/html')) {
            const html = await assetRes.text();
            if (html.includes('</head>')) {
              const safeJson = v => JSON.stringify(v).replace(/[<>&\u2028\u2029]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
              const mePayload = { user: { id: u.id, username: u.username, full_name: u.full_name, role: u.role }, home: target };
              const boot = `<script>history.replaceState(null,"",${safeJson(target)});try{sessionStorage.setItem("me:v1",JSON.stringify(Object.assign(${safeJson(mePayload)},{_ssoAt:Date.now()})));}catch{}</script>`;
              res.set('Referrer-Policy', 'no-referrer');
              return res.status(200).type('text/html; charset=utf-8').send(html.replace('</head>', boot + '</head>'));
            }
          }
        } catch {}
      }
      res.redirect(target);
    } catch (e) { res.status(e.status || 500).type('text/html; charset=utf-8').send(ssoFail(e.status ? e.message : 'Lỗi hệ thống')); }
  });
  // Dashboard Tổng (KẺNG BBQ TỔNG) đọc số liệu tổng hợp, chỉ đọc, bằng khóa bí mật SYNC_SECRET. Edge Cache 30s (bỏ qua khi ?fresh=1).
  app.get('/internal/summary', async (req, res) => {
    if (!env.SYNC_SECRET) throw new HttpError(503, 'Chưa cài khóa bí mật SYNC_SECRET cho Kho Tổng');
    const a = String(req.headers['x-sync-secret'] || ''), b = env.SYNC_SECRET; let diff = a.length ^ b.length; for (let i = 0; i < b.length; i++) diff |= (a.charCodeAt(i) || 0) ^ b.charCodeAt(i);
    if (diff) throw new HttpError(403, 'Khóa bí mật không đúng');
    const days = Math.min(Math.max(Number(req.query.days) || 7, 1), 3660), fresh = req.query.fresh === '1';
    const out = await edgeCacheJson(req.raw, req.waitUntil, `kho:sum:${days}`, 300, () => khoSummary(req.db, days), { bypass: fresh, swrSec: 30 });
    res.json(out);
  });
  // Đẩy toàn bộ sản phẩm + phân loại sang KIỂM KHO CN (một chiều, bằng SYNC_SECRET). Chỉ admin bấm; KIỂM KHO CN thêm mới hoặc cập nhật theo mã hàng.
  app.post('/api/kiemkho/dong-bo', need('admin'), async (req, res) => {
    const { db } = req, base = String(env.KIEMKHO_URL || '').replace(/\/$/, '');
    if (!env.SYNC_SECRET || !base) throw new HttpError(503, 'Chưa cài khóa bí mật SYNC_SECRET hoặc địa chỉ KIỂM KHO CN nên chưa đồng bộ được');
    const cats = await db.all('SELECT name, sort_order FROM categories ORDER BY sort_order, id'), order = new Map(cats.map((c, i) => [c.name, i]));
    const prods = await db.all('SELECT p.sku, p.barcode, p.name, p.unit, p.price, p.active, p.sort_order, p.market_price, c.name AS category FROM products p LEFT JOIN categories c ON c.id = p.category_id ORDER BY COALESCE(c.sort_order, 9999), c.id, p.sort_order, p.id');
    const payload = { categories: cats.map(c => ({ name: c.name, sort_order: order.get(c.name) })), products: prods.map(p => ({ code: p.sku, name: p.name, unit: p.unit, price: p.price, active: !!p.active, category: p.category || '', sort_order: p.sort_order, barcode: p.barcode || '', market_price: !!p.market_price })) };
    let r; try { r = await fetch(base + '/internal/products', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Sync-Secret': env.SYNC_SECRET }, body: JSON.stringify(payload), signal: AbortSignal.timeout(25000) }); }
    catch { throw new HttpError(502, 'Không kết nối được tới KIỂM KHO CN. Hãy thử lại sau.'); }
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new HttpError(502, 'KIỂM KHO CN từ chối: ' + (d.error || r.status));
    res.json({ ok: true, count: payload.products.length, categories: payload.categories.length });
  });
  registerProductImportRoutes(app, need, productInput); // nhập / cập nhật sản phẩm từ file
  registerEditRoutes(app, need, { getStockIn, getOrder, addPayment });
  registerDiffRoutes(app, need, { env, itemsOf, addPayment }); // phiếu giao cho chi nhánh + báo lệch số lượng
  registerStockReportRoutes(app, need); // báo cáo tổng tồn kho (admin, kho)
  registerExportRoutes(app, need); // xuất dữ liệu phân tích (admin)
  registerDeleteRoutes(app, need, adminOnly); // xóa từng cái / hàng loạt; tài khoản, dọn dữ liệu, sao lưu, nhật ký chỉ admin

  // ---------- khách hàng (công nợ, lịch sử mua) ----------
  app.get('/api/customers', need('admin', 'nhan_vien'), async (req, res) => {
    const q = norm(str(req.query.q, 'từ khóa', { max: 100 }));
    const rows = await req.db.all(`SELECT u.id, u.username, u.full_name, u.phone, u.address, u.active,
                              COALESCE(o.debt, 0) AS debt, ${hasLogin} AS has_login,
                              COALESCE(o.orders, 0) AS orders, o.last_order
                              FROM users u
                              LEFT JOIN (
                                SELECT customer_id,
                                  COALESCE(SUM(GREATEST(total - paid, 0)) FILTER (WHERE ${DEBT_ORDER}), 0) AS debt,
                                  COUNT(*) FILTER (WHERE status <> 'da_huy') AS orders,
                                  MAX(created_at) AS last_order
                                FROM orders WHERE customer_id IS NOT NULL GROUP BY customer_id
                              ) o ON o.customer_id = u.id
                              WHERE u.role = 'khach' ORDER BY debt DESC, u.full_name`);
    res.json(q ? rows.filter(c => norm(`${c.full_name} ${c.phone} ${c.username}`).includes(q)) : rows);
  });
  // Khách tạo ở đây mặc định CHƯA có mật khẩu (password_hash '!'), chưa đăng nhập web đặt hàng được.
  // Admin điền thêm mật khẩu (≥6 ký tự) lúc tạo, hoặc đặt sau bằng POST /api/customers/:id/password. Tên đăng nhập = mã KH.
  app.post('/api/customers', need('admin', 'nhan_vien'), async (req, res) => {
    const c = custInput(req.body ?? {});
    const pw = str(req.body?.password, 'mật khẩu', { max: 100 });
    if (pw && !isBoss(req.user)) throw new HttpError(403, 'Chỉ admin / quản lý kho được đặt mật khẩu đăng nhập cho khách');
    if (pw && pw.length < 6) throw new HttpError(400, 'Mật khẩu tối thiểu 6 ký tự');
    const id = await req.db.tx(async t => {
      const id = pw
        ? await t.insert(`INSERT INTO users (username, password_hash, full_name, role, phone, address) VALUES (?, ${HASH_SQL}, ?, 'khach', ?, ?)`, 'tmp-' + crypto.randomUUID(), pw, c.full_name, c.phone, c.address)
        : await t.insert("INSERT INTO users (username, password_hash, full_name, role, phone, address) VALUES (?, '!', ?, 'khach', ?, ?)", 'tmp-' + crypto.randomUUID(), c.full_name, c.phone, c.address);
      await t.run('UPDATE users SET username = ? WHERE id = ?', 'kh' + String(id).padStart(5, '0'), id);
      return id;
    });
    res.status(201).json(await getCustomer(req.db, id));
  });
  // Admin đặt / đổi mật khẩu để khách đăng nhập web đặt hàng (các phiên đăng nhập cũ của khách bị hủy).
  app.post('/api/customers/:id/password', need('admin'), async (req, res) => {
    const { db } = req, c = await getCustomer(db, int(req.params.id, 'id', 1));
    const pw = str(req.body?.password, 'mật khẩu', { required: true, max: 100 });
    if (pw.length < 6) throw new HttpError(400, 'Mật khẩu tối thiểu 6 ký tự');
    await db.tx(async t => {
      await t.run(`UPDATE users SET password_hash = ${HASH_SQL} WHERE id = ?`, pw, c.id);
      await t.run('DELETE FROM sessions WHERE user_id = ?', c.id);
    });
    markRevoked('order_shop', c.id);
    res.json(await getCustomer(db, c.id));
  });
  app.patch('/api/customers/:id', need('admin', 'nhan_vien'), async (req, res) => {
    const { db } = req, id = (await getCustomer(db, int(req.params.id, 'id', 1))).id, c = custInput(req.body ?? {});
    await db.run('UPDATE users SET full_name = ?, phone = ?, address = ? WHERE id = ?', c.full_name, c.phone, c.address, id);
    if (isBoss(req.user) && req.body && 'kk_branch_id' in req.body) // chi nhánh số mấy bên KIỂM KHO CN (trống = không in QR)
      await db.run('UPDATE users SET kk_branch_id = ? WHERE id = ?', req.body.kk_branch_id === '' || req.body.kk_branch_id == null ? null : int(req.body.kk_branch_id, 'chi nhánh KIỂM KHO', 1), id);
    res.json(await getCustomer(db, id));
  });
  app.get('/api/customers/:id', need('admin', 'nhan_vien'), async (req, res) => {
    const { db } = req, cid = int(req.params.id, 'id', 1);
    const [c, orders, returns, payments] = await Promise.all([
      getCustomer(db, cid),
      db.all(`SELECT id, code, channel, status, total, paid, ${debtOf} AS debt, created_at FROM orders WHERE customer_id = ? ORDER BY id DESC LIMIT 300`, cid),
      db.all('SELECT r.*, o.code AS order_code FROM returns r LEFT JOIN orders o ON o.id = r.order_id WHERE r.customer_id = ? ORDER BY r.id DESC', cid),
      db.all(`SELECT p.*, o.code AS order_code, u.full_name AS user_name FROM payments p LEFT JOIN orders o ON o.id = p.order_id LEFT JOIN users u ON u.id = p.user_id WHERE p.customer_id = ? AND p.source = 'cong_no' ORDER BY p.id DESC`, cid),
    ]);
    res.json({ ...c, orders, returns, payments });
  });
  app.post('/api/customers/:id/payments', need('admin', 'nhan_vien'), async (req, res) => {
    const { db } = req, c = await getCustomer(db, int(req.params.id, 'id', 1));
    await db.tx(async t => payDebt(t, 'thu',
      await t.all(`SELECT id, customer_id, total, paid FROM orders WHERE customer_id = ? AND ${DEBT_ORDER} AND total > paid ORDER BY id FOR UPDATE`, c.id),
      req.body?.amount, { note: str(req.body?.note, 'ghi chú', { max: 300 }), userId: req.user.id }));
    res.json(await getCustomer(db, c.id));
  });

  // ---------- nhà cung cấp ----------
  app.get('/api/suppliers', need('admin', 'kho'), async (req, res) => {
    const q = norm(str(req.query.q, 'từ khóa', { max: 100 }));
    const rows = await req.db.all(`SELECT s.*, COALESCE(si.debt, 0) AS debt, COALESCE(si.purchases, 0) AS purchases, si.last_purchase
                              FROM suppliers s
                              LEFT JOIN (
                                SELECT supplier_id, COALESCE(SUM(GREATEST(total - paid, 0)), 0) AS debt, COUNT(*) AS purchases, MAX(created_at) AS last_purchase
                                FROM stock_ins WHERE supplier_id IS NOT NULL GROUP BY supplier_id
                              ) si ON si.supplier_id = s.id
                              ORDER BY s.active DESC, debt DESC, s.name`);
    res.json(q ? rows.filter(r => norm(`${r.name} ${r.phone}`).includes(q)) : rows);
  });
  app.post('/api/suppliers', need('admin', 'kho'), async (req, res) => {
    const v = supInput(req.body ?? {});
    const id = await req.db.insert('INSERT INTO suppliers (name, phone, address, note, active) VALUES (?,?,?,?,?)', v.name, v.phone, v.address, v.note, v.active);
    res.status(201).json(await getSupplier(req.db, id));
  });
  app.patch('/api/suppliers/:id', need('admin', 'kho'), async (req, res) => {
    const { db } = req, id = (await getSupplier(db, int(req.params.id, 'id', 1))).id, v = supInput(req.body ?? {});
    await db.run('UPDATE suppliers SET name = ?, phone = ?, address = ?, note = ?, active = ? WHERE id = ?', v.name, v.phone, v.address, v.note, v.active, id);
    res.json(await getSupplier(db, id));
  });
  app.get('/api/suppliers/:id', need('admin', 'kho'), async (req, res) => {
    const { db } = req, sid = int(req.params.id, 'id', 1);
    const [s, purchases, returns, payments] = await Promise.all([
      getSupplier(db, sid),
      db.all(`SELECT id, code, total, ship_fee, paid, GREATEST(total - paid, 0) AS debt, created_at,
        (SELECT SUM(qty) FROM stock_in_items WHERE stock_in_id = stock_ins.id) AS item_count
        FROM stock_ins WHERE supplier_id = ? ORDER BY id DESC LIMIT 300`, sid),
      db.all('SELECT r.*, si.code AS stock_in_code FROM returns r LEFT JOIN stock_ins si ON si.id = r.stock_in_id WHERE r.supplier_id = ? ORDER BY r.id DESC', sid),
      db.all(`SELECT p.*, si.code AS stock_in_code, u.full_name AS user_name FROM payments p LEFT JOIN stock_ins si ON si.id = p.stock_in_id
        LEFT JOIN users u ON u.id = p.user_id WHERE p.supplier_id = ? AND p.source = 'cong_no' ORDER BY p.id DESC`, sid),
    ]);
    res.json({ ...s, purchases, returns, payments });
  });
  app.post('/api/suppliers/:id/payments', need('admin', 'kho'), async (req, res) => {
    const { db } = req, s = await getSupplier(db, int(req.params.id, 'id', 1));
    await db.tx(async t => payDebt(t, 'chi',
      await t.all('SELECT id, supplier_id, total, paid FROM stock_ins WHERE supplier_id = ? AND total > paid ORDER BY id FOR UPDATE', s.id),
      req.body?.amount, { note: str(req.body?.note, 'ghi chú', { max: 300 }), userId: req.user.id }));
    res.json(await getSupplier(db, s.id));
  });

  // ---------- người dùng (admin) ----------
  app.get('/api/users', adminOnly, async (req, res) => res.json(await req.db.all(`SELECT ${userCols}, CASE WHEN password_hash LIKE '$2%' THEN 1 ELSE 0 END AS has_login FROM users ORDER BY role = 'khach', id`)));

  app.post('/api/users', adminOnly, async (req, res) => {
    const { db } = req, b = req.body ?? {};
    const username = str(b.username, 'tên đăng nhập', { required: true, max: 50 });
    if (!/^[a-zA-Z0-9_.]+$/.test(username)) throw new HttpError(400, 'Tên đăng nhập chỉ gồm chữ không dấu, số, dấu chấm, gạch dưới');
    const pw = str(b.password, 'mật khẩu', { required: true, max: 100 });
    if (pw.length < 6) throw new HttpError(400, 'Mật khẩu tối thiểu 6 ký tự');
    if (!ALL_ROLES.includes(b.role)) throw new HttpError(400, 'Vai trò không hợp lệ');
    if (await db.get('SELECT 1 AS x FROM users WHERE username = ?', username)) throw new HttpError(409, 'Tên đăng nhập đã tồn tại');
    const id = await db.insert(`INSERT INTO users (username, password_hash, full_name, role, phone, address) VALUES (?, ${HASH_SQL}, ?,?,?,?)`,
      username, pw, str(b.full_name, 'họ tên', { required: true, max: 100 }), b.role, str(b.phone, 'số điện thoại', { max: 20 }), str(b.address, 'địa chỉ', { max: 300 }));
    res.status(201).json(await db.get(`SELECT ${userCols} FROM users WHERE id = ?`, id));
  });

  app.patch('/api/users/:id', adminOnly, async (req, res) => {
    const { db } = req, id = int(req.params.id, 'id', 1), b = req.body ?? {};
    const u = await db.get('SELECT * FROM users WHERE id = ?', id);
    if (!u) throw new HttpError(404, 'Không tìm thấy người dùng');
    if (id === req.user.id && ((b.role && b.role !== 'admin') || b.active === false || b.active === 0))
      throw new HttpError(400, 'Không thể tự hạ quyền hoặc tự khóa tài khoản của mình');
    if (b.role !== undefined && !ALL_ROLES.includes(b.role)) throw new HttpError(400, 'Vai trò không hợp lệ');
    const full_name = b.full_name !== undefined ? str(b.full_name, 'họ tên', { required: true, max: 100 }) : u.full_name;
    const phone = b.phone !== undefined ? str(b.phone, 'số điện thoại', { max: 20 }) : u.phone;
    const address = b.address !== undefined ? str(b.address, 'địa chỉ', { max: 300 }) : u.address;
    const active = b.active !== undefined ? (b.active ? 1 : 0) : u.active;
    let pw = null;
    if (b.password) {
      pw = str(b.password, 'mật khẩu', { max: 100 });
      if (pw.length < 6) throw new HttpError(400, 'Mật khẩu tối thiểu 6 ký tự');
    }
    await db.tx(async t => {
      await t.run('UPDATE users SET full_name = ?, role = ?, active = ?, phone = ?, address = ? WHERE id = ?', full_name, b.role ?? u.role, active, phone, address, id);
      if (pw) await t.run(`UPDATE users SET password_hash = ${HASH_SQL} WHERE id = ?`, pw, id);
      if (!active || b.password || (b.role && b.role !== u.role)) await t.run('DELETE FROM sessions WHERE user_id = ?', id);
    });
    markRevoked('order_admin', id);
    markRevoked('order_shop', id);
    res.json(await db.get(`SELECT ${userCols} FROM users WHERE id = ?`, id));
  });

  // ---------- phân loại sản phẩm ----------
  app.get('/api/categories', needAny, async (req, res) =>
    res.json(await req.db.all(`SELECT c.id, c.name, c.sort_order, COALESCE(p.n, 0) AS n
      FROM categories c LEFT JOIN (SELECT category_id, COUNT(*) AS n FROM products WHERE category_id IS NOT NULL GROUP BY category_id) p ON p.category_id = c.id
      ORDER BY c.sort_order, c.name`)));
  // Sắp xếp lại: 1 câu UPDATE unnest duy nhất thay vì N câu tuần tự.
  const reorder = table => async (req, res) => {
    const ids = req.body?.ids;
    if (!Array.isArray(ids) || !ids.length || ids.length > 2000) throw new HttpError(400, 'Danh sách sắp xếp không hợp lệ');
    const clean = ids.map(id => int(id, 'id', 1));
    const ords = clean.map((_, i) => i);
    await req.db.run(`UPDATE ${table} t SET sort_order = u.ord FROM unnest(?::int[], ?::int[]) AS u(id, ord) WHERE t.id = u.id`, clean, ords);
    res.json({ ok: true });
  };
  app.post('/api/categories/reorder', need('admin', 'kho'), reorder('categories'));
  app.post('/api/products/reorder', need('admin', 'kho'), reorder('products'));
  const catName = b => str(b?.name, 'tên phân loại', { required: true, max: 100 });
  app.post('/api/categories', need('admin', 'kho'), async (req, res) => {
    const { db } = req, name = catName(req.body);
    if (await db.get('SELECT 1 AS x FROM categories WHERE name = ?', name)) throw new HttpError(409, `Phân loại "${name}" đã có`);
    res.status(201).json(await db.get('SELECT * FROM categories WHERE id = ?', await db.insert('INSERT INTO categories (name) VALUES (?)', name)));
  });
  app.patch('/api/categories/:id', need('admin', 'kho'), async (req, res) => {
    const { db } = req, id = int(req.params.id, 'id', 1), name = catName(req.body);
    if (await db.get('SELECT 1 AS x FROM categories WHERE name = ? AND id <> ?', name, id)) throw new HttpError(409, `Phân loại "${name}" đã có`);
    if (!(await db.run('UPDATE categories SET name = ? WHERE id = ?', name, id)).changes) throw new HttpError(404, 'Không tìm thấy phân loại');
    res.json({ id, name });
  });
  app.delete('/api/categories/:id', need('admin', 'kho'), async (req, res) => {
    await req.db.run('DELETE FROM categories WHERE id = ?', int(req.params.id, 'id', 1)); // sản phẩm thuộc phân loại này về "Chưa phân loại"
    res.json({ ok: true });
  });

  // ---------- sản phẩm ----------
  app.get('/api/products', needAny, async (req, res) => {
    const q = norm(str(req.query.q, 'từ khóa', { max: 100 }));
    const onlyActive = req.query.all === '1' ? '' : 'AND p.active = 1';
    const onlyLow = req.query.low === '1' ? 'AND p.stock <= p.low_stock' : '';
    const cat = req.query.category === '0' ? 'AND p.category_id IS NULL' : req.query.category ? `AND p.category_id = ${int(req.query.category, 'Phân loại', 1)}` : '';
    // Lọc bằng JS để tìm không dấu / không phân biệt hoa thường tiếng Việt.
    // shortcut: đọc hết sản phẩm mỗi lần tìm, ổn tới vài chục nghìn mã; nhiều hơn thì thêm cột tên không dấu có index.
    // Theo thứ tự phân loại, rồi thứ tự sản phẩm trong phân loại (Chưa phân loại xếp cuối).
    const rows = await req.db.all(`SELECT ${prodColsP} FROM products p LEFT JOIN categories c ON c.id = p.category_id
                                   WHERE TRUE ${onlyActive} ${onlyLow} ${cat}
                                   ORDER BY c.id IS NULL, c.sort_order, c.name, p.sort_order, p.name`);
    res.json((q ? rows.filter(p => norm(`${p.name} ${p.sku} ${p.barcode ?? ''}`).includes(q)) : rows).slice(0, 5000));
  });

  // Tìm 1 sản phẩm theo mã quét: mã vạch, SKU, hoặc SKU lô in trên tem (SKU-YYMMDD) — gom 1 câu CTE duy nhất.
  app.get('/api/products/lookup/:code', needAny, async (req, res) => {
    const { db } = req, code = str(req.params.code, 'mã', { required: true, max: 64 });
    const row = await db.get(`WITH direct AS (
        SELECT ${prodCols}, 0 AS prio FROM products WHERE (barcode = ? OR sku = ?) AND active = 1
      ),
      by_lot AS (
        SELECT ${prodColsP}, 1 AS prio FROM product_lots l JOIN products p ON p.id = l.product_id WHERE l.lot_sku = ? AND p.active = 1
      ),
      picked AS (
        SELECT * FROM direct UNION ALL SELECT * FROM by_lot ORDER BY prio LIMIT 1
      ),
      lot AS (
        SELECT l.id, l.lot_sku, l.received_date, l.qty_left FROM product_lots l JOIN picked p ON p.id = l.product_id WHERE l.lot_sku = ? LIMIT 1
      ),
      older AS (
        SELECT o.id, o.lot_sku, o.received_date, o.qty_left FROM product_lots o JOIN lot l ON TRUE JOIN picked p ON o.product_id = p.id
        WHERE o.qty_left > 0 AND (o.received_date < l.received_date OR (o.received_date = l.received_date AND o.id < l.id))
        ORDER BY o.received_date, o.id
      )
      SELECT p.id, p.sku, p.barcode, p.name, p.unit, p.price, p.cost, p.stock, p.low_stock, p.active, p.updated_at, p.category_id, p.sort_order, p.market_price,
        (SELECT row_to_json(lot) FROM lot) AS lot,
        COALESCE((SELECT json_agg(row_to_json(older)) FROM older), '[]'::json) AS older_lots
      FROM picked p`, code, code, code, code);
    if (!row) throw new HttpError(404, `Không tìm thấy sản phẩm có mã "${code}"`);
    const { lot, older_lots, ...p } = row;
    if (lot) {
      p.lot = { ...lot, qty_left: Number(lot.qty_left) };
      p.older_lots = (older_lots || []).map(o => ({ ...o, qty_left: Number(o.qty_left) }));
    }
    res.json(p);
  });

  app.get('/api/products/:id/lots', need('admin', 'kho'), async (req, res) =>
    res.json(await req.db.all('SELECT id, lot_sku, received_date, qty_received, qty_left FROM product_lots WHERE product_id = ? ORDER BY received_date DESC LIMIT 60',
      int(req.params.id, 'id', 1))));

  // Cảnh báo hết hàng: sản phẩm đang bán có tồn ≤ tồn tối thiểu.
  app.get('/api/stock-alerts', needAny, async (req, res) =>
    res.json(await req.db.all('SELECT id, sku, name, unit, stock, low_stock FROM products WHERE active = 1 AND stock <= low_stock ORDER BY stock, name')));

  app.post('/api/products', need('admin', 'kho'), async (req, res) => {
    const { db } = req, p = await productInput(db, req.body ?? {});
    const id = await db.insert('INSERT INTO products (sku, barcode, name, unit, price, cost, low_stock, active, category_id, market_price) VALUES (?,?,?,?,?,?,?,?,?,?)',
      p.sku, p.barcode, p.name, p.unit, p.price, p.cost, p.low_stock, p.active, p.category_id, p.market_price);
    res.status(201).json(await db.get(`SELECT ${prodCols} FROM products WHERE id = ?`, id));
  });

  app.patch('/api/products/:id', need('admin', 'kho'), async (req, res) => {
    const { db } = req, old = await db.get('SELECT * FROM products WHERE id = ?', int(req.params.id, 'id', 1));
    if (!old) throw new HttpError(404, 'Không tìm thấy sản phẩm');
    const p = await productInput(db, req.body ?? {}, old);
    await db.run('UPDATE products SET sku=?, barcode=?, name=?, unit=?, price=?, cost=?, low_stock=?, active=?, category_id=?, market_price=?, updated_at=now() WHERE id=?',
      p.sku, p.barcode, p.name, p.unit, p.price, p.cost, p.low_stock, p.active, p.category_id, p.market_price, old.id);
    res.json(await db.get(`SELECT ${prodCols} FROM products WHERE id = ?`, old.id));
  });

  // ---------- kho ----------
  // Đơn nhập hàng: nhiều sản phẩm, giá nhập từng dòng, phí ship, NCC, trạng thái thanh toán. Cộng kho ngay khi lưu.
  app.post('/api/stock-ins', need('admin', 'kho'), async (req, res) => {
    const { db } = req, b = req.body ?? {};
    if (!Array.isArray(b.items) || !b.items.length || b.items.length > 200) throw new HttpError(400, 'Phiếu nhập cần từ 1 đến 200 dòng');
    const items = b.items.map(i => ({ product_id: int(i.product_id, 'Sản phẩm', 1), qty: dec(i.qty, 'Số lượng nhập', 0.1, 1e6),
      cost: i.cost === undefined || i.cost === null || i.cost === '' ? null : int(i.cost, 'Giá nhập', 0, 1e12) }));
    const shipFee = int(b.ship_fee ?? 0, 'Phí ship', 0, 1e12);
    const supplierId = b.supplier_id ? int(b.supplier_id, 'Nhà cung cấp', 1) : null;
    const sup = supplierId && await db.get('SELECT name FROM suppliers WHERE id = ?', supplierId);
    if (supplierId && !sup) throw new HttpError(400, 'Nhà cung cấp không tồn tại');
    const paidAll = b.pay_status !== 'unpaid'; // mặc định đã thanh toán (như trước khi có công nợ)
    if (!paidAll && !supplierId) throw new HttpError(400, 'Đơn nhập chưa thanh toán cần chọn nhà cung cấp để theo dõi công nợ');
    const supplierName = sup?.name ?? str(b.supplier, 'nhà cung cấp');
    const result = await db.tx(async t => {
      const pids = [...new Set(items.map(i => i.product_id))];
      const prodList = await t.all('SELECT id, name, sku, cost, market_price FROM products WHERE id = ANY(?::int[])', pids);
      const prodMap = new Map(prodList.map(p => [p.id, p]));
      for (const i of items) {
        const prod = prodMap.get(i.product_id);
        if (!prod) throw new HttpError(400, 'Sản phẩm không tồn tại');
        if (prod.market_price && i.cost === null) throw new HttpError(400, `Nhập giá nhập cho sản phẩm thời giá "${prod.name}"`);
      }
      const id = await t.insert('INSERT INTO stock_ins (supplier, supplier_id, note, ship_fee, user_id) VALUES (?,?,?,?,?)',
        supplierName, supplierId, str(b.note, 'ghi chú', { max: 500 }), shipFee, req.user.id);
      let goods = 0;
      const lots = [], itemPids = [], itemLots = [], itemQtys = [], itemCosts = [];
      const mktMap = new Map();
      for (const i of items) {
        const prod = prodMap.get(i.product_id);
        if (prod.market_price) mktMap.set(i.product_id, i.cost ?? prod.cost);
      }
      if (mktMap.size) {
        await t.run('UPDATE products p SET cost = u.c FROM unnest(?::int[], ?::bigint[]) AS u(id, c) WHERE p.id = u.id', [...mktMap.keys()], [...mktMap.values()]);
      }
      for (const i of items) {
        const prod = prodMap.get(i.product_id);
        const lot = await ensureLot(t, i.product_id, i.qty); // mỗi ngày nhập = 1 SKU lô riêng
        const cost = i.cost ?? prod.cost; // để trống = giá vốn hiện tại
        itemPids.push(i.product_id); itemLots.push(lot.id); itemQtys.push(i.qty); itemCosts.push(cost);
        goods += Math.round(cost * i.qty);
        await moveStock(t, i.product_id, i.qty, 'nhap_kho', { stockInId: id, lotId: lot.id, userId: req.user.id, note: supplierName, unitCost: prod.market_price ? cost : null });
        lots.push({ product_id: i.product_id, lot_sku: lot.lot_sku, received_date: lot.received_date, qty: i.qty });
      }
      await t.run(`INSERT INTO stock_in_items (stock_in_id, product_id, lot_id, qty, cost)
        SELECT ?, u.pid, u.lid, u.q, u.c FROM unnest(?::int[], ?::int[], ?::double precision[], ?::bigint[]) AS u(pid, lid, q, c)`,
        id, itemPids, itemLots, itemQtys, itemCosts);
      const total = goods + shipFee;
      await t.run('UPDATE stock_ins SET code = ?, goods_total = ?, total = ?, paid = ? WHERE id = ?', 'PN' + String(id).padStart(6, '0'), goods, total, paidAll ? total : 0, id);
      if (paidAll) await addPayment(t, 'chi', { supplierId, stockInId: id, amount: total, note: 'Thanh toán khi nhập hàng', userId: req.user.id, source: 'nhap_hang' });
      return { id, lots };
    });
    res.status(201).json({ ...(await getStockIn(db, result.id)), lots: result.lots, lines: items.length });
  });

  // Truy xuất theo sản phẩm (?product= tên / mã / mã vạch): chỉ lấy đơn có hàng đó, cột found = số lượng từng món khớp.
  const byProduct = (req, table, fk, owner) => {
    if (!req.query.product) return { cols: '', where: null, args: [] };
    const k = `%${str(req.query.product, 'sản phẩm', { max: 100 })}%`, from = `FROM ${table} i JOIN products p ON p.id = i.product_id WHERE i.${fk} = ${owner}.id AND (p.name ILIKE ? OR p.sku ILIKE ? OR p.barcode ILIKE ?)`;
    return { cols: `, (SELECT string_agg(p.name || ' × ' || trim_scale(i.qty) || ' ' || p.unit, ', ') ${from}) AS found`, where: `EXISTS (SELECT 1 ${from})`, args: [k, k, k] };
  };
  app.get('/api/stock-ins', need('admin', 'kho'), async (req, res) => {
    const f = byProduct(req, 'stock_in_items', 'stock_in_id', 'stock_ins');
    const where = [req.query.supplier_id ? 'supplier_id = ' + int(req.query.supplier_id, 'Nhà cung cấp', 1) : null, f.where].filter(Boolean);
    res.json(await req.db.all(`SELECT id, code, supplier, supplier_id, total, ship_fee, paid, GREATEST(total - paid, 0) AS debt, created_at,
                               (SELECT SUM(qty) FROM stock_in_items WHERE stock_in_id = stock_ins.id) AS item_count${f.cols}
                               FROM stock_ins ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ${lim(req, 200)}`, ...f.args, ...f.args));
  });
  app.get('/api/stock-ins/:id', need('admin', 'kho'), async (req, res) => res.json(await getStockIn(req.db, int(req.params.id, 'id', 1))));
  app.post('/api/stock-ins/:id/pay', need('admin', 'kho'), async (req, res) => {
    const { db } = req, id = int(req.params.id, 'id', 1);
    await db.tx(async t => payDebt(t, 'chi', [await t.get('SELECT id, supplier_id, total, paid FROM stock_ins WHERE id = ? FOR UPDATE', id)].filter(Boolean),
      req.body?.amount, { note: str(req.body?.note, 'ghi chú', { max: 300 }), userId: req.user.id }));
    res.json(await getStockIn(db, id));
  });

  // Trả hàng cho NCC: trừ kho (ưu tiên đúng lô đã nhập), giảm tiền đơn nhập, phần đã trả vượt tổng mới = NCC hoàn tiền.
  app.post('/api/stock-ins/:id/return', need('admin', 'kho'), async (req, res) => {
    const { db } = req, id = int(req.params.id, 'id', 1), b = req.body ?? {};
    await db.tx(async t => {
      const si = await t.get('SELECT * FROM stock_ins WHERE id = ? FOR UPDATE', id);
      if (!si) throw new HttpError(404, 'Không tìm thấy đơn nhập');
      const lines = await returnLines(t, b.items, await t.all('SELECT id, product_id, qty, cost AS price, lot_id FROM stock_in_items WHERE stock_in_id = ?', id));
      for (const l of lines) {
        await t.run('UPDATE stock_in_items SET qty = round(qty - ?, 3) WHERE id = ?', l.qty, l.row.id);
        await moveStock(t, l.product_id, -l.qty, 'tra_ncc', { stockInId: id, lotId: l.row.lot_id, userId: req.user.id, note: str(b.note, 'lý do', { max: 300 }) });
      }
      const goods = (await t.get('SELECT COALESCE(SUM(round(qty * cost)), 0) AS v FROM stock_in_items WHERE stock_in_id = ?', id)).v;
      const total = goods + si.ship_fee;
      const { refund, paid } = afterReturn(si.paid, si.total, total);
      await t.run('UPDATE stock_ins SET goods_total = ?, total = ?, paid = ? WHERE id = ?', goods, total, paid, id);
      await insertReturn(t, 'ncc', { stockInId: id, supplierId: si.supplier_id, value: si.total - total, refund, lines, note: b.note, userId: req.user.id });
      await addPayment(t, 'thu', { supplierId: si.supplier_id, stockInId: id, amount: refund, note: 'Nhà cung cấp hoàn tiền khi trả hàng', userId: req.user.id, source: 'hoan_tien' });
    });
    res.json(await getStockIn(db, id));
  });

  // Báo hủy hàng (hỏng, hết hạn, đổ vỡ): trừ kho, ghi lý do, tính giá trị theo giá vốn.
  app.post('/api/stock-writeoff', need('admin', 'kho'), async (req, res) => {
    const b = req.body ?? {};
    const productId = int(b.product_id, 'Sản phẩm', 1);
    const qty = dec(b.qty, 'Số lượng hủy', 0.1, 1e6);
    const note = str(b.note, 'lý do hủy', { required: true, max: 500 });
    const stock = await req.db.tx(t => moveStock(t, productId, -qty, 'huy_hang', { note, userId: req.user.id }));
    res.json({ stock });
  });

  app.post('/api/stock-adjust', need('admin', 'kho'), async (req, res) => {
    const b = req.body ?? {};
    const productId = int(b.product_id, 'Sản phẩm', 1);
    const target = dec(b.new_stock, 'Tồn kho thực tế', 0, 1e9);
    const note = str(b.note, 'lý do', { required: true, max: 500 });
    const balance = await req.db.tx(async t => {
      const p = await t.get('SELECT stock FROM products WHERE id = ? FOR UPDATE', productId);
      if (!p) throw new HttpError(404, 'Không tìm thấy sản phẩm');
      if (p.stock === target) throw new HttpError(400, 'Tồn kho không thay đổi');
      return moveStock(t, productId, r3(target - p.stock), 'dieu_chinh', { note, userId: req.user.id });
    });
    res.json({ stock: balance });
  });

  app.get('/api/stock-moves', need('admin', 'kho'), async (req, res) => {
    const where = []; const args = [];
    if (req.query.product_id) { where.push('m.product_id = ?'); args.push(int(req.query.product_id, 'Sản phẩm', 1)); }
    if (req.query.reason) { where.push('m.reason = ?'); args.push(str(req.query.reason, 'loại', { max: 20 })); }
    if (req.query.from) { where.push(`m.created_at >= (?::date::timestamp AT TIME ZONE '${VN}')`); args.push(checkDay(req.query.from, 'Từ ngày')); }
    if (req.query.to) { where.push(`m.created_at < ((?::date + 1)::timestamp AT TIME ZONE '${VN}')`); args.push(checkDay(req.query.to, 'Đến ngày')); }
    res.json(await req.db.all(`SELECT m.id, m.delta, m.balance_after, m.reason, m.note, m.created_at, m.order_id, m.stock_in_id,
                                      p.name, p.sku, o.code AS order_code, u.full_name AS user_name, l.lot_sku
                               FROM stock_moves m JOIN products p ON p.id = m.product_id
                               LEFT JOIN orders o ON o.id = m.order_id LEFT JOIN users u ON u.id = m.user_id
                               LEFT JOIN product_lots l ON l.id = m.lot_id
                               ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY m.id DESC LIMIT ${lim(req, 1000)}`, ...args));
  });

  // ---------- mã vạch, QR (thuần JS: uqr + code128.js, bỏ bwip-js 2.3 MB) ----------
  const sendSvg = (res, fn) => {
    try { res.type('image/svg+xml').set('Cache-Control', 'max-age=86400').send(fn()); }
    catch (e) { throw new HttpError(400, 'Không tạo được mã: ' + String(e.message || e).slice(0, 100)); }
  };
  app.get('/api/barcode.svg', need('admin', 'kho'), (req, res) =>
    sendSvg(res, () => code128Svg(str(req.query.text, 'mã', { required: true, max: 64 }), { height: 42, barWidth: 2, includeText: true })));
  app.get('/api/qr.svg', needAny, (req, res) =>
    sendSvg(res, () => renderSVG(str(req.query.text, 'nội dung', { required: true, max: 500 }), { ecc: 'M', border: 2, pixelSize: 4 })));
  // QR nhập kho cho chi nhánh: chữ ký HMAC bằng SYNC_SECRET, khớp signBill của KIỂM KHO CN (keng-kiemkho/server.js).
  app.get('/api/orders/:id/qr', need('admin', 'nhan_vien'), async (req, res) => {
    const { db } = req, id = int(req.params.id, 'id', 1);
    if (!env.SYNC_SECRET) throw new HttpError(503, 'Chưa cài khóa bí mật SYNC_SECRET nên chưa tạo được QR nhập kho');
    const [o, rawItems] = await Promise.all([
      db.get("SELECT o.id, o.code, o.status, o.updated_at, u.full_name AS cust, u.kk_branch_id FROM orders o LEFT JOIN users u ON u.id = o.customer_id WHERE o.id = ?", id),
      itemsOf(db, id),
    ]);
    if (!o) throw new HttpError(404, 'Không tìm thấy đơn hàng');
    if (!o.kk_branch_id) return res.json({ none: true }); // khách chưa nối chi nhánh KIỂM KHO CN (Khách hàng → Sửa thông tin): phiếu không có QR
    if (!['da_xac_nhan', 'dang_giao', 'da_giao', 'hoan_thanh'].includes(o.status)) throw new HttpError(409, 'Đơn chưa được xác nhận/soạn hàng nên chưa in QR');
    const items = rawItems.filter(i => i.qty > 0).map(i => ({ code: i.sku, name: i.name, unit: i.unit || '', qty: i.qty, price: i.price }));
    if (!items.length) throw new HttpError(409, 'Đơn không có mặt hàng nào để nhập kho');
    const bill = { code: o.code, branch_id: o.kk_branch_id, date: new Date(new Date(o.updated_at).getTime() + 7 * 3600e3).toISOString().slice(0, 10), items };
    const enc = new TextEncoder(), key = await crypto.subtle.importKey('raw', enc.encode(env.SYNC_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const sig = [...new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode([bill.code, bill.branch_id, bill.date, ...items.map(i => i.code + ':' + i.qty + ':' + i.price)].join('|'))))].map(b => b.toString(16).padStart(2, '0')).join('');
    let text = JSON.stringify({ ...bill, sig });
    if (text.length > 2000) text = JSON.stringify({ ...bill, items: items.map(({ code, qty, price }) => ({ code, qty, price })), sig }); // quá dài: bỏ tên hàng, chi nhánh lấy tên theo mã hàng đã đồng bộ
    if (text.length > 2800) throw new HttpError(409, 'Đơn quá nhiều mặt hàng (' + items.length + ') nên không nhét vừa một mã QR. Hãy tách thành 2 đơn.');
    try { res.json({ text, svg: renderSVG(text, { ecc: 'L', border: 2, pixelSize: 3 }), branch_id: o.kk_branch_id, customer: o.cust, items: items.length }); }
    catch (e) { throw new HttpError(400, 'Không tạo được QR: ' + String(e.message || e).slice(0, 100)); }
  });
  app.get('/api/shop-url', needAny, (req, res) => res.json({ url: shopUrl() }));

  // ---------- đơn hàng ----------
  app.post('/api/pos/checkout', need('admin', 'nhan_vien'), async (req, res) => {
    const { db } = req, b = req.body ?? {};
    const id = await db.tx(async t => {
      const { lines, total } = await buildLines(t, b.items, 999, { staffPrice: true });
      for (const l of lines) if (l.market_price) await t.run('UPDATE products SET price = ? WHERE id = ?', l.price, l.id); // giá tham khảo = giá bán gần nhất
      const cust = b.customer_id ? await getCustomer(t, int(b.customer_id, 'Khách hàng', 1)) : null;
      const unpaid = b.pay_status === 'unpaid'; // ghi nợ: khách trả sau, tính vào công nợ
      if (unpaid && !cust) throw new HttpError(400, 'Bán chưa thanh toán (ghi nợ) cần chọn khách hàng');
      const paid = unpaid ? 0 : b.paid === undefined || b.paid === null || b.paid === '' ? total : int(b.paid, 'Tiền khách đưa');
      if (!unpaid && paid < total) throw new HttpError(400, 'Tiền khách đưa chưa đủ');
      const id = await insertOrder(t, { channel: 'quay', status: 'hoan_thanh', lines, total, paid, customerId: cust?.id ?? null,
        customer: { name: str(b.customer_name, 'tên khách', { max: 100 }) || cust?.full_name || '', phone: cust?.phone, address: cust?.address,
          note: str(b.note, 'ghi chú', { max: 500 }) }, userId: req.user.id });
      await addPayment(t, 'thu', { customerId: cust?.id ?? null, orderId: id, amount: Math.min(paid, total), note: 'Bán tại quầy', userId: req.user.id, source: 'ban_quay' });
      // Trừ kho theo từng dòng quét: dòng có lot_id (quét tem lô) trừ đúng lô đó, còn lại xuất FIFO.
      for (const i of b.items)
        await moveStock(t, Number(i.product_id), -dec(i.qty, 'Số lượng', 0.1, 999999), 'ban_quay', { orderId: id, userId: req.user.id, lotId: i.lot_id ? int(i.lot_id, 'Lô', 1) : null });
      await t.run('UPDATE orders SET stock_taken = 1 WHERE id = ?', id);
      return id;
    });
    res.status(201).json(await getOrder(db, id));
  });

  const lim = (req, def) => int(req.query.limit ?? def, 'Số dòng', 1, 20000); // ?limit= để bấm "Xem thêm" xem dữ liệu cũ hơn
  app.get('/api/orders', need('admin', 'nhan_vien'), async (req, res) => {
    const where = []; const args = [];
    if (req.query.channel) { where.push('channel = ?'); args.push(str(req.query.channel, 'kênh', { max: 10 })); }
    if (req.query.status) { where.push('status = ?'); args.push(str(req.query.status, 'trạng thái', { max: 20 })); }
    if (req.query.q) { const q = `%${str(req.query.q, 'từ khóa', { max: 100 })}%`; where.push('(code ILIKE ? OR customer_name ILIKE ? OR phone ILIKE ?)'); args.push(q, q, q); }
    if (req.query.unpaid === '1') where.push(`${DEBT_ORDER} AND total > paid`);
    const f = byProduct(req, 'order_items', 'order_id', 'orders');
    if (f.where) where.push(f.where);
    res.json(await req.db.all(`SELECT id, code, channel, status, customer_name, phone, address, total, paid, ${debtOf} AS debt, created_at, updated_at,
                               (SELECT SUM(qty) FROM order_items WHERE order_id = orders.id) AS item_count${f.cols}
                               FROM orders ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ${lim(req, 300)}`, ...f.args, ...args, ...f.args));
  });

  app.get('/api/orders/:id', need('admin', 'nhan_vien'), async (req, res) => res.json(await getOrder(req.db, int(req.params.id, 'id', 1))));

  // Đổi trạng thái đơn. Khi xác nhận đơn online, nhân viên gửi kèm items = số lượng giao thực tế từng mã hàng.
  app.post('/api/orders/:id/status', need('admin', 'nhan_vien'), async (req, res) => {
    const { db } = req, id = int(req.params.id, 'id', 1), b = req.body ?? {}, to = b.status;
    await db.tx(async t => {
      const o = await t.get('SELECT id, channel, status, stock_taken, total FROM orders WHERE id = ? FOR UPDATE', id);
      if (!o) throw new HttpError(404, 'Không tìm thấy đơn hàng');
      if (!(NEXT[o.status] || []).includes(to)) throw new HttpError(409, 'Không thể chuyển đơn sang trạng thái này (có thể đơn vừa được người khác cập nhật, hãy tải lại)');
      if (o.channel === 'quay' && !isBoss(req.user)) throw new HttpError(403, 'Chỉ admin / quản lý kho được hủy đơn tại quầy');
      if (o.status === 'da_huy' && (o.channel !== 'online' || await t.get('SELECT id FROM returns WHERE order_id = ? LIMIT 1', id)))
        throw new HttpError(409, 'Chỉ soạn lại được đơn khách đặt chưa từng trả hàng');
      // WHERE status = cũ: bấm 2 lần hoặc 2 người cùng bấm thì chỉ 1 lần có hiệu lực.
      const r = await t.run('UPDATE orders SET status = ?, updated_by = ?, updated_at = now() WHERE id = ? AND status = ?', to, req.user.id, id, o.status);
      if (r.changes !== 1) throw new HttpError(409, 'Đơn vừa được cập nhật, hãy tải lại');

      if (to === 'da_xac_nhan' && o.channel === 'online' && Array.isArray(b.items)) {
        const actual = new Map(b.items.map(i => [int(i.product_id, 'Sản phẩm', 1), i]));
        for (const l of await t.all('SELECT i.id, i.product_id, p.market_price FROM order_items i JOIN products p ON p.id = i.product_id WHERE i.order_id = ?', id)) {
          const it = actual.get(l.product_id); if (!it) continue;
          await t.run('UPDATE order_items SET ordered_qty = COALESCE(ordered_qty, qty), qty = ? WHERE id = ?', dec(it.qty, 'Số lượng giao thực tế', 0, 9999), l.id);
          if (l.market_price && it.price !== undefined && it.price !== null && it.price !== '') { // thời giá: nhân viên chốt giá khi xác nhận
            const price = int(it.price, 'Đơn giá', 0, 1e12);
            await t.run('UPDATE order_items SET price = ? WHERE id = ?', price, l.id);
            await t.run('UPDATE products SET price = ? WHERE id = ?', price, l.product_id);
          }
        }
        const sum = await t.get('SELECT COALESCE(SUM(qty), 0) AS n, COALESCE(SUM(round(price * qty)), 0) AS total FROM order_items WHERE order_id = ?', id);
        if (!sum.n) throw new HttpError(400, 'Không còn sản phẩm nào để giao, hãy hủy đơn thay vì xác nhận');
        await t.run('UPDATE orders SET total = ? WHERE id = ?', sum.total, id);
      }
      // Nhân viên chọn "Đã thanh toán" khi xác nhận đơn, hoặc khi giao xong khách trả tiền (COD).
      if ((to === 'da_xac_nhan' || to === 'da_giao') && b.pay_status === 'paid') {
        const cur = await t.get('SELECT id, customer_id, total, paid FROM orders WHERE id = ?', id);
        if (cur.total > cur.paid) await payDebt(t, 'thu', [cur], undefined, { note: to === 'da_giao' ? 'Thu khi giao hàng' : 'Thanh toán khi xác nhận', userId: req.user.id });
      }
      if (to === 'da_xac_nhan' || (to === 'da_giao' && !o.stock_taken)) {
        await applyOrderStock(t, id, -1, 'don_online', req.user.id);
        await t.run('UPDATE orders SET stock_taken = 1 WHERE id = ?', id);
      }
      if (to === 'da_huy' && o.stock_taken) {
        await applyOrderStock(t, id, +1, 'huy_don', req.user.id);
        await t.run('UPDATE orders SET stock_taken = 0 WHERE id = ?', id);
      }
    });
    res.json(await getOrder(db, id));
  });

  // Thu tiền đơn (toàn bộ hoặc 1 phần).
  app.post('/api/orders/:id/pay', need('admin', 'nhan_vien'), async (req, res) => {
    const { db } = req, id = int(req.params.id, 'id', 1);
    await db.tx(async t => {
      const o = await t.get('SELECT id, customer_id, total, paid, status FROM orders WHERE id = ? FOR UPDATE', id);
      if (!o) throw new HttpError(404, 'Không tìm thấy đơn hàng');
      if (['cho_xac_nhan', 'da_huy'].includes(o.status)) throw new HttpError(400, 'Đơn chưa xác nhận hoặc đã hủy');
      await payDebt(t, 'thu', [o], req.body?.amount, { note: str(req.body?.note, 'ghi chú', { max: 300 }), userId: req.user.id });
    });
    res.json(await getOrder(db, id));
  });

  // Khách trả hàng: cộng lại kho, giảm tiền đơn. Đơn đã trả tiền thì hoàn tiền phần chênh, đơn ghi nợ thì giảm công nợ.
  app.post('/api/orders/:id/return', need('admin', 'nhan_vien'), async (req, res) => {
    const { db } = req, id = int(req.params.id, 'id', 1), b = req.body ?? {};
    await db.tx(async t => {
      const o = await t.get('SELECT * FROM orders WHERE id = ? FOR UPDATE', id);
      if (!o) throw new HttpError(404, 'Không tìm thấy đơn hàng');
      if (!['hoan_thanh', 'da_giao'].includes(o.status)) throw new HttpError(400, 'Chỉ trả hàng cho đơn đã bán / đã giao');
      const lines = await returnLines(t, b.items, await t.all('SELECT id, product_id, qty, price FROM order_items WHERE order_id = ?', id));
      for (const l of lines) {
        await t.run('UPDATE order_items SET ordered_qty = COALESCE(ordered_qty, qty), qty = qty - ? WHERE id = ?', l.qty, l.row.id);
        await moveStock(t, l.product_id, l.qty, 'tra_hang', { orderId: id, userId: req.user.id, note: str(b.note, 'lý do', { max: 300 }) });
      }
      const total = (await t.get('SELECT COALESCE(SUM(round(price * qty)), 0) AS v FROM order_items WHERE order_id = ?', id)).v;
      const { refund, paid } = afterReturn(o.paid, o.total, total);
      await t.run('UPDATE orders SET total = ?, paid = ?, updated_by = ?, updated_at = now() WHERE id = ?', total, paid, req.user.id, id);
      await insertReturn(t, 'khach', { orderId: id, customerId: o.customer_id, value: o.total - total, refund, lines, note: b.note, userId: req.user.id });
      await addPayment(t, 'chi', { customerId: o.customer_id, orderId: id, amount: refund, note: 'Hoàn tiền trả hàng', userId: req.user.id, source: 'hoan_tien' });
    });
    res.json(await getOrder(db, id));
  });

  // ---------- dashboard (admin): 4 câu SQL CTE song song (vừa khít Pool max = 4, 1 đợt duy nhất) ----------
  app.get('/api/dashboard', adminOnly, async (req, res) => {
    const { db } = req, days = int(req.query.days ?? 30, 'Số ngày', 1, 3660);
    // Ngày tính theo giờ Việt Nam (UTC+7). Đơn online tính doanh thu vào ngày giao (updated_at của trạng thái da_giao).
    const nowMs = Date.now(), vnDayStr = ms => new Date(ms + 7 * 3600e3).toISOString().slice(0, 10);
    const rangeStart = `${vnDayStr(nowMs - (days - 1) * 86400e3)}T00:00:00+07:00`;
    const todayStart = `${vnDayStr(nowMs)}T00:00:00+07:00`, tomorrowStart = `${vnDayStr(nowMs + 86400e3)}T00:00:00+07:00`;
    const doneAt = "CASE o.channel WHEN 'online' THEN o.updated_at ELSE o.created_at END";
    const doneDay = vnDay(`(${doneAt})`);
    const inRange = `o.status IN ('hoan_thanh','da_giao') AND ((o.channel <> 'online' AND o.created_at >= ?::timestamptz) OR (o.channel = 'online' AND o.updated_at >= ?::timestamptz))`;
    const isToday = `((o.channel <> 'online' AND o.created_at >= ?::timestamptz AND o.created_at < ?::timestamptz) OR (o.channel = 'online' AND o.updated_at >= ?::timestamptz AND o.updated_at < ?::timestamptz))`;
    const [salesRow, stockRow, debtRow, allMoves] = await Promise.all([
      db.get(`WITH ord AS (
          SELECT o.id, o.channel, o.total, o.created_at, o.updated_at, ${doneDay} AS day FROM orders o WHERE ${inRange}
        ),
        oi AS (
          SELECT o.id AS order_id, o.channel, o.day, o.created_at, o.updated_at, i.product_id, i.name, i.qty, i.price, i.cost
          FROM ord o JOIN order_items i ON i.order_id = o.id
        ),
        kpi AS (
          SELECT
            COUNT(DISTINCT order_id) FILTER (WHERE ${isToday.replaceAll('o.', '')}) AS t_orders,
            COALESCE(SUM(round(price * qty)) FILTER (WHERE ${isToday.replaceAll('o.', '')}), 0) AS t_revenue,
            COALESCE(SUM(round((price - cost) * qty)) FILTER (WHERE ${isToday.replaceAll('o.', '')}), 0) AS t_profit,
            COALESCE(SUM(qty) FILTER (WHERE ${isToday.replaceAll('o.', '')}), 0) AS t_items,
            COUNT(DISTINCT order_id) AS r_orders,
            COALESCE(SUM(round(price * qty)), 0) AS r_revenue,
            COALESCE(SUM(round((price - cost) * qty)), 0) AS r_profit,
            COALESCE(SUM(qty), 0) AS r_items
          FROM oi
        ),
        rev AS (
          SELECT day, SUM(CASE WHEN channel = 'quay' THEN total ELSE 0 END) AS quay, SUM(CASE WHEN channel = 'online' THEN total ELSE 0 END) AS online FROM ord GROUP BY day
        ),
        prof AS (
          SELECT day, COALESCE(SUM(round((price - cost) * qty)), 0) AS profit FROM oi GROUP BY day
        ),
        daily AS (
          SELECT r.day, r.quay, r.online, COALESCE(p.profit, 0) AS profit FROM rev r LEFT JOIN prof p ON p.day = r.day ORDER BY r.day
        ),
        top5 AS (
          SELECT MAX(name) AS name, SUM(qty) AS qty, SUM(round(price * qty)) AS revenue FROM oi GROUP BY product_id ORDER BY qty DESC LIMIT 5
        ),
        onl AS (
          SELECT status, COUNT(*)::int AS n FROM orders WHERE channel = 'online' GROUP BY status
        )
        SELECT
          (SELECT row_to_json(kpi) FROM kpi) AS kpi,
          COALESCE((SELECT json_agg(row_to_json(daily)) FROM daily), '[]'::json) AS daily,
          COALESCE((SELECT json_agg(row_to_json(top5)) FROM top5), '[]'::json) AS top,
          COALESCE((SELECT json_agg(row_to_json(onl)) FROM onl), '[]'::json) AS online`,
        rangeStart, rangeStart,
        todayStart, tomorrowStart, todayStart, tomorrowStart,
        todayStart, tomorrowStart, todayStart, tomorrowStart,
        todayStart, tomorrowStart, todayStart, tomorrowStart,
        todayStart, tomorrowStart, todayStart, tomorrowStart),
      db.get(`WITH by_cat AS (
          SELECT COALESCE(c.name, 'Khác') AS name, COALESCE(SUM(p.stock * p.cost), 0) AS value, COUNT(*)::int AS n
          FROM products p LEFT JOIN categories c ON c.id = p.category_id WHERE p.active = 1 GROUP BY COALESCE(c.name, 'Khác') ORDER BY value DESC LIMIT 12
        ),
        low AS (
          SELECT id, sku, name, stock, low_stock, unit FROM products WHERE active = 1 AND stock <= low_stock ORDER BY stock, name LIMIT 20
        )
        SELECT
          COALESCE((SELECT SUM(stock * cost) FROM products WHERE active = 1), 0) AS stock_v,
          COALESCE((SELECT json_agg(row_to_json(by_cat)) FROM by_cat), '[]'::json) AS stock_by_cat,
          COALESCE((SELECT json_agg(row_to_json(low)) FROM low), '[]'::json) AS low_stock`),
      db.get(`WITH dbt AS (
          SELECT u.id, u.full_name AS name, u.phone, d.debt
          FROM users u JOIN (SELECT customer_id, SUM(GREATEST(total - paid, 0)) AS debt FROM orders WHERE customer_id IS NOT NULL AND ${DEBT_ORDER} GROUP BY customer_id HAVING SUM(GREATEST(total - paid, 0)) > 0) d ON d.customer_id = u.id
          WHERE u.role = 'khach' ORDER BY d.debt DESC LIMIT 10
        ),
        crd AS (
          SELECT s.id, s.name, s.phone, d.debt
          FROM suppliers s JOIN (SELECT supplier_id, SUM(GREATEST(total - paid, 0)) AS debt FROM stock_ins WHERE supplier_id IS NOT NULL GROUP BY supplier_id HAVING SUM(GREATEST(total - paid, 0)) > 0) d ON d.supplier_id = s.id
          ORDER BY d.debt DESC LIMIT 10
        )
        SELECT
          COALESCE((SELECT SUM(GREATEST(total - paid, 0)) FROM orders WHERE ${DEBT_ORDER}), 0) AS recv_v,
          COALESCE((SELECT SUM(GREATEST(total - paid, 0)) FROM stock_ins), 0) AS pay_v,
          COALESCE((SELECT json_agg(row_to_json(dbt)) FROM dbt), '[]'::json) AS debtors,
          COALESCE((SELECT json_agg(row_to_json(crd)) FROM crd), '[]'::json) AS creditors`),
      db.all(`SELECT reason, created_at, name, sku, unit, delta, theory, actual, value, note, user_name FROM (
        SELECT m.reason, m.created_at, p.name, p.sku, p.unit, m.delta, m.balance_after - m.delta AS theory,
               m.balance_after AS actual, m.delta * m.unit_cost AS value, m.note, u.full_name AS user_name,
               ROW_NUMBER() OVER (PARTITION BY m.reason ORDER BY m.id DESC) AS rn
        FROM stock_moves m JOIN products p ON p.id = m.product_id LEFT JOIN users u ON u.id = m.user_id
        WHERE m.reason IN ('huy_hang','dieu_chinh') AND m.created_at >= ?::timestamptz
      ) x WHERE rn <= 100 ORDER BY reason, rn`, rangeStart),
    ]);
    const kpiRow = salesRow?.kpi || {};
    const dailyCombined = (salesRow?.daily || []).map(d => ({ day: d.day, quay: Number(d.quay) || 0, online: Number(d.online) || 0, profit: Number(d.profit) || 0 }));
    const q_top = (salesRow?.top || []).map(t => ({ name: t.name, qty: Number(t.qty) || 0, revenue: Number(t.revenue) || 0 }));
    const q_online = (salesRow?.online || []).map(o => ({ status: o.status, n: Number(o.n) || 0 }));
    const q_stock_by_cat = (stockRow?.stock_by_cat || []).map(c => ({ name: c.name, value: Number(c.value) || 0, n: Number(c.n) || 0 }));
    const q_low_stock = (stockRow?.low_stock || []).map(p => ({ ...p, stock: Number(p.stock) || 0, low_stock: Number(p.low_stock) || 0 }));
    const q_debtors = (debtRow?.debtors || []).map(d => ({ ...d, debt: Number(d.debt) || 0 }));
    const q_creditors = (debtRow?.creditors || []).map(c => ({ ...c, debt: Number(c.debt) || 0 }));
    const scalars = { stock_v: Number(stockRow?.stock_v) || 0, recv_v: Number(debtRow?.recv_v) || 0, pay_v: Number(debtRow?.pay_v) || 0 };
    const stripReason = ({ reason, ...r }) => r;
    const writeOffs = allMoves.filter(m => m.reason === 'huy_hang').map(stripReason);
    const variances = allMoves.filter(m => m.reason === 'dieu_chinh').map(stripReason);
    const q_today = { orders: Number(kpiRow.t_orders) || 0, revenue: Number(kpiRow.t_revenue) || 0, profit: Number(kpiRow.t_profit) || 0, items: Number(kpiRow.t_items) || 0 };
    const q_range = { orders: Number(kpiRow.r_orders) || 0, revenue: Number(kpiRow.r_revenue) || 0, profit: Number(kpiRow.r_profit) || 0, items: Number(kpiRow.r_items) || 0 };
    const q_daily = dailyCombined.map(d => ({ day: d.day, quay: d.quay, online: d.online }));
    const q_daily_profit = dailyCombined.map(d => ({ day: d.day, profit: d.profit }));
    res.json({
      days,
      today: q_today,
      range: q_range,
      daily: q_daily,
      daily_profit: q_daily_profit,
      stock_by_cat: q_stock_by_cat,
      top: q_top,
      online: q_online,
      low_stock: q_low_stock,
      stock_value: scalars.stock_v,
      write_offs: writeOffs,
      write_off_value: -writeOffs.reduce((s, m) => s + m.value, 0),
      variances,
      variance_short: -variances.filter(m => m.delta < 0).reduce((s, m) => s + m.value, 0),
      variance_over: variances.filter(m => m.delta > 0).reduce((s, m) => s + m.value, 0),
      // Công nợ: khách nợ mình (phải thu) và mình nợ NCC (phải trả).
      receivable: scalars.recv_v,
      payable: scalars.pay_v,
      debtors: q_debtors,
      creditors: q_creditors,
    });
  });

  app.get('/api/public/shop', (req, res) => res.json({ name: env.SHOP_NAME || 'CHI NHÁNH ORDER', phone: env.STORE_PHONE || '', shop_url: shopUrl() }));

  // Trang quản trị: chưa đăng nhập thì chuyển về trang đăng nhập; sai vai trò thì về trang chủ của vai trò đó. Trả null = cho phép phục vụ file tĩnh.
  const gate = req => {
    if (req.path === '/') return req.user ? HOME[req.user.role] : '/dang-nhap';
    const page = PAGES[req.path.replace(/(\.html)?$/, '.html')]; // gõ /ban-hang hay /ban-hang.html đều bị kiểm tra
    if (page) {
      if (!req.user) return '/dang-nhap';
      if (!page.includes(req.user.role)) return HOME[req.user.role];
    }
    return null;
  };
  return { app, gate };
}
