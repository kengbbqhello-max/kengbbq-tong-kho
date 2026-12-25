// Hàm dùng chung cho mọi trang.
import { catImgUrl } from '/anh-pl.js';
import { ic, gi } from '/icons.js'; // bộ icon kính V10; cũng tự đổi emoji còn sót thành icon
export { ic, gi };
let scanMod = null;
const loadScan = async () => (scanMod ??= (await import('/scanner.js')).scan);
export const $ = s => document.querySelector(s);
// Số lượng hàng (kg lẻ): hiện kiểu Việt Nam, tối đa 1 chữ số sau dấu phẩy (1,5). numq đọc ô nhập "1,5" hoặc "1.5", làm tròn 1 chữ số.
// shortcut: gắn vào globalThis để mọi trang dùng ngay trong template mà không phải sửa danh sách import, đổi sang import nếu có thêm nhiều trang.
export const qtyf = n => Number(n ?? 0).toLocaleString('vi-VN', { maximumFractionDigits: 3 });
export const numq = v => Math.max(0, Math.round((Number(String(v ?? '').replace(',', '.')) || 0) * 10) / 10);
globalThis.qtyf = qtyf; globalThis.numq = numq;
// Ảnh của phân loại (sản phẩm cùng phân loại dùng chung). name = tên phân loại; trống = ảnh chung.
export const catThumb = (name, cls = '') => `<img class="pimg ${cls}" loading="lazy" decoding="async" width="44" height="44" alt="" src="${catImgUrl(name)}">`;
let catsP; export const catNames = () => (catsP ??= api('/api/categories').then(l => new Map(l.map(c => [c.id, c.name]))).catch(() => new Map()));
// Lịch sử sửa đơn (edit_log): mỗi lần sửa hiện ai sửa, lúc nào, lý do và các thay đổi trước → sau. priceKey: 'cost' (đơn nhập) hoặc 'price' (đơn xuất).
export function editHistory(edits, priceKey) {
  if (!edits?.length) return '';
  const paidTxt = x => (x.total > 0 && x.paid >= x.total ? 'đã thanh toán' : x.paid > 0 ? 'đã trả ' + vnd(x.paid) : 'chưa thanh toán');
  const diff = e => {
    const out = [];
    e.after.items.forEach((a, i) => { const b = e.before.items[i]; if (!b) return; const c = [];
      if (b.qty !== a.qty) c.push('SL ' + qtyf(b.qty) + ' → ' + qtyf(a.qty));
      if (b[priceKey] !== a[priceKey]) c.push((priceKey === 'cost' ? 'giá nhập ' : 'đơn giá ') + vnd(b[priceKey]) + ' → ' + vnd(a[priceKey]));
      if (c.length) out.push(esc(a.name) + ': ' + c.join(', ')); });
    if (e.before.ship_fee !== e.after.ship_fee) out.push('Phí ship ' + vnd(e.before.ship_fee) + ' → ' + vnd(e.after.ship_fee));
    if (e.before.total !== e.after.total) out.push('Tổng ' + vnd(e.before.total) + ' → ' + vnd(e.after.total));
    if (paidTxt(e.before) !== paidTxt(e.after)) out.push('Thanh toán: ' + paidTxt(e.before) + ' → ' + paidTxt(e.after));
    return out.map(x => '<div>' + x + '</div>').join('');
  };
  return '<details style="margin-top:12px" open><summary><b>Lịch sử sửa (' + edits.length + ')</b></summary>' + edits.map(e => '<div style="border-left:3px solid #c98a2b;padding:4px 10px;margin:8px 0"><div class="muted">' + time(e.created_at) + ' · ' + esc(e.user_name || '') + ' · lý do: ' + esc(e.reason) + '</div>' + diff(e) + '</div>').join('') + '</details>';
}
export const vnd = n => Number(n || 0).toLocaleString('vi-VN') + ' ₫';
export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const time = iso => iso ? new Date(iso).toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', dateStyle: 'short', timeStyle: 'short' }) : '';

export const STATUS = {
  cho_xac_nhan: 'Chờ xác nhận', da_xac_nhan: 'Đã xác nhận', dang_giao: 'Đang giao',
  da_giao: 'Đã giao', hoan_thanh: 'Hoàn thành', da_huy: 'Đã hủy',
};
export const badge = s => `<span class="badge ${esc(s)}">${esc(STATUS[s] || s)}</span>`;
// Trạng thái thanh toán của đơn bán / đơn nhập.
export const payBadge = (total, paid) => paid >= total ? '<span class="badge ok">Đã thanh toán</span>'
  : paid > 0 ? `<span class="badge warn">Còn nợ ${vnd(total - paid)}</span>` : `<span class="badge bad">Chưa thanh toán</span>`;
