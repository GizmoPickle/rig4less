// Client for the store's public Shopify storefront. Since 9 Dec 2026 the store
// runs on Shopify (before that it was Magento, read through its GraphQL API).
// Everything here is what any browser can read: the catalogue JSON
// (/products.json, /collections.json, /collections/<handle>/products.json) and
// the product pages, which are the only place that lists what a bundle contains.
import { STORE_SITE } from './util.js';
import { decode, text, parseSpecs, parseFaqs, parseManuals, parseList } from './details.js';

export { STORE_SITE, productUrl } from './util.js';

const BASE = process.env.STORE_BASE || STORE_SITE;
const UA = 'Mozilla/5.0 (compatible; Rig4Less price tracker; +https://rig4less.lol)';
export const PAGE_SIZE = 250; // Shopify's maximum for /products.json

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Pacing shared by every request: at most one request every MIN_GAP_MS, and when
// the store says "too many requests" everyone waits, not just the request it refused.
const MIN_GAP_MS = Number(process.env.STORE_MIN_GAP_MS ?? 600);
let nextSlot = 0;
async function takeSlot() {
  const now = Date.now();
  const at = Math.max(now, nextSlot);
  nextSlot = at + MIN_GAP_MS;
  if (at > now) await sleep(at - now);
}
function pauseAll(ms) {
  nextSlot = Math.max(nextSlot, Date.now() + ms);
}

async function get(pathAndQuery, { accept = 'application/json', retries = 3, timeoutMs = 60000 } = {}) {
  const url = new URL(pathAndQuery, BASE);
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      await takeSlot();
      const res = await fetch(url, { headers: { Accept: accept, 'User-Agent': UA }, signal: AbortSignal.timeout(timeoutMs) });
      if (res.status === 404) return null;
      if (res.status === 429 || res.status >= 500) {
        // Rate limited or a hiccup: back off, honouring Retry-After when given.
        const wait = Number(res.headers.get('retry-after')) * 1000 || 5000 * 2 ** attempt;
        if (res.status === 429) pauseAll(wait);
        throw Object.assign(new Error(`HTTP ${res.status}`), { wait });
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return accept.includes('json') ? await res.json() : await res.text();
    } catch (err) {
      lastErr = err;
      if (attempt < retries) await sleep(err.wait ?? 1500 * 2 ** attempt);
    }
  }
  throw new Error(`${url.pathname}: ${lastErr.message}`);
}

export const getJson = (p, opts) => get(p, opts);
export const getHtml = (p, opts) => get(p, { ...opts, accept: 'text/html' });

/** Every page of a Shopify product list (`/products.json` or a collection's). */
export async function allProducts(listPath = '/products.json', { onPage = () => {}, maxPages = 200 } = {}) {
  const out = [];
  for (let page = 1; page <= maxPages; page++) {
    const data = await getJson(`${listPath}?limit=${PAGE_SIZE}&page=${page}`);
    const items = data?.products ?? [];
    out.push(...items);
    onPage({ page, count: out.length });
    if (items.length < PAGE_SIZE) break;
  }
  return out;
}

/** Every collection (the old Magento categories, kept under the same handles). */
export async function allCollections() {
  const out = [];
  for (let page = 1; page <= 50; page++) {
    const data = await getJson(`/collections.json?limit=${PAGE_SIZE}&page=${page}`);
    const items = data?.collections ?? [];
    out.push(...items.map((c) => ({ id: c.id, handle: c.handle, title: c.title, count: c.products_count })));
    if (items.length < PAGE_SIZE) break;
  }
  return out;
}

/** Product ids in one collection (null if the collection is gone). */
export async function collectionProductIds(handle) {
  const first = await getJson(`/collections/${encodeURIComponent(handle)}/products.json?limit=${PAGE_SIZE}&page=1`);
  if (first == null) return null;
  const ids = (first.products ?? []).map((p) => p.id);
  if ((first.products ?? []).length < PAGE_SIZE) return ids;
  const rest = await allProducts(`/collections/${encodeURIComponent(handle)}/products.json`, { maxPages: 40 });
  return rest.map((p) => p.id);
}

