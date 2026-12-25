import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

for (const mode of ['shop', 'admin']) {
  test(`P0-2/P1-1: build.mjs ${mode} dựng dist sạch, không thiếu asset và _headers chuẩn`, () => {
    execFileSync(process.execPath, ['build.mjs', mode], { cwd: ROOT, stdio: 'pipe' });
    const dist = join(ROOT, 'dist');
    const rootFiles = readdirSync(dist, { withFileTypes: true }).filter(d => d.isFile()).map(d => d.name);
    assert.deepEqual(rootFiles.filter(f => /\.(js|css)$/.test(f) && f !== 'sw.js'), [], 'không để sót .js/.css chưa hash ở root dist (ngoại trừ sw.js)');
    assert.ok(existsSync(join(dist, 'sw.js')), 'phải sinh dist/sw.js');
    assert.ok(existsSync(join(dist, 'robots.txt')), 'phải sinh dist/robots.txt');
    assert.match(readFileSync(join(dist, 'robots.txt'), 'utf8'), /Disallow:\s*\//);

    const htmls = rootFiles.filter(f => f.endsWith('.html')).map(f => join(dist, f));
    const assetNames = readdirSync(join(dist, 'assets'));
    const assets = assetNames.map(f => join(dist, 'assets', f));
    assert.ok(htmls.length >= 3);
    assert.ok(assets.length >= 2);

    if (mode === 'shop') {
      assert.equal(assetNames.some(f => /^scanner\./i.test(f)), false, 'shop không được chứa scanner.*.js');
      assert.equal(existsSync(join(dist, 'vendor/zxing-wasm-reader.js')), false);
    }

    for (const file of htmls) {
      if (mode === 'admin' && file.endsWith('index.html')) continue;
      const text = readFileSync(file, 'utf8');
      const cssLinks = [...text.matchAll(/<link\s+rel="stylesheet"\s+href="(\/assets\/[^"]+\.css)">/g)];
      assert.equal(cssLinks.length, 1, `mỗi HTML phải gộp còn đúng 1 CSS bundle (${file})`);
      assert.match(text, /plus-jakarta-sans-vietnamese-wght-normal\.woff2/);
      assert.match(text, /plus-jakarta-sans-latin-wght-normal\.woff2/);
    }

    for (const file of [...htmls, ...assets]) {
      const text = readFileSync(file, 'utf8');
      for (const m of text.matchAll(/\/assets\/[A-Za-z0-9_.-]+/g)) {
        assert.ok(existsSync(join(dist, m[0].slice(1))), `thiếu asset ${m[0]} trong ${file}`);
      }
      for (const m of text.matchAll(/\/(?:vendor|fonts|img)\/[A-Za-z0-9_./-]+\.(?:js|css|wasm|woff2?|png|webp|svg|jpg|jpeg|ico)/g)) {
        assert.ok(existsSync(join(dist, m[0].slice(1))), `thiếu file tĩnh ${m[0]} trong ${file}`);
      }
      if (mode === 'shop') {
        assert.doesNotMatch(text, /['"\(](?:\/assets)?\/scanner(?:\.[a-f0-9]+)?\.js/i, `shop không được import scanner.js (${file})`);
        assert.doesNotMatch(text, /zxing/i, `shop không được chứa zxing (${file})`);
      }
    }

    const headers = readFileSync(join(dist, '_headers'), 'utf8');
    assert.match(headers, /\/assets\/\*[\s\S]*immutable/);
    assert.match(headers, /^\/sw\.js\r?\n\s+Cache-Control:\s*no-cache/m);
    assert.match(headers, /X-Robots-Tag:\s*noindex,\s*nofollow/);
    assert.match(headers, /X-Content-Type-Options:\s*nosniff/);
    assert.match(headers, /X-Frame-Options:\s*DENY/);
    assert.match(headers, /Referrer-Policy:\s*no-referrer/);
    assert.match(headers, /Permissions-Policy:/);
    assert.match(headers, /^\/\r?\n\s+Cache-Control:.*(?:no-cache|max-age=0)/m);
    assert.match(headers, /^\/\*\.html\r?\n\s+Cache-Control:.*(?:no-cache|max-age=0)/m);

    const mainCss = assets.find(f => f.endsWith('.css'));
    const cssText = readFileSync(mainCss, 'utf8');
    assert.ok(cssText.indexOf('latin-ext-wght-normal.woff2') < cssText.indexOf('vietnamese-wght-normal.woff2'), 'latin-ext @font-face phải đứng trước vietnamese');

    const wrangler = readFileSync(join(ROOT, 'wrangler.toml'), 'utf8');
    assert.doesNotMatch(wrangler, /\[observability/i);
    assert.match(wrangler, new RegExp(`APP_MODE = "${mode}"`));
  });
}