export const ROLE = { admin: 'Admin', kho: 'Quản lý kho', nhan_vien: 'Nhân viên', khach: 'Khách hàng' };

const SWR_PREF = 'swr:v1:', SWR_MAX = 250 * 1024;
let swrUid = '';
const swrInflight = new Map();
export const setSwrUser = uid => { swrUid = String(uid || ''); };
const swrKey = p => `${SWR_PREF}${swrUid || '0'}:${p}`;
const swrRead = k => { try { const r = sessionStorage.getItem(k); return r ? JSON.parse(r) : null; } catch { return null; } };
const swrWrite = (k, d) => {
  try {
    const raw = JSON.stringify({ t: Date.now(), d });
    if (raw.length > SWR_MAX) return;
    try { sessionStorage.setItem(k, raw); } catch {
      const ks = Object.keys(sessionStorage).filter(x => x.startsWith(SWR_PREF)).map(x => ({ x, t: swrRead(x)?.t || 0 })).sort((a, b) => a.t - b.t);
      for (const it of ks.slice(0, Math.max(1, Math.ceil(ks.length / 2)))) sessionStorage.removeItem(it.x);
      try { sessionStorage.setItem(k, raw); } catch {}
    }
  } catch {}
};
export const clearSwrCache = () => {
  swrInflight.clear();
  try { Object.keys(sessionStorage).filter(k => k.startsWith(SWR_PREF)).forEach(k => sessionStorage.removeItem(k)); } catch {}
};
export const clearAllClientCache = () => {
  swrUid = '';
  clearSwrCache();
  try { sessionStorage.removeItem('me:v1'); sessionStorage.removeItem('alerts:v1'); localStorage.removeItem('shop:in'); } catch {}
};
const swrSkip = p => !p.startsWith('/api/') || p.startsWith('/api/auth/') || p.startsWith('/api/products/lookup/');
export async function swrGet(path, { freshMs = 10_000, onData } = {}) {
  if (swrSkip(path)) { const d = await api(path); onData?.(d, false); return d; }
  const k = swrKey(path), hit = swrRead(k);
  if (hit) {
    onData?.(hit.d, true);
    if (freshMs > 0 && Date.now() - hit.t < freshMs) { onData?.(hit.d, false); return hit.d; }
  }
  const req = swrInflight.get(k) || api(path).then(d => { swrWrite(k, d); return d; }).finally(() => swrInflight.delete(k));
  swrInflight.set(k, req);
  try { const fresh = await req; onData?.(fresh, false); return fresh; }
  catch (e) { if (hit) return hit.d; throw e; }
}
export function swrPrefetch(path, freshMs = 10_000) {
  if (swrSkip(path)) return;
  const k = swrKey(path), hit = swrRead(k);
  if ((hit && Date.now() - hit.t < freshMs) || swrInflight.has(k)) return;
  const req = api(path).then(d => { swrWrite(k, d); return d; }).catch(() => null).finally(() => swrInflight.delete(k));
  swrInflight.set(k, req);
}

let redirecting401 = false;
export async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method, headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401 && !path.startsWith('/api/public') && !path.startsWith('/api/auth/login')) {
    clearAllClientCache();
    try { sessionStorage.setItem('shop:401', String(Date.now())); } catch {}
    if (!redirecting401) { redirecting401 = true; location.replace('/dang-nhap'); }
    throw new Error('Vui lòng đăng nhập');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Có lỗi xảy ra');
  if (method !== 'GET') { clearSwrCache(); try { sessionStorage.removeItem('alerts:v1'); } catch {} }
  return data;
}

export function toast(msg, isError = false) {
  if (scanMod?.say) { if (scanMod.collect) scanMod.collect.push([msg, !isError]); else scanMod.say(msg, !isError); } // đang mở màn quét: hiện trên đó
  let t = $('#toast');
  if (!t) { t = document.createElement('div'); t.id = 'toast'; t.setAttribute('role', 'status'); document.body.append(t); }
  t.textContent = msg; t.className = isError ? 'err' : ''; t.style.display = 'block';
  clearTimeout(t._h); t._h = setTimeout(() => (t.style.display = 'none'), isError ? 5000 : 2500);
}