// ---------------------------------------------------------------------------
// Product pages

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/&/g, '&(?:amp;)?').replace(/'/g, "(?:'|&#39;|&#x27;|’)");
const SECTION_HEADS = ['Product Details', 'Specifications', 'In the Box', "What's in the box", 'Downloads', 'Manuals', 'Ratings & Reviews', 'Customer Reviews', 'Product Videos', 'FAQs'];

/** HTML of one tab of the product page: from its heading to the next known heading. */
export function section(html, name) {
  const m = new RegExp(`>\\s*${esc(name)}\\s*<`, 'i').exec(html);
  if (!m) return '';
  const start = m.index + m[0].length - 1;
  let end = Math.min(html.length, start + 300000);
  for (const other of SECTION_HEADS) {
    if (other.toLowerCase() === name.toLowerCase()) continue;
    const r = new RegExp(`>\\s*${esc(other)}\\s*<`, 'ig');
    r.lastIndex = start;
    const n = r.exec(html);
    if (n && n.index < end) end = n.index;
  }
  const chunk = html.slice(start, end);
  const foot = chunk.search(/<footer\b|role="contentinfo"/i);
  return foot >= 0 ? chunk.slice(0, foot) : chunk;
}

/**
 * "Bundle contains:" on a bundle's page: each component links to its own page
 * (/products/<handle>, sometimes with ?variant=<id>) and then says "Quantity: N".
 * Returns [{ handle, variantId, qty }] in page order, or null if there is no such list.
 */
export function parseBundleComponents(html) {
  const at = html.search(/Bundle\s+contains/i);
  if (at < 0) return null;
  let chunk = html.slice(at, at + 80000);
  // The list ends where the page moves on to the brand blurb or the details tabs.
  const stop = chunk.slice(20).search(/How does Adventure Kings|<aside\b|role="complementary"|>\s*Product Details\s*</i);
  if (stop >= 0) chunk = chunk.slice(0, stop + 20);
  const out = [];
  const re = /href="(?:https?:\/\/[^"/]+)?\/products\/([a-z0-9][a-z0-9-]*)(?:\?([^"#]*))?[^"]*"|Quantity:?\s*(?:<[^>]*>\s*)*(\d+)/gi;
  for (const m of chunk.matchAll(re)) {
    if (m[1] !== undefined) {
      const variantId = Number(new URLSearchParams(decode(m[2] ?? '')).get('variant')) || null;
      const last = out[out.length - 1];
      // Each component is linked twice (photo and name): keep one.
      if (last && last.handle === m[1] && last.qty == null) {
        last.variantId ??= variantId;
        continue;
      }
      out.push({ handle: m[1], variantId, qty: null });
    } else if (out.length && out[out.length - 1].qty == null) {
      out[out.length - 1].qty = Number(m[3]);
    }
  }
  return out.length ? out.map((c) => ({ ...c, qty: c.qty || 1 })) : null;
}

/** FAQs without the old FAQ_Q / FAQ_A classes: a line ending in "?" starts a question. */
function parseQaText(h) {
  if (!h) return [];
  const out = [];
  for (const line of text(h).split('\n')) {
    if (/\?$/.test(line) && line.length > 8) out.push({ q: line.replace(/^Q[.:]\s*/i, ''), a: '' });
    else if (out.length) out[out.length - 1].a = [out[out.length - 1].a, line.replace(/^A[.:]\s*/i, '')].filter(Boolean).join('\n');
  }
  return out.filter((f) => f.a);
}

/** What the product page adds to the catalogue JSON: bundle contents, specs, FAQs, box contents, manuals. */
export function parseProductPage(html) {
  const s = html.search(/<main\b/i);
  const e = html.search(/<\/main>/i);
  const main = s >= 0 ? html.slice(s, e > s ? e : undefined) : html;
  const faqHtml = section(main, 'FAQs');
  const faqs = parseFaqs(faqHtml);
  const manualHtml = section(main, 'Downloads') || section(main, 'Manuals');
  return {
    components: parseBundleComponents(main),
    specs: parseSpecs(section(main, 'Specifications')),
    faqs: faqs.length ? faqs : parseQaText(faqHtml),
    inTheBox: parseList(section(main, 'In the Box') || section(main, "What's in the box")),
    manuals: manualHtml ? parseManuals(manualHtml) : parseManuals(main).filter((m) => /\.pdf(\?|$)/i.test(m.url)),
  };
}

export async function fetchProductPage(handle) {
  const html = await getHtml(`/products/${encodeURIComponent(handle)}`, { retries: 2, timeoutMs: 45000 });
  return html == null ? null : parseProductPage(html);
}
