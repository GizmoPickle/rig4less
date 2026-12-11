import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseBundleComponents, parseProductPage } from '../lib/store.js';
import { normalise, productSku } from '../lib/crawl.js';
import { normaliseDetails } from '../lib/details.js';
import { productUrl } from '../lib/util.js';

// Shapes as the store returned them on 11 Dec 2026 (trimmed).
const bundleRaw = {
  id: 10402939076678, title: 'Kings 24Ah Lithium Portable Power Pack + Beach & Camping Folding Cart',
  handle: 'kings-24ah-lithium-portable-power-pack-beach-camping-folding-cart', body_html: null, product_type: 'bundle', tags: [],
  variants: [{ id: 51389024141382, title: 'Default Title', sku: 'SC-CO-PWRPACK24A-ODUTWAG', available: true, price: '448.00', compare_at_price: null }],
  images: [{ position: 1, src: 'https://cdn.shopify.com/s/files/1/0668/7883/2710/files/SC-CO-PWRPACK24A-ODUTWAG.jpg?v=1796855740' }],
};
const packRaw = {
  id: 10399247466566, title: 'Kings 24Ah Lithium Portable Power Pack | 60W USB C', handle: '24ah-lithium-portable-power-pack', product_type: '',
  body_html: '<div class="Des_hr"><hr></div><div class="ProductDesRow-root-1tm"><p class="dec_title">24AH OF LITHIUM POWER</p><p class="dec_title_small">IDEAL FOR PORTABLE FRIDGES</p><p>Runs a fridge for up to 24 hours.</p><img src="https://cdn.shopify.com/a.jpg?v=1"></div><div class="Des_hr"><hr></div>',
  variants: [{ id: 1, title: 'Default Title', sku: 'AKEP-PWRPACK24A_01', available: true, price: '299.00', compare_at_price: '399.00' }],
  images: [{ position: 2, src: 'https://cdn.shopify.com/b.jpg?v=2' }, { position: 1, src: 'https://cdn.shopify.com/a.jpg?v=1' }],
};
const cartRaw = {
  id: 3, title: 'Kings Beach & Camping Folding Cart', handle: 'kings-beach-camping-folding-cart', product_type: '',
  variants: [{ id: 2, title: 'Default Title', sku: 'AKTA-ODUTWAG_01', available: false, price: '199.00', compare_at_price: null }], images: [],
};
const shirtRaw = {
  id: 4, title: 'Kings Shirt', handle: 'kings-shirt', product_type: '',
  variants: [
    { id: 41, title: 'S', sku: 'SHIRT-S', available: false, price: '30.00', compare_at_price: null },
    { id: 42, title: 'M', sku: 'SHIRT-M', available: true, price: '25.00', compare_at_price: '30.00' },
  ], images: [],
};

const bundlePage = `<main><article><h1>Kings 24Ah ...</h1>
<div><p>Bundle contains:</p><ul>
<li><a href="/products/kings-beach-camping-folding-cart"><img src="x.jpg"></a><div><a href="/products/kings-beach-camping-folding-cart">Kings Beach &amp; Camping Folding Cart</a><div><span>Quantity: 1</span><p><span>In stock</span></p></div></div></li>
<li><a href="/products/24ah-lithium-portable-power-pack?variant=1"><img src="y.jpg"></a><div><a href="/products/24ah-lithium-portable-power-pack?variant=1">Kings 24Ah Lithium Portable Power Pack</a><div><span>Quantity: <b>2</b></span></div></div></li>
</ul></div>
<aside><p>How does Adventure Kings offer top quality products at better prices?</p><a href="/products/something-else">x</a></aside>
</article>
<h2><button><span>Product Details</span></button></h2><div>...</div>
<h2><button><span>Specifications</span></button></h2><div><table><tr><td><strong>Capacity</strong></td><td>24Ah (12.8V) 307.2Wh</td></tr><tr><td>Weight Rating</td><td>120kg</td></tr></table></div>
<h2><button><span>Ratings &amp; Reviews</span></button></h2><div>Customer Reviews</div>
<h2><button><span>FAQs</span></button></h2><div><p>How long does it take to charge?</p><p>About 7 hours at 45W.</p></div>
</main><footer>Subscribe</footer>`;