// Chạy fn, chống bấm đúp khi đang xử lý và báo lỗi bằng toast.
export const safe = fn => {
  let busy = false;
  return async function (...a) {
    const ev = a[0];
    const isEvent = ev && typeof ev === 'object' && ('currentTarget' in ev || 'target' in ev);
    if (isEvent && ev.type === 'submit' && typeof ev.preventDefault === 'function') ev.preventDefault();
    if (busy) return;
    let btn = null;
    if (isEvent) {
      if (ev.type === 'submit') {
        btn = ev.submitter || (ev.target?.tagName === 'FORM'
          ? ev.target.querySelector('button[type="submit"], button:not([type]), button.primary')
          : null);
      } else if (ev.type === 'click' && ev.currentTarget?.tagName === 'BUTTON') {
        btn = ev.currentTarget;
      }
    }
    busy = true;
    const prevDis = btn ? btn.disabled : false;
    if (btn && !prevDis) btn.disabled = true;
    try { return await fn.apply(this, a); }
    catch (e) { if (e?.name !== 'AbortError') toast(e.message, true); }
    finally { busy = false; if (btn && !prevDis) btn.disabled = false; }
  };
};

const MENU = [
  ['/dashboard', 'chart', 'Dashboard', ['admin']],
  ['/ban-hang', 'receipt', 'Bán tại quầy', ['admin', 'kho', 'nhan_vien']],
  ['/don-hang', 'box', 'Đơn hàng', ['admin', 'kho', 'nhan_vien']],
  ['/san-pham', 'meat', 'Sản phẩm', ['admin', 'kho', 'nhan_vien']],
  ['/nhap-hang', 'inbox', 'Nhập hàng', ['admin', 'kho']],
  ['/kho', 'store', 'Kho', ['admin', 'kho']],
  ['/ton-kho', 'clipboard', 'Tồn kho tổng', ['admin', 'kho']],
  ['/nhap-file', 'upload', 'Nhập xuất dữ liệu', ['kho']], // admin vào qua mục trên (cùng trang, 2 thẻ)
  ['/khach-hang', 'contact', 'Khách hàng', ['admin', 'kho', 'nhan_vien']],
  ['/nha-cung-cap', 'truck', 'Nhà cung cấp', ['admin', 'kho']],
  ['/in-tem', 'tag', 'In tem', ['admin', 'kho']],
  ['/qr-cua-hang', 'phone', 'QR đặt hàng', ['admin', 'kho', 'nhan_vien']],
  ['/xuat-du-lieu', 'upload', 'Nhập xuất dữ liệu', ['admin', 'kho']],
  ['/nguoi-dung', 'users', 'Tài khoản', ['admin']],
];
const PAGE_ROLES = {
  '/ban-hang': ['admin', 'kho', 'nhan_vien'], '/don-hang': ['admin', 'kho', 'nhan_vien'], '/san-pham': ['admin', 'kho', 'nhan_vien'],
  '/nhap-hang': ['admin', 'kho'], '/kho': ['admin', 'kho'], '/in-tem': ['admin', 'kho'], '/dashboard': ['admin'], '/nguoi-dung': ['admin'],
  '/qr-cua-hang': ['admin', 'kho', 'nhan_vien'], '/xuat-du-lieu': ['admin', 'kho'], '/ton-kho': ['admin', 'kho'], '/nhap-file': ['admin', 'kho'],
  '/khach-hang': ['admin', 'kho', 'nhan_vien'], '/nha-cung-cap': ['admin', 'kho'],
};
const HOME_PAGE = { admin: '/dashboard', kho: '/san-pham', nhan_vien: '/ban-hang' };
export const BRAND = 'TỔNG KHO';
const brandHtml = `<a class="brand" href="/"><img src="/logo.png" width="46" height="46" alt="Logo Kẻng BBQ"><span><b>${BRAND}</b><small>Kẻng BBQ · Hệ thống lẩu nướng</small></span></a>`;
const initials = n => String(n || '?').trim().split(/\s+/).slice(-1)[0][0]?.toUpperCase() || '?';

