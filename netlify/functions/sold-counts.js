/**
 * Netlify Function: sold-counts
 * GET /.netlify/functions/sold-counts   (public)
 *
 * { month: { slug: "2K+" } } -- the "bought in past month" label for book
 * cards (book-card JS), the same one the product page shows: yesterday's units
 * x 30, rounded down (utils/lifetime-sales monthBucket), none under 50.
 *
 * Owner, 4 Dec 2026: hide the real sold count on cards and show only this
 * badge. Real numbers are no longer sent; older cached card scripts read
 * `counts`, find none and draw no line.
 */

const { readLifetimeSales, monthLabels } = require('./utils/lifetime-sales');
const { sold: soldHidden } = require('./utils/search-hidden');

exports.handler = async () => {
  const doc = await readLifetimeSales();
  // Books the owner chose to show without a sold count (admin Visibility & sales).
  const hidden = await soldHidden.hiddenSlugSet();
  return {
    statusCode: 200,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=900',
      'Netlify-CDN-Cache-Control': 'public, durable, s-maxage=900, stale-while-revalidate=3600',
    },
    body: JSON.stringify({ month: monthLabels(doc, hidden), day: (doc && doc.yesterday && doc.yesterday.day) || null, updated_at: (doc && doc.updated_at) || null }),
  };
};

