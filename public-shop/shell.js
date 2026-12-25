// Khung chung của CHI NHÁNH ORDER: logo + menu trên máy tính, thanh tab dưới trên điện thoại.
import { $, api, ic, gi, clearAllClientCache, swrPrefetch } from '/app.js';

export const SHOP_NAME = 'CHI NHÁNH ORDER';
export const cartCount = () => JSON.parse(localStorage.getItem('cart') || '[]').reduce((s, [, q]) => s + q, 0);
const fmtN = n => qtyf(Math.round(n * 1000) / 1000);

const ITEMS = [ // [đường dẫn, biểu tượng, tên, mã màn hình]
  ['/', 'home', 'Đặt hàng', 'shop'],
  ['/#cart', 'cart', 'Giỏ hàng', 'cart'],
  ['/don', 'clipboard', 'Đơn của tôi', 'orders'],
  ['/#profile', 'user', 'Tài khoản', 'profile'],
];

// Vẽ thanh trên (vào #sbar) và thanh tab dưới; gọi lại khi đổi màn hình hoặc giỏ hàng thay đổi.
export function renderNav(active) {
  const n = cartCount(), badge = n ? `<span class="count">${n > 999 ? '999+' : fmtN(n)}</span>` : '';
  $('#sbar').innerHTML = `<a class="brand" href="/"><img src="/logo.png" width="46" height="46" alt="Logo Kẻng BBQ"><span><b>${SHOP_NAME}</b><small>Kẻng BBQ · đặt hàng từ tổng kho</small></span></a>
    <nav class="s-nav" aria-label="Menu">
      ${ITEMS.filter(i => i[3] !== 'cart').map(([href, , label, key]) => `<a href="${href}" class="${key === active ? 'on' : ''}">${label}</a>`).join('')}
      <a href="/#cart" class="cart-link">${ic('cart')} Giỏ hàng ${badge}</a>
      <button type="button" data-logout>Thoát</button>
    </nav>`;
  let bar = $('#tabbar');
  if (!bar) { bar = document.createElement('nav'); bar.id = 'tabbar'; bar.className = 'tabbar'; bar.setAttribute('aria-label', 'Menu nhanh'); document.body.append(bar); }
  bar.innerHTML = ITEMS.map(([href, ic, label, key]) => `<a href="${href}" class="${key === active ? 'on' : ''}" ${key === active ? 'aria-current="page"' : ''}>
    <span class="ic">${gi(ic)}${key === 'cart' ? badge : ''}</span><span class="lbl">${label}</span></a>`).join('');
  if (HTMLScriptElement.supports?.('speculationrules') && !document.querySelector('script[type="speculationrules"]')) {
    const sr = document.createElement('script');
    sr.type = 'speculationrules';
    sr.textContent = JSON.stringify({ prerender: [{ where: { and: [{ href_matches: '/*' }, { not: { href_matches: '/dang-nhap*' } }, { not: { href_matches: '/api/*' } }] }, eagerness: 'moderate' }] });
    document.head.append(sr);
  }
}

export function updateNavBadge(n = cartCount()) {
  const txt = n > 999 ? '999+' : fmtN(n);
  for (const host of [$('#sbar .cart-link'), $('#tabbar a[href="/#cart"] .ic')]) {
    if (!host) continue;
    let b = host.querySelector('.count');
    if (n) {
      if (!b) { b = document.createElement('span'); b.className = 'count'; host.append(b); }
      b.textContent = txt;
    } else if (b) b.remove();
  }
}

export async function logout() {
  clearAllClientCache();
  try { sessionStorage.removeItem('shop:401'); } catch {}
  await api('/api/auth/logout', { method: 'POST' });
  location.href = '/dang-nhap';
}
document.addEventListener('click', e => { if (e.target.closest('[data-logout]')) logout(); });
let pfT;
const warmShop = a => {
  const h = a?.getAttribute('href') || '';
  if (h === '/don') swrPrefetch('/api/shop/orders', 5_000);
  else if (h === '/' || h.startsWith('/#')) swrPrefetch('/api/shop/products', 10_000);
};
document.addEventListener('pointerenter', e => { const a = e.target.closest?.('.s-nav a, #tabbar a'); if (!a) return; clearTimeout(pfT); pfT = setTimeout(() => warmShop(a), 65); }, true);
document.addEventListener('pointerleave', e => { if (e.target.closest?.('.s-nav a, #tabbar a')) clearTimeout(pfT); }, true);
document.addEventListener('touchstart', e => { const a = e.target.closest?.('.s-nav a, #tabbar a'); if (a) warmShop(a); }, { passive: true, capture: true });