test('bundle contents come from the "Bundle contains" list on the bundle page', () => {
  assert.deepEqual(parseBundleComponents(bundlePage), [
    { handle: 'kings-beach-camping-folding-cart', variantId: null, qty: 1 },
    { handle: '24ah-lithium-portable-power-pack', variantId: 1, qty: 2 },
  ]);
  assert.equal(parseBundleComponents('<main><p>No bundle here</p></main>'), null);
});

test('product page gives specs and FAQs', () => {
  const page = parseProductPage(bundlePage);
  assert.deepEqual(page.specs, [['Capacity', '24Ah (12.8V) 307.2Wh'], ['Weight Rating', '120kg']]);
  assert.deepEqual(page.faqs, [{ q: 'How long does it take to charge?', a: 'About 7 hours at 45W.' }]);
});

test('Shopify products normalise to the app shape, bundles resolved through the page', () => {
  const skuByHandle = new Map([[cartRaw.handle, 'AKTA-ODUTWAG_01'], [packRaw.handle, 'AKEP-PWRPACK24A_01']]);
  const skuByVariant = new Map([[1, 'AKEP-PWRPACK24A_01']]);
  const b = normalise(bundleRaw, { categories: [7], components: parseBundleComponents(bundlePage), skuByHandle, skuByVariant });
  assert.equal(b.sku, 'SC-CO-PWRPACK24A-ODUTWAG');
  assert.equal(b.type, 'bundle');
  assert.equal(b.price, 448);
  assert.equal(b.inStock, true);
  assert.deepEqual(b.categories, [7]);
  assert.equal(b.image, 'https://cdn.shopify.com/s/files/1/0668/7883/2710/files/SC-CO-PWRPACK24A-ODUTWAG.jpg');
  assert.equal(productUrl(b), 'https://www.4wdsupacentre.com.au/products/kings-24ah-lithium-portable-power-pack-beach-camping-folding-cart');
  assert.deepEqual(b.slots.map((s) => s.choices[0]), [{ sku: 'AKTA-ODUTWAG_01', qty: 1, isDefault: true }, { sku: 'AKEP-PWRPACK24A_01', qty: 2, isDefault: true }]);

  const p = normalise(packRaw);
  assert.deepEqual([p.sku, p.type, p.price, p.regular], ['AKEP-PWRPACK24A_01', 'simple', 299, 399]);
  assert.equal(normalise(cartRaw).inStock, false);
  // Without the page read yet, a bundle simply has no contents.
  assert.equal(normalise(bundleRaw).slots, undefined);
});

test('products with several variants become one item with variants', () => {
  const s = normalise(shirtRaw);
  assert.equal(s.sku, productSku(shirtRaw));
  assert.equal(s.type, 'configurable');
  assert.equal(s.price, 25);
  assert.equal(s.regular, 30);
  assert.deepEqual(s.variants.map((v) => [v.sku, v.inStock]), [['SHIRT-S', false], ['SHIRT-M', true]]);
});

test('item details come from the catalogue JSON plus the page', () => {
  const d = normaliseDetails(packRaw, { specs: [['A', 'B']], faqs: [], inTheBox: [], manuals: [] });
  assert.equal(d.sku, 'AKEP-PWRPACK24A_01');
  assert.deepEqual(d.images, ['https://cdn.shopify.com/a.jpg', 'https://cdn.shopify.com/b.jpg']);
  assert.equal(d.description.sections[0].title, '24AH OF LITHIUM POWER');
  assert.deepEqual(d.specs, [['A', 'B']]);
});