// Vẽ khung trang theo quyền: đọc sessionStorage('me:v1') tức thì (0ms), xác thực lại ngầm với /api/auth/me.
export async function initPage() {
  const curPath = location.pathname.replace(/\.html$/, '') || '/';
  let cached = null;
  try { cached = JSON.parse(sessionStorage.getItem('me:v1') || 'null'); } catch {}
  const checkRole = u => {
    const allowed = PAGE_ROLES[curPath];
    if (allowed && !allowed.includes(u.role)) { location.replace(HOME_PAGE[u.role] || '/dang-nhap'); return false; }
    return true;
  };
  let user;
  if (cached?.user) {
    user = cached.user;
    if (!checkRole(user)) return user;
    const fromSso = cached._ssoAt && Date.now() - cached._ssoAt < 5000;
    if (fromSso) {
      const { _ssoAt, ...clean } = cached;
      try { sessionStorage.setItem('me:v1', JSON.stringify(clean)); } catch {}
    } else {
      const revalidate = () => api('/api/auth/me').then(fresh => {
        try { sessionStorage.setItem('me:v1', JSON.stringify(fresh)); } catch {}
        if (!fresh?.user || fresh.user.id !== user.id || fresh.user.role !== user.role) location.reload();
      }).catch(() => {});
      if (document.prerendering) document.addEventListener('prerenderingchange', revalidate, { once: true });
      else revalidate();
    }
  } else {
    const fresh = await api('/api/auth/me');
    try { sessionStorage.setItem('me:v1', JSON.stringify(fresh)); } catch {}
    user = fresh.user;
    if (!checkRole(user)) return user;
  }
  setSwrUser(user.id);
  const items = MENU.filter(m => m[3].includes(user.role));
  const link = ([href, ic, label]) => `<a href="${href}" class="${curPath === href || (href === '/xuat-du-lieu' && curPath === '/nhap-file') ? 'on' : ''}"><span class="ic">${gi(ic)}</span><span class="lbl">${label}</span></a>`;
  const tabs = items.slice(0, 4), inTabs = tabs.some(m => m[0] === curPath);

  const side = document.createElement('aside');
  side.className = 'side';
  side.innerHTML = `${brandHtml}
    <nav aria-label="Menu chính">${items.map(link).join('')}</nav>
    <a class="alert" id="stockAlert" href="/san-pham?low=1" hidden></a>
    <div class="me"><span class="av" aria-hidden="true">${esc(initials(user.full_name))}</span><div><b>${esc(user.full_name)}</b><small style="display:block;opacity:.8">${ROLE[user.role]}</small></div>
      <div class="btns"><button class="sm" data-pw>Đổi mật khẩu</button><button class="sm" data-logout>Đăng xuất</button></div></div>`;

  const top = document.createElement('header');
  top.className = 'topbar';
  top.innerHTML = `${brandHtml}<div class="top-act"><a class="icon-btn" href="/san-pham?low=1" aria-label="Cảnh báo hết hàng">${ic('bell')}<span class="dot" id="bellCount" hidden></span></a><button class="icon-btn" data-logout aria-label="Đăng xuất">${ic('x')}</button></div>`;

  const bar = document.createElement('nav');
  bar.className = 'tabbar'; bar.setAttribute('aria-label', 'Menu nhanh');
  bar.innerHTML = tabs.map(link).join('') + `<button type="button" data-more class="${inTabs ? '' : 'on'}"><span class="ic">${gi('menu')}</span><span class="lbl">Thêm</span></button>`;

  const sheet = document.createElement('dialog');
  sheet.className = 'sheet';
  sheet.innerHTML = `<div style="display:flex;gap:12px;align-items:center"><span class="av" aria-hidden="true">${esc(initials(user.full_name))}</span>
      <div><b>${esc(user.full_name)}</b><div class="muted">${ROLE[user.role]}</div></div></div>
    <nav aria-label="Toàn bộ menu">${items.map(link).join('')}</nav>
    <div class="row"><button data-pw>🔑 Đổi mật khẩu</button><button data-logout class="danger">Đăng xuất</button></div>
    <p style="margin-bottom:0"><button data-close style="width:100%">Đóng</button></p>`;

  document.body.prepend(side, top);
  document.body.append(bar, sheet);
  document.body.classList.add('has-side');
  if (HTMLScriptElement.supports?.('speculationrules') && !document.querySelector('script[type="speculationrules"]')) {
    const sr = document.createElement('script');
    sr.type = 'speculationrules';
    sr.textContent = JSON.stringify({
      prerender: [{
        where: {
          and: [
            { href_matches: '/*' },
            { not: { href_matches: '/' } },
            { not: { href_matches: '/dang-nhap*' } },
            { not: { href_matches: '/sso*' } },
            { not: { href_matches: '/api/*' } },
            { not: { href_matches: '/internal/*' } },
            { not: { selector_matches: '[data-no-prerender], [download], [target=_blank]' } },
          ],
        },
        eagerness: 'moderate',
      }],
    });
    document.head.append(sr);
  }
  const hasSpec = !!HTMLScriptElement.supports?.('speculationrules');
  const pfHref = new Set();
  const PAGE_APIS = { '/dashboard': ['/api/dashboard'], '/san-pham': ['/api/products?all=1', '/api/categories'], '/don-hang': ['/api/orders'], '/nhap-hang': ['/api/stock-ins'], '/kho': ['/api/stock-moves'], '/ton-kho': ['/api/products?all=1'], '/khach-hang': ['/api/customers'], '/nha-cung-cap': ['/api/suppliers'], '/nguoi-dung': ['/api/users'] };
  const warmNav = a => {
    const href = a?.getAttribute('href') || '';
    if (!href.startsWith('/') || href.startsWith('/api/')) return;
    const base = href.split('?')[0];
    if (!hasSpec && !pfHref.has(href)) {
      pfHref.add(href);
      const l = document.createElement('link'); l.rel = 'prefetch'; l.href = href; document.head.append(l);
    }
    for (const p of PAGE_APIS[base] || []) swrPrefetch(p);
  };
  let navT;
  const navSel = '.side a, .tabbar a, dialog.sheet a';
  document.addEventListener('pointerenter', e => { const a = e.target.closest?.(navSel); if (!a) return; clearTimeout(navT); navT = setTimeout(() => warmNav(a), 65); }, true);
  document.addEventListener('pointerleave', e => { if (e.target.closest?.(navSel)) clearTimeout(navT); }, true);
  document.addEventListener('touchstart', e => { const a = e.target.closest?.(navSel); if (a) warmNav(a); }, { passive: true, capture: true });
  document.addEventListener('click', safe(async e => {
    const t = e.target.closest('[data-pw],[data-logout],[data-more],[data-close]'); if (!t) return;
    if (t.hasAttribute('data-more')) return sheet.showModal();
    if (t.hasAttribute('data-close')) return sheet.close();
    if (t.hasAttribute('data-logout')) { clearAllClientCache(); await api('/api/auth/logout', { method: 'POST' }); location.href = '/dang-nhap'; return; }
    const old_password = prompt('Mật khẩu hiện tại:'); if (!old_password) return;
    const new_password = prompt('Mật khẩu mới (tối thiểu 6 ký tự):'); if (!new_password) return;
    await api('/api/auth/password', { method: 'POST', body: { old_password, new_password } });
    toast('Đã đổi mật khẩu');
  }));
  refreshAlerts(false); setInterval(() => { if (!document.hidden) refreshAlerts(true); }, 60000);
  return user;
}

