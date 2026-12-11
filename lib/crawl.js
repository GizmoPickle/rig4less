import { allProducts, allCollections, collectionProductIds, fetchProductPage } from './store.js';
import { readJson, writeJson, emptyHistory, recordPrice, round2, stringifyHistory } from './db.js';
import { buildIndex, waysToGet } from './deals.js';
import { writeDetails } from './details.js';

const DAY = 86400000;
// Polite pacing: one or two requests at a time, and a cap on how long each run
// spends reading product pages and collections. Anything not reached is read
// on a later run (a run every few hours), oldest first.
const CONCURRENCY = 2;
const PAGE_BUDGET_MS = Number(process.env.PAGE_BUDGET_MIN ?? 12) * 60000;
const MAX_PAGES = Number(process.env.MAX_PAGES ?? 1500);
const PAGE_MAX_AGE = 14 * DAY; // re-read each product page about every two weeks
const MAX_COLLECTIONS = Number(process.env.MAX_COLLECTIONS ?? 150);
const COLLECTION_MAX_AGE = 2 * DAY;

const money = (s) => (s == null || s === '' ? null : Number(s));
const img = (src) => src?.split('?')[0] ?? null;
const skuOf = (v) => v.sku?.trim() || `V${v.id}`;
const isBundle = (raw) => /bundle/i.test(raw.product_type ?? '');

/** The product's SKU: its only variant's, or (several variants) a key for the whole product. */
export function productSku(raw) {
  return raw.variants?.length === 1 ? skuOf(raw.variants[0]) : `P${raw.id}`;
}

/** Shopify product -> the shape the rest of the app uses (the same as before the store moved). */
export function normalise(raw, { categories = [], components = null, skuByHandle = new Map(), skuByVariant = new Map() } = {}) {
  const variants = raw.variants ?? [];
  const cheapest = variants.reduce((a, v) => (a == null || money(v.price) < money(a.price) ? v : a), null);
  const price = cheapest ? money(cheapest.price) : null;
  const compare = money(cheapest?.compare_at_price);
  const p = {
    sku: productSku(raw),
    id: raw.id,
    handle: raw.handle,
    name: raw.title?.trim(),
    type: isBundle(raw) ? 'bundle' : variants.length > 1 ? 'configurable' : 'simple',
    urlKey: `products/${raw.handle}`,
    urlSuffix: '',
    image: img(raw.images?.[0]?.src),
    price,
    regular: compare && compare > price ? compare : price,
    wasPrice: null,
    inStock: variants.some((v) => v.available),
    specialDeal: false,
    categories,
  };
  if (p.type === 'configurable') {
    p.variants = variants.map((v) => ({ sku: skuOf(v), name: `${p.name} - ${v.title}`, price: money(v.price), inStock: !!v.available }));
  }
  if (p.type === 'bundle' && components) {
    p.slots = components
      .map((c) => {
        const sku = (c.variantId && skuByVariant.get(c.variantId)) || skuByHandle.get(c.handle);
        return sku && { title: c.handle, required: true, choices: [{ sku, qty: c.qty, isDefault: true }] };
      })
      .filter(Boolean);
    if (!p.slots.length) delete p.slots;
  }
  return p;
}

/** Run `fn` over `items` a few at a time until done or the deadline passes. */
async function pool(items, deadline, fn) {
  const queue = [...items];
  let done = 0;
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (queue.length && Date.now() < deadline) {
      await fn(queue.shift());
      done++;
    }
  }));
  return done;
}

/** Menu nodes by the last part of their path, which is the collection's handle on the new site. */
function menuNodesByHandle(menu) {
  const map = new Map();
  const walk = (n, inSpecials) => {
    const handle = n.path?.split('/').pop();
    if (handle) map.set(handle, [...(map.get(handle) ?? []), { node: n, inSpecials }]);
    for (const c of n.children ?? []) walk(c, inSpecials || /special/i.test(n.name ?? '') || /^specials/.test(c.path ?? ''));
  };
  walk(menu, false);
  return map;
}

