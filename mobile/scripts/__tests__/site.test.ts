import fs from 'node:fs';
import path from 'node:path';

// The product page in ../site is plain HTML: Chinese text is written in the page, English comes from site/i18n.js.
// Every key the page uses must have an English string, or switching language leaves a blank or Chinese line.
const siteDir = path.resolve(__dirname, '../../../site');
const html = fs.readFileSync(path.join(siteDir, 'index.html'), 'utf8');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { en, ui } = require(path.join(siteDir, 'i18n.js')) as {
  en: Record<string, string>;
  ui: Record<'zh' | 'en', Record<string, string>>;
};

function keysInPage(): string[] {
  const keys = new Set<string>();
  for (const m of html.matchAll(/data-i18n="([^"]+)"/g)) keys.add(m[1]);
  for (const m of html.matchAll(/data-i18n-attr="([^"]+)"/g)) {
    for (const pair of m[1].split(';')) keys.add(pair.split(':')[1]);
  }
  return [...keys].sort();
}

it('has an English string for every translated part of the page, and no unused ones', () => {
  const used = keysInPage();
  expect(used.length).toBeGreaterThan(50);
  expect(Object.keys(en).sort()).toEqual(used);
  for (const key of used) expect(en[key].trim()).not.toBe('');
});

it('writes the same script messages in both languages', () => {
  expect(Object.keys(ui.en).sort()).toEqual(Object.keys(ui.zh).sort());
  for (const lang of ['zh', 'en'] as const) {
    for (const text of Object.values(ui[lang])) expect(text.trim()).not.toBe('');
  }
});

it('only loads files that ship with the page', () => {
  // The app's service worker also controls /intro/ and sets COEP require-corp, so cross-origin fonts or scripts would be blocked.
  const loads = [...html.matchAll(/<(?:script|link|img)[^>]*(?:src|href)="([^"]+)"/g)]
    .filter((m) => !/rel="(?:canonical|alternate)"/.test(m[0]))
    .map((m) => m[1]);
  expect(loads.length).toBeGreaterThan(0);
  for (const url of loads) {
    expect(url).not.toMatch(/^(https?:)?\/\//);
    expect(fs.existsSync(path.join(siteDir, url))).toBe(true);
  }
});

it('keeps every highlighted phrase short enough to fit a phone', () => {
  // <em> is white-space: nowrap (style.css), so a long phrase cannot wrap and pushes the page wider than a 375 px phone.
  // Width counts a CJK character as 2. Fix a failure by shortening the phrase inside <em>, not by allowing it to wrap.
  const width = (s: string) => [...s.replace(/<[^>]+>/g, '')].reduce((n, c) => n + (/[　-鿿＀-￯]/.test(c) ? 2 : 1), 0);
  const phrases = [...html.matchAll(/<em[^>]*>(.*?)<\/em>/g)].map((m) => `zh: ${m[1]}`);
  for (const [key, text] of Object.entries(en)) for (const m of text.matchAll(/<em[^>]*>(.*?)<\/em>/g)) phrases.push(`en ${key}: ${m[1]}`);
  expect(phrases.length).toBeGreaterThan(10);
  expect(phrases.filter((p) => width(p.slice(p.indexOf(': ') + 2)) > 12)).toEqual([]);
});

it('ships the promo film and its poster in both languages', () => {
  // The <video> swaps src and poster with the language, so the Chinese files are in the page and the English ones in i18n.js.
  const tag = html.match(/<video[^>]*>/)?.[0] ?? '';
  expect(tag).toMatch(/data-i18n-attr="[^"]*src:film\.src/);
  expect(tag).toMatch(/data-i18n-attr="[^"]*poster:film\.poster/);
  const files = [/\ssrc="([^"]+)"/.exec(tag)?.[1], /\sposter="([^"]+)"/.exec(tag)?.[1], en['film.src'], en['film.poster']];
  for (const url of files) {
    expect(url).toBeTruthy();
    expect(url).not.toMatch(/^(https?:)?\/\//);
    expect(fs.existsSync(path.join(siteDir, url as string))).toBe(true);
  }
});

it('preloads 800ExtraBold font, defers scripts, and avoids drop-shadow on phone screenshots', () => {
  expect(html).toContain('href="fonts/BigShouldersDisplay-800ExtraBold.woff2"');
  expect(html).toMatch(/<script\s+src="i18n\.js"\s+defer>/);
  expect(html).toMatch(/<script\s+src="main\.js"\s+defer>/);
  expect(html).not.toMatch(/catch\s*\([^)]*\)\s*\{\s*\}/);
  expect(html).toContain('setTimeout(function(){delete document.documentElement.dataset.i18nPending;},1500)');
  const css = fs.readFileSync(path.join(siteDir, 'style.css'), 'utf8');
  expect(css).not.toContain('filter: drop-shadow');
});