// Cảnh báo hết hàng: nhớ 30s trong sessionStorage để chuyển tab không gọi lại API thừa.
export async function refreshAlerts(force = true) {
  const el = $('#stockAlert'); if (!el) return;
  let list = null;
  if (!force) {
    try { const c = JSON.parse(sessionStorage.getItem('alerts:v1') || 'null'); if (c && Date.now() - c.t < 30_000) list = c.d; } catch {}
  }
  if (!list) {
    list = await api('/api/stock-alerts').catch(() => []);
    try { sessionStorage.setItem('alerts:v1', JSON.stringify({ t: Date.now(), d: list })); } catch {}
  }
  el.hidden = !list.length;
  const bell = $('#bellCount'); if (bell) { bell.hidden = !list.length; bell.textContent = list.length; }
  const out = list.filter(p => p.stock === 0).length;
  el.innerHTML = `⚠️ <b>${list.length} mặt hàng</b> dưới tồn min${out ? ` · <b>${out}</b> đã hết` : ''}`;
}

// ---------- tìm sản phẩm theo chữ gõ / mã quét ----------
// Nhận "SKU — tên", SKU, mã vạch, SKU lô in trên tem (SKU-YYMMDD), hoặc một phần tên nếu chỉ khớp đúng 1 sản phẩm.
export async function findProduct(products, value) {
  const v = String(value ?? '').trim(), lc = v.toLowerCase();
  if (!v) return null;
  const exact = products.find(p => `${p.sku} — ${p.name}` === v || p.sku.toLowerCase() === lc || p.barcode === v);
  if (exact) return exact;
  const hits = matchProducts(products, v);
  const isLot = /-\d{6}$/.test(v);
  if (isLot || (!hits.length && !/\s/.test(v))) {
    try { return await api('/api/products/lookup/' + encodeURIComponent(v)); } catch {}
  }
  const byName = hits.find(p => norm(p.name) === norm(v));
  if (byName || hits.length === 1) return byName || hits[0];
  if (hits.length) return null; // nhiều sản phẩm khớp: để người dùng chọn
  // Danh sách trên trang có thể đã cũ (sản phẩm vừa tạo ở tab khác) → hỏi lại server.
  const fresh = await api('/api/products?q=' + encodeURIComponent(v)).catch(() => []);
  return fresh.find(p => norm(p.name) === norm(v)) || (fresh.length === 1 ? fresh[0] : null);
}