/** Crawl the full catalogue, save it, and append to price history. */
export async function crawl({ onProgress = () => {}, onDetailsProgress = () => {}, details = true } = {}) {
  const startedAt = new Date().toISOString();
  const started = Date.now();
  const cache = readJson('store-cache.json', { pages: {}, collections: {} });
  cache.pages ??= {};
  cache.collections ??= {};

  // 1. Every product and price: ~20 requests.
  const raws = await allProducts('/products.json', { onPage: ({ page }) => onProgress({ done: page, total: null }) });
  if (!raws.length) throw new Error('The store returned no products');
  const skuByHandle = new Map();
  const skuByVariant = new Map();
  for (const raw of raws) {
    skuByHandle.set(raw.handle, productSku(raw));
    for (const v of raw.variants ?? []) skuByVariant.set(v.id, raw.variants.length === 1 ? productSku(raw) : skuOf(v));
  }

  // 2. Categories. The menu is the last one read from the old site; its categories
  // became collections with the same handles (the menu itself is no longer public, so
  // it stays as last read). Sale collections are re-read every run.
  const menu = readJson('menu.json', null);
  let collectionStats = null;
  const membership = new Map(); // product id -> [menu category id]
  if (menu) {
    const nodes = menuNodesByHandle(menu);
    const live = new Map((await allCollections()).map((c) => [c.handle, c]));
    const wanted = [...nodes.keys()].filter((h) => live.has(h) && live.get(h).count > 0);
    const age = (h) => Date.parse(cache.collections[h]?.checkedAt ?? 0);
    const due = wanted
      .filter((h) => Date.now() - age(h) > COLLECTION_MAX_AGE || nodes.get(h).some((x) => x.inSpecials))
      .sort((a, b) => Number(nodes.get(b).some((x) => x.inSpecials)) - Number(nodes.get(a).some((x) => x.inSpecials)) || age(a) - age(b))
      .slice(0, MAX_COLLECTIONS);
    let failed = 0;
    const read = await pool(due, started + PAGE_BUDGET_MS / 2, async (h) => {
      try {
        const ids = await collectionProductIds(h);
        if (ids) cache.collections[h] = { checkedAt: new Date().toISOString(), ids };
      } catch (err) {
        failed++;
        console.error(`\n[collections] ${h}: ${err.message}`);
      }
    });
    for (const h of Object.keys(cache.collections)) if (!live.has(h) || !live.get(h).count) delete cache.collections[h];
    for (const [h, entry] of Object.entries(cache.collections)) {
      for (const id of entry.ids) {
        const list = membership.get(id) ?? [];
        for (const { node } of nodes.get(h) ?? []) if (!list.includes(node.id)) list.push(node.id);
        membership.set(id, list);
      }
    }
    collectionStats = { known: Object.keys(cache.collections).length, of: wanted.length, read, failed };
  }

  // 3. Product pages: what each bundle contains, and specs/FAQs/manuals for the
  // rest. New products first, then the longest unread.
  const ids = new Set(raws.map((r) => String(r.id)));
  for (const id of Object.keys(cache.pages)) if (!ids.has(id)) delete cache.pages[id];
  const pageAge = (r) => Date.parse(cache.pages[r.id]?.checkedAt ?? 0);
  const duePages = raws
    .filter((r) => details || isBundle(r))
    .filter((r) => !cache.pages[r.id] || cache.pages[r.id].handle !== r.handle || Date.now() - pageAge(r) > PAGE_MAX_AGE)
    .sort((a, b) => Number(!!cache.pages[a.id]) - Number(!!cache.pages[b.id]) || Number(isBundle(b)) - Number(isBundle(a)) || pageAge(a) - pageAge(b))
    .slice(0, MAX_PAGES);
  let pagesFailed = 0;
  let pagesDone = 0;
  await pool(duePages, started + PAGE_BUDGET_MS, async (raw) => {
    try {
      const page = await fetchProductPage(raw.handle);
      // Bundles only need their contents; specs and the like are kept for items sold alone.
      if (page) cache.pages[raw.id] = { checkedAt: new Date().toISOString(), handle: raw.handle, ...(isBundle(raw) ? { components: page.components } : page) };
    } catch (err) {
      pagesFailed++;
      if (pagesFailed <= 20) console.error(`\n[pages] ${raw.handle}: ${err.message}`);
    }
    onDetailsProgress({ done: ++pagesDone, total: duePages.length });
  });

  // 4. Normalise and save.
  const products = {};
  for (const raw of raws) {
    const p = normalise(raw, {
      categories: membership.get(raw.id) ?? [],
      components: cache.pages[raw.id]?.components ?? null,
      skuByHandle, skuByVariant,
    });
    if (products[p.sku]) continue; // the same SKU listed twice: keep the first
    products[p.sku] = p;
  }

  const catalog = { updatedAt: startedAt, count: raws.length, products };
  writeJson('catalog.json', catalog);
  if (menu) writeJson('menu.json', menu, (m) => `${JSON.stringify(m, null, 1)}\n`);
  writeJson('store-cache.json', cache, stringifyCache);

  const history = readJson('history.json', emptyHistory());
  history.startedAt ??= startedAt;
  history.checks.push(startedAt);
  const index = buildIndex(products);
  // The cheapest way to get an item depends on every bundle that contains it, so
  // it is only recorded once every bundle's contents are known (the first runs
  // after the move read the bundle pages a batch at a time).
  const bundles = raws.filter(isBundle);
  const bundlesKnown = bundles.filter((r) => cache.pages[r.id]).length;
  const allBundlesKnown = bundlesKnown === bundles.length;
  for (const p of Object.values(products)) {
    if (p.unlisted) continue;
    recordPrice(history, p.sku, startedAt, p.price);
    if (p.type !== 'bundle' && allBundlesKnown) {
      const best = waysToGet(p.sku, products, index).find((w) => w.inStock) ?? null;
      if (best) recordPrice(history, `best:${p.sku}`, startedAt, best.price);
    }
  }
  writeJson('history.json', history, stringifyHistory);

  const pageStats = { read: pagesDone - pagesFailed, failed: pagesFailed, due: duePages.length, bundlesKnown, bundles: bundles.length };
  const detailStats = details
    ? writeDetails(raws.filter((r) => !isBundle(r)).map((raw) => ({ sku: productSku(raw), raw, page: cache.pages[raw.id] ?? null })))
    : null;
  return {
    catalog, menu, history, details: detailStats, pages: pageStats, collections: collectionStats,
    products: raws.length, seconds: round2((Date.now() - started) / 1000),
  };
}

/** One entry per line, so each committed update is a small, readable diff. */
function stringifyCache(c) {
  const block = (o) => Object.keys(o).sort().map((k) => `    ${JSON.stringify(k)}: ${JSON.stringify(o[k])}`).join(',\n');
  return `{\n  "pages": {\n${block(c.pages)}\n  },\n  "collections": {\n${block(c.collections)}\n  }\n}\n`;
}
