#!/usr/bin/env node
// One-off crawl: `npm run crawl`. Useful from cron or a scheduled CI job.
import { crawl } from './lib/crawl.js';

const t = Date.now();
crawl({
  onProgress: ({ done }) => process.stdout.write(`\rPrices: page ${done}`),
  onDetailsProgress: ({ done, total }) => process.stdout.write(`\rProduct pages: ${done}/${total}   `),
})
  .then((r) => {
    console.log(`\nSaved ${r.products} products.`);
    if (r.collections) console.log(`Categories: read ${r.collections.read} collections this run, ${r.collections.known} of ${r.collections.of} known${r.collections.failed ? `, ${r.collections.failed} failed` : ''}.`);
    if (r.pages) console.log(`Product pages: read ${r.pages.read} of ${r.pages.due} due${r.pages.failed ? `, ${r.pages.failed} failed` : ''}; read ${r.pages.bundlesKnown} of ${r.pages.bundles} bundle pages${r.pages.bundlesKnown < r.pages.bundles ? ' (best prices are recorded once all are read)' : ''}.`);
    if (r.details) console.log(`Details: ${r.details.total} products, ${r.details.withSpecs} with specs.`);
    console.log(`Done in ${((Date.now() - t) / 1000).toFixed(0)}s.`);
  })
  .catch((err) => {
    console.error('\nCrawl failed:', err.message);
    process.exit(1);
  });