// Ô tìm sản phẩm có danh sách gợi ý lấy trực tiếp từ server (luôn thấy sản phẩm mới tạo).
// Enter / máy quét / camera: tìm theo mã vạch, SKU, SKU lô hoặc tên; khớp nhiều thì hiện danh sách để bấm chọn.
// keep = true: sau khi chọn, ô giữ "SKU — tên" (ô chọn 1 sản phẩm cho form); false: xóa ô để quét tiếp.
export function productSearch(input, onPick, { keep = false } = {}) {
  const label = p => `${p.sku} — ${p.name}`;
  let picked = null;
  const list = document.createElement('div');
  list.className = 'pick-list'; list.hidden = true;
  input.after(list);
  let found = [], timer;
  const show = async () => {
    const q = input.value.trim();
    if (!q) { list.hidden = true; return; }
    if (!cache.list.length) await refreshCache(); else if (Date.now() - cache.at > 15_000) refreshCache();
    found = matchProducts(cache.list, q);
    const cm = await catNames();
    if (input.value.trim() !== q) return; // đã gõ tiếp
    list.hidden = !found.length;
    list.innerHTML = found.slice(0, 12).map(p => `<button type="button" data-pick="${p.id}"><span style="display:flex;align-items:center;gap:8px">${catThumb(cm.get(p.category_id), 'sm')}<span>${esc(p.name)} <span class="muted">${esc(p.sku)}</span></span></span><span class="muted" style="white-space:nowrap">${vnd(p.price)} · tồn ${p.stock} ${esc(p.unit)}</span></button>`).join('');
  };
  const pick = p => { clearTimeout(timer); picked = p; input.value = keep ? label(p) : ''; list.hidden = true; onPick(p); input.focus(); };
  input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(show, 60); });
  list.onclick = e => { const p = found.find(x => x.id === Number(e.target.closest('[data-pick]')?.dataset.pick)); if (p) pick(p); };
  // Phím mũi tên ↓ ↑ để đi qua gợi ý, Enter để chọn, Esc để đóng.
  const btns = () => [...list.querySelectorAll('button')];
  list.addEventListener('keydown', e => {
    const b = btns(), i = b.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); b[Math.min(i + 1, b.length - 1)]?.focus(); }
    if (e.key === 'ArrowUp') { e.preventDefault(); i > 0 ? b[i - 1].focus() : input.focus(); }
    if (e.key === 'Escape') { list.hidden = true; input.focus(); }
  });
  input.addEventListener('keydown', safe(async e => {
    if (e.key === 'ArrowDown' && !list.hidden) { e.preventDefault(); btns()[0]?.focus(); return; }
    if (e.key === 'Escape') { list.hidden = true; return; }
    if (e.key !== 'Enter') return;
    e.preventDefault(); clearTimeout(timer);
    const v = input.value.trim(); if (!v) return;
    if (keep && picked && v === label(picked)) return; // đã chọn rồi
    await show(); // danh sách gợi ý đúng với chữ đang gõ, không dùng kết quả của lần gõ trước
    const p = await findProduct(found, v);
    if (p) return pick(p);
    toast(found.length ? 'Có nhiều sản phẩm khớp, hãy bấm chọn trong danh sách' : `Không tìm thấy sản phẩm "${v}"`, true);
  }));
}
// Bỏ dấu tiếng Việt + chữ thường: gõ "ba chi" vẫn ra "Ba chỉ bò".
export const norm = s => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/gi, 'd').toLowerCase().trim();
export const matchProducts = (products, value) => {
  const q = norm(value);
  return q ? products.filter(p => norm(`${p.name} ${p.sku} ${p.barcode ?? ''}`).includes(q)) : [];
};

// ---------- quét mã vạch bằng camera điện thoại ----------
// ---------- quét mã bằng camera (chi tiết ở /scanner.js) ----------
const DEBUG = new URLSearchParams(location.search).get('debug') === '1'; // ?debug=1: hiện thời gian đọc / tra mã

// Quét 1 mã rồi đóng. Trả về chuỗi mã (hoặc null nếu đóng). Tải /scanner.js lười khi bấm nút.
export const scanCode = async () => (await loadScan())({ debug: DEBUG });

// Danh sách sản phẩm giữ sẵn trong máy để tra mã tức thì (không chờ server). Tự làm mới ngầm sau 15 giây.
let cache = { list: [], at: 0, busy: null };
const refreshCache = () => (cache.busy ??= api('/api/products').then(l => { cache = { list: l, at: Date.now(), busy: null }; return l; })
  .catch(() => { cache.busy = null; return cache.list; }));
export const invalidateProducts = () => { cache.at = 0; };

// Tìm sản phẩm theo mã vạch / SKU ở danh sách trong máy; mã lô (SKU-YYMMDD) hoặc mã lạ thì hỏi server 1 lần.
export async function lookupFast(code) {
  const v = String(code).trim(), lc = v.toLowerCase();
  if (!cache.list.length) await refreshCache(); else if (Date.now() - cache.at > 15_000) refreshCache();
  const hit = cache.list.find(p => p.barcode === v || p.sku.toLowerCase() === lc);
  if (hit) return hit;
  try { return await api('/api/products/lookup/' + encodeURIComponent(v)); } catch { return null; }
}

// Gắn nút "📷 Quét" cạnh ô nhập. Mặc định: điền mã vào ô rồi giả lập Enter (như máy quét cầm tay).
export function addScanButton(input, onCode) {
  const b = wrapScanButton(input);
  b.onclick = safe(async () => {
    const code = await scanCode(); if (!code) return;
    if (onCode) return onCode(code);
    input.value = code;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
}

// Nút quét LIÊN TỤC cho trang bán hàng / nhập hàng: camera giữ mở, mỗi mã gọi onPick(sản phẩm).
// onPick trả về chuỗi (hiện trên màn quét), false (lỗi, đã toast), hoặc không trả gì (hiện tên sản phẩm).
export function addProductScan(input, onPick) {
  const b = wrapScanButton(input);
  b.onclick = safe(async () => {
    refreshCache(); // làm mới ngầm ngay khi mở camera
    const scan = await loadScan();
    await scan({ continuous: true, debug: DEBUG, onCode: async code => {
      const p = await lookupFast(code);
      if (!p) return { ok: false, text: `Không có sản phẩm mã ${code}` };
      const r = onPick(p);
      return r === false ? { ok: false, text: `${p.name} — không thêm được` } : { ok: true, text: typeof r === 'string' ? r : p.name };
    } });
    input.focus();
  });
}

function wrapScanButton(input) {
  const wrap = document.createElement('div');
  wrap.className = 'scan-wrap';
  input.replaceWith(wrap);
  const b = document.createElement('button');
  b.type = 'button'; b.className = 'scan-btn'; b.textContent = '📷 Quét';
  b.setAttribute('aria-label', 'Quét mã vạch bằng camera');
  wrap.append(input, b);
  return b;
}

// ---------- xóa từng cái / hàng loạt (chỉ admin) ----------
// Gắn ô tích chọn + nút 🗑 vào đầu mỗi dòng của bảng, thanh "Xóa đã chọn", và hộp xác nhận.
// idOf(tr): lấy id của dòng (null = dòng tiêu đề nhóm / dòng trống, bỏ qua). Giữ ô đã tích khi trang tự làm mới danh sách.
export function enableBulkDelete({ tbody, idOf, nameOf, endpoint, noun, hint = '', me, onDone, extra = [] }) { // extra: [{label, run(ids)}] thêm nút hàng loạt; run trả về các id đã xong
  if (!['admin', 'kho'].includes(me?.role)) return;
  const body = $(tbody), table = body.closest('table'), selected = new Set();
  const nm = tr => String((nameOf ? nameOf(tr) : tr.cells[1]?.innerText.split('\n')[0]) ?? '').trim();
  table.tHead?.rows[0]?.insertAdjacentHTML('afterbegin', '<th class="sel"><input type="checkbox" data-all aria-label="Chọn tất cả"></th>');
  const bar = document.createElement('div');
  bar.className = 'bulk-bar'; bar.hidden = true;
  bar.innerHTML = '<b data-count></b><button type="button" class="sm danger" data-bulk>🗑 Xóa đã chọn</button><button type="button" class="sm" data-clear>Bỏ chọn</button>';
  (table.closest('div[style*="overflow"]') || table).before(bar);
  for (const { label, run } of extra) {
    const x = document.createElement('button');
    x.type = 'button'; x.className = 'sm primary'; x.textContent = label; x.dataset.x = '';
    x.onclick = safe(async () => {
      const all = bar.querySelectorAll('button'); all.forEach(b => (b.disabled = true)); // đang chạy thì khóa cả thanh
      try { for (const id of await run([...selected], t => (x.textContent = t))) { selected.delete(id); const cb = body.querySelector(`tr[data-sel="${id}"] td.sel input`); if (cb) cb.checked = false; } }
      finally { all.forEach(b => (b.disabled = false)); x.textContent = label; refresh(); }
    });
    bar.querySelector('[data-bulk]').before(x);
  }

  const refresh = () => {
    bar.hidden = !selected.size; bar.querySelector('[data-count]').textContent = `Đã chọn ${selected.size} ${noun}`;
    const all = table.tHead?.querySelector('[data-all]'), boxes = [...body.querySelectorAll('td.sel input')];
    if (all) { all.checked = !!boxes.length && boxes.every(b => b.checked); all.indeterminate = !all.checked && boxes.some(b => b.checked); }
  };
  const enhance = () => {
    for (const tr of body.rows) {
      if (tr.dataset.sel !== undefined || tr.dataset.skip) continue;
      const id = idOf(tr);
      if (!id) { if (tr.cells.length === 1 && tr.cells[0].colSpan > 1) tr.cells[0].colSpan += 1; tr.dataset.skip = '1'; continue; }
      tr.dataset.sel = id;
      tr.insertAdjacentHTML('afterbegin', `<td class="sel"><input type="checkbox" aria-label="Chọn dòng" ${selected.has(Number(id)) ? 'checked' : ''}> <button type="button" class="sm danger icon" data-del aria-label="Xóa dòng này" title="Xóa">🗑</button></td>`);
    }
    refresh();
  };

  const ask = ids => {
    const names = ids.map(id => { const tr = body.querySelector(`tr[data-sel="${id}"]`); return tr ? nm(tr) : '#' + id; });
    const dlg = document.createElement('dialog');
    dlg.className = 'del-dlg';
    dlg.innerHTML = `<h2>Xóa ${ids.length} ${esc(noun)}?</h2>
      <ul class="del-list">${names.slice(0, 10).map(n => `<li>${esc(n)}</li>`).join('')}${names.length > 10 ? `<li class="muted">… và ${names.length - 10} mục khác</li>` : ''}</ul>
      <p class="muted">${esc(hint)} Việc xóa <b>không hoàn tác được</b> trong app (có ghi vào Nhật ký xóa). Mục nào không đủ điều kiện sẽ được báo lý do và giữ nguyên.</p>
      <p class="scan-actions"><button type="button" data-no>Hủy</button><button type="button" class="danger" data-yes>Xóa ${ids.length} ${esc(noun)}</button></p>`;
    document.body.append(dlg); dlg.showModal();
    const close = () => { dlg.close(); dlg.remove(); };
    dlg.querySelector('[data-no]').onclick = close;
    dlg.addEventListener('cancel', () => setTimeout(() => dlg.remove(), 0));
    dlg.querySelector('[data-yes]').onclick = safe(async () => {
      const y = dlg.querySelector('[data-yes]'); y.disabled = true; y.textContent = 'Đang xóa…';
      try {
        const r = await api(endpoint, { method: 'POST', body: { ids } });
        r.deleted.forEach(d => selected.delete(d.id)); refresh();
        dlg.innerHTML = `<h2>${r.blocked.length ? 'Kết quả xóa' : 'Đã xóa'}</h2><p>✓ Đã xóa <b>${r.deleted.length}</b> ${esc(noun)}.</p>
          ${r.blocked.length ? `<p><b>Không xóa được ${r.blocked.length}:</b></p><ul class="del-list err">${r.blocked.map(b => `<li><b>${esc(b.name)}</b>: ${esc(b.reason)}</li>`).join('')}</ul>` : ''}
          <p class="scan-actions"><button type="button" class="primary" data-ok>Đóng</button></p>`;
        dlg.querySelector('[data-ok]').onclick = close;
        onDone?.();
      } catch (e) { close(); throw e; }
    });
  };

  // Bắt click ở pha capture để bấm ô tích / nút 🗑 không mở chi tiết dòng.
  body.addEventListener('click', e => {
    if (!e.target.closest('td.sel')) return;
    e.stopPropagation();
    const del = e.target.closest('[data-del]');
    if (del) ask([Number(del.closest('tr').dataset.sel)]);
  }, true);
  body.addEventListener('change', e => {
    const cb = e.target.closest('td.sel input'); if (!cb) return;
    const id = Number(cb.closest('tr').dataset.sel);
    cb.checked ? selected.add(id) : selected.delete(id); refresh();
  });
  table.tHead?.addEventListener('change', e => {
    if (!e.target.matches('[data-all]')) return;
    body.querySelectorAll('td.sel input').forEach(cb => { cb.checked = e.target.checked; const id = Number(cb.closest('tr').dataset.sel); e.target.checked ? selected.add(id) : selected.delete(id); });
    refresh();
  });
  bar.onclick = e => {
    if (e.target.matches('[data-bulk]')) ask([...selected]);
    if (e.target.matches('[data-clear]')) { selected.clear(); body.querySelectorAll('td.sel input').forEach(c => (c.checked = false)); refresh(); }
  };
  new MutationObserver(enhance).observe(body, { childList: true });
  enhance();
}
