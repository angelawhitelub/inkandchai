'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PDFDocument, PDFName } = require('pdf-lib');
const { buildSortedLabels, readPage, parseLabel, sortLabels, winAnsi, rangeText } = require('./label-sort');
const { _test: endpoint } = require('../admin-xpressbees-labels');

// ── a synthetic XpressBees label, drawn the way mPDF draws them ─────────────

const W = 286.3;
const H = 436.5;
/** mPDF text run: UTF-16BE in a literal string. */
const run = (x, y, t) => `BT ${x} ${y} Td (${[...t].map((c) => `\\000${c.replace(/[()\\]/g, (m) => `\\${m}`)}`).join('')}) Tj ET\n`;
const line = (x1, y1, x2, y2) => `${x1} ${y1} m ${x2} ${y2} l S\n`;

/**
 * items: [{ name: 'Title' | ['wrapped', 'title'], qty }]. The table's rows are
 * ruled, with SKU | Item Name | Qty. columns at x 10 | 100 | 250 | 276.
 */
function labelContent(awb, orderNo, items) {
  let c = '';
  // The frame along the page edge, which must not count as content.
  c += line(0, 0, W, 0) + line(0, 0, 0, H) + line(W, 0, W, H) + line(0, H, W, H) + line(0, 0, 1.5, 1.5);
  c += run(10, 400, 'To:') + run(10, 300, `Order No: ${orderNo}`) + run(150, 260, awb);
  const rowsY = [200, 188];   // header row
  let y = 188;
  for (const it of items) {
    const lines = Array.isArray(it.name) ? it.name : [it.name];
    const h = 10 * lines.length + 2;
    rowsY.push(y - h);
    lines.forEach((l, i) => { c += run(102, y - 9 - i * 10, l); });
    c += run(12, y - 9, 'N/A') + run(260, y - 9, String(it.qty));
    y -= h;
  }
  c += run(12, 191, 'SKU') + run(150, 191, 'Item Name') + run(255, 191, 'Qty.');
  for (const ry of rowsY) c += line(10, ry, 276, ry);
  for (const x of [10, 100, 250, 276]) c += line(x, 200, x, y);
  c += run(12, y - 20, 'For any query please connect with us:');
  return c;
}

async function labelPdf(labels) {
  const doc = await PDFDocument.create();
  for (const l of labels) {
    const page = doc.addPage([W, H]);
    const ref = doc.context.register(doc.context.flateStream(labelContent(l.awb, l.orderNo, l.items)));
    page.node.set(PDFName.of('Contents'), ref);
  }
  return doc.save();
}

const LABELS = [
  { awb: '1001', orderNo: 'IC-A', items: [{ name: 'Book X', qty: 1 }] },
  { awb: '1002', orderNo: 'IC-B', items: [{ name: 'Book Y', qty: 3 }] },
  { awb: '1003', orderNo: 'IC-C', items: [{ name: 'Book X', qty: 1 }, { name: ['The Long Wrapped', 'Title Z'], qty: 2 }] },
  { awb: '1004', orderNo: 'IC-D', items: [{ name: 'book x', qty: 2 }] },
];

// ── reading ─────────────────────────────────────────────────────────────────

test('reads order number and items from the ruled table, wrapped titles kept whole', async () => {
  const doc = await PDFDocument.load(await labelPdf([LABELS[2]]));
  const r = readPage(doc.getPages()[0]);
  assert.ok(r.texts.some((t) => t.t === '1003'));
  const p = parseLabel(r.texts, r.segs);
  assert.equal(p.orderNo, 'IC-C');
  assert.deepEqual(p.items, [{ title: 'Book X', qty: 1 }, { title: 'The Long Wrapped Title Z', qty: 2 }]);
  // The page frame is not content: the free band starts under the footer.
  assert.ok(r.contentBottom > 100 && r.contentBottom < 160, `contentBottom ${r.contentBottom}`);
});

test('A4 item tables with an Amount column after Qty. are read by their headers', () => {
  // The real top-left label of an A4 sheet, 14 Nov 2026 (coordinates as printed).
  const texts = [
    { x: 20, y: 637.2, t: 'SKU' }, { x: 119.7, y: 637.2, t: 'Item Name' }, { x: 242.4, y: 637.2, t: 'Qty.' }, { x: 258.5, y: 637.2, t: 'Amount' },
    { x: 20, y: 628.1, t: 'N/A' }, { x: 35.8, y: 628.1, t: 'Belonging: A Journey Of Love By Sonia Gandhi' }, { x: 247.6, y: 628.1, t: '1' }, { x: 264.1, y: 628.1, t: '₹639' },
    { x: 222.5, y: 618.9, t: 'Order Total' }, { x: 264.1, y: 618.9, t: '₹576' },
    { x: 18.7, y: 596.2, t: 'For any query please connect with us:' },
  ];
  const h = (x1, x2, y) => ({ x1, y1: y, x2, y2: y });
  const v = (x, y1, y2) => ({ x1: x, y1, x2: x, y2 });
  const segs = [h(19, 285.9, 643.9), h(19, 285.9, 634.7), h(19, 285.9, 625.6), h(19, 285.9, 616.4),
    v(19, 643.9, 616.4), v(34.8, 643.9, 625.6), v(241.4, 643.9, 625.6), v(257.5, 643.9, 616.4), v(285.9, 643.9, 616.4)];
  const p = parseLabel(texts, segs);
  assert.deepEqual(p.items, [{ title: 'Belonging: A Journey Of Love By Sonia Gandhi', qty: 1 }]);
});

test('no table grid means unread, not a guess', () => {
  const p = parseLabel([{ x: 255, y: 191, t: 'Qty.' }, { x: 260, y: 180, t: '2' }], []);
  assert.deepEqual(p.items, []);
  assert.match(p.unreadReason, /grid/);
});

// ── sorting ─────────────────────────────────────────────────────────────────

test('single-title groups by total books, biggest order first; mixed after; unread last', () => {
  const l = (awb, items) => ({ awb, items });
  const { ordered } = sortLabels([
    l('a', [{ title: 'Book X', qty: 1 }]),
    l('b', [{ title: 'Book Y', qty: 3 }]),
    l('c', [{ title: 'Book X', qty: 1 }, { title: 'Z', qty: 2 }]),
    l('d', [{ title: 'BOOK  x', qty: 2 }]),
    l('e', []),
    l('f', [{ title: 'Q', qty: 1 }, { title: 'R', qty: 1 }, { title: 'S', qty: 1 }, { title: 'T', qty: 1 }]),
  ]);
  // X and Y both total 3 books; X has more labels so it comes first.
  assert.deepEqual(ordered.map((x) => x.awb), ['d', 'a', 'b', 'f', 'c', 'e']);
  assert.deepEqual(ordered.map((x) => x.kind), ['single', 'single', 'single', 'mixed', 'mixed', 'unread']);
  assert.deepEqual(ordered.map((x) => x.n), [1, 2, 3, 4, 5, 6]);
});

test('same title twice in one order is one title, not a mixed order', () => {
  const { ordered } = sortLabels([{ awb: 'a', items: [{ title: 'Ikigai', qty: 1 }, { title: 'ikigai', qty: 1 }] }]);
  assert.equal(ordered[0].kind, 'single');
  assert.equal(ordered[0].units, 2);
});

test('helpers: WinAnsi-safe text and label ranges', () => {
  assert.equal(winAnsi('Ikigai — “Japanese” secret … ✓ हिंदी'), 'Ikigai - "Japanese" secret ...');
  assert.equal(rangeText([5, 1, 3, 2].map((n) => ({ n }))), '#1-3, #5');
});

// ── building ────────────────────────────────────────────────────────────────

const awbOn = (page) => readPage(page).texts.find((t) => /^100\d$/.test(t.t))?.t;

test('builds pick list, labels in packing order with stamps, blank page last', async () => {
  const bytes = await labelPdf(LABELS);
  const { pdf, summary } = await buildSortedLabels([{ bytes, awbs: LABELS.map((l) => l.awb) }], { date: new Date('2026-10-06T20:00:00Z') });
  assert.deepEqual({ ...summary, unread: summary.unread.length }, { labels: 4, units: 9, titles: 2, mixed: 1, unread: 0, unstamped: [] });

  const out = await PDFDocument.load(pdf);
  const pages = out.getPages();
  assert.equal(pages.length, 1 + 4 + 1);
  assert.deepEqual(pages.slice(1, 5).map(awbOn), ['1004', '1001', '1002', '1003']);
  // The source label survives untouched, and the stamp went on top of it.
  const p1 = await out.getPage(1);
  assert.ok(p1.node.Contents().asArray().length >= 2, 'stamp appended as its own content stream');
  assert.equal(readPage(pages[5]).texts.length, 0);
});

test('matches pages to AWBs by what is printed, so a reordered PDF still stamps the right label', async () => {
  // NimbusPost need not return pages in request order.
  const bytes = await labelPdf([LABELS[1], LABELS[0]]);
  const { pdf, summary } = await buildSortedLabels([{ bytes, awbs: ['1001', '1002'] }]);
  assert.equal(summary.labels, 2);
  const pages = (await PDFDocument.load(pdf)).getPages();
  // Book Y x3 (1002) sorts before Book X x1 (1001).
  assert.deepEqual(pages.slice(1, 3).map(awbOn), ['1002', '1001']);
});

test('refuses to build when a page does not show any AWB it was requested for, or repeats one', async () => {
  const bytes = await labelPdf(LABELS.slice(0, 2));
  await assert.rejects(buildSortedLabels([{ bytes, awbs: ['1002', '1009'] }]), /does not show AWB 1002/);
  const twice = await labelPdf([LABELS[0], LABELS[0]]);
  await assert.rejects(buildSortedLabels([{ bytes: twice, awbs: ['1001', '1002'] }]), /page 2 of a batch does not show AWB 1002/);
});

test('refuses to build when XpressBees returns the wrong number of pages', async () => {
  const bytes = await labelPdf(LABELS.slice(0, 2));
  await assert.rejects(buildSortedLabels([{ bytes, awbs: ['1001', '1002', '1003'] }]), /2 label pages for 3 AWBs/);
});

// ── A4 sheets (four labels each) ────────────────────────────────────────────

/** An A4 sheet with up to four labels, each drawn as the thermal one, shifted into its quarter inside a frame. */
async function a4Pdf(labels, { bottomDy = 14 } = {}) {
  const doc = await PDFDocument.create();
  const AW = 595.28; const AH = 841.89;
  // Real A4 labels are ~273 x 391 pt in a 298 x 421 quarter: scale the thermal drawing to that.
  const SX = 0.95; const SY = 0.9;
  const X = (x, dx) => (+x * SX + dx).toFixed(2); const Y = (y, dy) => (+y * SY + dy).toFixed(2);
  const shift = (content, dx, dy) => content
    .replace(/BT (-?[\d.]+) (-?[\d.]+) Td/g, (m, x, y) => `BT ${X(x, dx)} ${Y(y, dy)} Td`)
    .replace(/(-?[\d.]+) (-?[\d.]+) m (-?[\d.]+) (-?[\d.]+) l/g, (m, a, b, c, d) => `${X(a, dx)} ${Y(b, dy)} m ${X(c, dx)} ${Y(d, dy)} l`);
  for (let i = 0; i < labels.length; i += 4) {
    const page = doc.addPage([AW, AH]);
    let c = '';
    labels.slice(i, i + 4).forEach((l, k) => {
      const dx = (k % 2) * (AW / 2) + 12; const dy = k < 2 ? AH / 2 + 14 : bottomDy;   // top row first
      c += shift(labelContent(l.awb, l.orderNo, l.items), dx, dy);
    });
    page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.flateStream(c)));
  }
  return doc.save();
}

test('A4 sheets of four are cut into single labels, read, sorted and stamped like thermal ones', async () => {
  const LS = [...LABELS, { awb: '1005', orderNo: 'IC-E', items: [{ name: 'Book Y', qty: 1 }] }];
  const bytes = await a4Pdf(LS);
  const { PDFDocument: D } = require('pdf-lib');
  assert.equal((await D.load(bytes)).getPageCount(), 2);
  const { pdf, summary } = await buildSortedLabels([{ bytes, awbs: LS.map((l) => l.awb) }]);
  assert.equal(summary.labels, 5);
  assert.equal(summary.unread.length, 0);
  assert.deepEqual(summary.unstamped, []);
  const out = await D.load(pdf);
  // pick list + 5 labels + blank
  assert.equal(out.getPageCount(), 7);
  // Every label page, and the pick list, is 4 x 6 inches.
  for (let i = 0; i < out.getPageCount() - 1; i++) {
    const z = out.getPage(i).getSize();
    assert.deepEqual([z.width, z.height], [288, 432], `page ${i + 1}`);
  }
  // Each label page carries its own clip + transform: five distinct crops, not one shared page.
  const firstOps = (pg) => {
    const c = pg.node.Contents();
    const ref = c.asArray ? c.asArray()[0] : c;
    const raw = Buffer.from(out.context.lookup(ref).getContents());
    try { return require('node:zlib').inflateSync(raw).toString('latin1'); } catch { return raw.toString('latin1'); }
  };
  const firstRef = (pg) => { const c = pg.node.Contents(); return String(c.asArray ? c.asArray()[0] : c); };
  assert.equal(new Set([1, 2, 3, 4, 5].map((i) => firstRef(out.getPage(i)))).size, 5);
  // Four quarters of sheet 1 = four different crops (sheet 2's one label repeats a quarter).
  assert.equal(new Set([1, 2, 3, 4, 5].map((i) => firstOps(out.getPage(i)))).size, 4);
  assert.match(firstOps(out.getPage(1)), /cm[\s\S]*re[\s\S]*W[\s\S]*n/);
});

test('A4 labels whose frame crosses the halfway line are still cut by their own frame', async () => {
  // Bottom-row frames reaching above the sheet's halfway line, as real sheets nearly do (top at ~421 of 420.9).
  const bytes = await a4Pdf(LABELS, { bottomDy: 34 });
  const { summary } = await buildSortedLabels([{ bytes, awbs: LABELS.map((l) => l.awb) }]);
  assert.equal(summary.labels, 4);
  assert.equal(summary.unread.length, 0);
  assert.deepEqual(summary.unstamped, []);
});

test('an AWB on no A4 sheet stops the build', async () => {
  const bytes = await a4Pdf(LABELS.slice(0, 2));
  await assert.rejects(buildSortedLabels([{ bytes, awbs: ['1001', '1002', '1009'] }]), /1 are on none of them \(first: 1009\)/);
});

// ── endpoint: XpressBees panel API ──────────────────────────────────────────

function fakeXb({ total = 230, rejectFirst = 0, rejectAlways = false } = {}) {
  const calls = [];
  let rejects = rejectFirst;
  const recs = Array.from({ length: total }, (_, i) => ({ awb_number: String(5000 + i), ship_status: i % 2 ? 'pending pickup' : 'awaiting scan' }));
  const ucpFetch = async (path, opts) => {
    calls.push({ path, opts });
    if (rejectAlways || rejects > 0) { rejects--; return { httpStatus: 401, data: { message: 'Unauthorized' }, raw: '' }; }
    if (path === '/user/label/setting') return { httpStatus: 200, data: { data: { label_format: 'thermal' } } };
    if (path.startsWith('/shipment/list')) {
      const q = new URLSearchParams(path.split('?')[1]);
      const page = Number(q.get('page')); const limit = Number(q.get('limit'));
      return { httpStatus: 200, data: { data: { count: total, records: recs.slice((page - 1) * limit, page * limit) } } };
    }
    return { httpStatus: 200, data: { status: true, data: `https://xb-ucp-files-s3.xbees.in/labels/${calls.length}.pdf` } };
  };
  const logins = [];
  const login = async (o = {}) => { logins.push(!!o.force); return `tok${logins.length}`; };
  return { calls, ucpFetch, login, logins };
}

test('lists every Ready to Pickup shipment across pages, deduplicated', async () => {
  const xb = fakeXb({ total: 230 });
  const out = await endpoint.run({ days: 30, summaryOnly: true }, xb);
  assert.equal(out.awbs.length, 230);
  const lists = xb.calls.filter((c) => c.path.startsWith('/shipment/list'));
  assert.equal(lists.length, 3);
  const q = new URLSearchParams(lists[0].path.split('?')[1]);
  assert.equal(q.get('ship_status_in'), 'pending pickup,pickup reattempt,awaiting scan');
  assert.ok(Number(q.get('end_date')) - Number(q.get('start_date')) === 30 * 86400);
});

test('reads past 1,000 shipments (the panel stops at 500) and refuses rather than cut at the cap', async () => {
  const xb = fakeXb({ total: 1195 });
  const out = await endpoint.run({ days: 30, summaryOnly: true }, xb);
  assert.equal(out.awbs.length, 1195);
  const big = fakeXb({ total: 3001 });
  await assert.rejects(endpoint.run({ summaryOnly: true }, big), /More than 3000/);
});

test('Latest gives only labels not downloaded before; either scope records what it built', async () => {
  process.env.ADMIN_SECRET = process.env.ADMIN_SECRET || 'test-admin-key';
  const ready = ['1001', '1002'];
  const byAwb = Object.fromEntries(LABELS.map((l) => [l.awb, l]));
  const deps = {
    login: async () => 'tok',
    ucpFetch: async (path, opts) => {
      if (path === '/user/label/setting') return { httpStatus: 200, data: { data: { label_format: 'thermal' } } };
    if (path.startsWith('/shipment/list')) {
        const q = new URLSearchParams(path.split('?')[1]);
        const recs = Number(q.get('page')) === 1 ? ready.map((a) => ({ awb_number: a, ship_status: 'pending pickup' })) : [];
        return { httpStatus: 200, data: { data: { records: recs } } };
      }
      return { httpStatus: 200, data: { status: true, data: `https://xb-ucp-files-s3.xbees.in/labels/${opts.body.awbs.replace(/,/g, '_')}.pdf` } };
    },
    fetch: async (u) => {
      const awbs = u.match(/labels\/([\d_]+)\.pdf$/)[1].split('_');
      const bytes = await labelPdf(awbs.map((a) => byAwb[a]));
      return { ok: true, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
    },
  };
  const store = {};
  deps.kv = { get: async (k) => store[k] || null, put: async (k, v) => { store[k] = v; } };
  const ev = (scope, format) => ({ httpMethod: 'GET', headers: { 'x-admin-key': process.env.ADMIN_SECRET },
    queryStringParameters: { ...(scope && { scope }), ...(format && { format }) } });
  const count = (r) => Number(r.headers.get('X-Label-Count'));

  // Nothing downloaded yet: latest = everything waiting.
  let res = await endpoint.handle(ev('latest', 'json'), deps);
  assert.equal(JSON.parse(res.body).labels, 2);
  res = await endpoint.handle(ev('latest'), deps);
  assert.equal(count(res), 2);
  assert.match(res.headers.get('Content-Disposition'), /xpressbees_labels_latest_2_sorted_/);

  // Same batch again: nothing new, said plainly; All still prints them.
  res = await endpoint.handle(ev('latest'), deps);
  assert.match(JSON.parse(res.body).message, /No new XpressBees labels since the last download\. 2 are still waiting/);
  res = await endpoint.handle(ev('all'), deps);
  assert.equal(count(res), 2);

  // A new booking: latest gives just it; All (and the default) gives all three.
  ready.push('1004');
  const sum = JSON.parse((await endpoint.handle(ev('latest', 'json'), deps)).body);
  assert.deepEqual([sum.labels, sum.ready, sum.downloaded_before], [1, 3, 2]);
  res = await endpoint.handle(ev(null), deps);
  assert.equal(count(res), 3);
  res = await endpoint.handle(ev('latest'), deps);
  assert.match(JSON.parse(res.body).message, /No new/, 'the default (all) download marked 1004 too');

  // An unreadable list never hides a label.
  deps.kv = { get: async () => { throw new Error('kv down'); }, put: async () => {} };
  res = await endpoint.handle(ev('latest'), deps);
  assert.equal(count(res), 3);
});

test('reverse pickups (REVERSE / R- order ids) are left out of the labels', async () => {
  const xb = fakeXb({ total: 5 });
  const recs = [
    { awb_number: '1', order_id: 'IC-20261111-AAAAA', order_payment_type: 'COD', ship_status: 'pending pickup' },
    { awb_number: '2', order_id: 'R-R-20261110-RAEZ7', order_payment_type: 'REVERSE', ship_status: 'pending pickup' },
    { awb_number: '3', order_id: 'IC-CW-20261113-HYTFU', order_payment_type: 'PREPAID', ship_status: 'pending pickup' },
    { awb_number: '4', order_id: 'R-R-CW-20261107-52YX9', order_payment_type: 'PREPAID', ship_status: 'pending pickup' },
    { awb_number: '5', order_id: 'IC-20261111-BBBBB', order_payment_type: 'reverse', ship_status: 'pending pickup' },
  ];
  const out = await endpoint.run({ summaryOnly: true }, { ...xb,
    ucpFetch: async () => ({ httpStatus: 200, data: { data: { records: recs } } }) });
  assert.deepEqual(out.awbs, ['1', '3']);
  assert.equal(out.reverseSkipped, 3);
});

test('a part-written label PDF is fetched again, then the batch re-asked, before giving up', async () => {
  const { lib } = require('../admin-xpressbees-labels');
  const full = await labelPdf(LABELS.slice(0, 3));
  const short = await labelPdf(LABELS.slice(0, 1));
  const awbs = ['1001', '1002', '1003'];
  const call = async () => ({ httpStatus: 200, data: { status: true, data: 'https://shipment.xpressbees.com/assets/labels/x.pdf' } });
  const opts = { waits: [1, 1], sleep: async () => {} };
  const serve = (list) => { let n = 0; return async () => { const b = list[Math.min(n++, list.length - 1)];
    return b === 404 ? { ok: false, status: 404 } : { ok: true, arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) }; }; };

  // Short, then a truncated file, then complete: returned on the third try.
  let bytes = await lib.labelPdf(call, awbs, serve([short, full.slice(0, 200), full]), opts);
  assert.equal(await lib.pageCount(bytes), 3);
  // Not there yet (404) counts as "wait", not a failure.
  bytes = await lib.labelPdf(call, awbs, serve([404, full]), opts);
  assert.equal(await lib.pageCount(bytes), 3);
  // Short for the first link's three tries, complete on the fresh ask.
  let asks = 0;
  const counting = async () => { asks++; return call(); };
  bytes = await lib.labelPdf(counting, awbs, serve([short, short, short, full]), opts);
  assert.equal(asks, 2);
  // Never complete: a plain error with the counts.
  await assert.rejects(lib.labelPdf(call, awbs, serve([short]), opts), /returned 1 label pages for 3 AWBs even after waiting/);
});

test('re-logs in once on a 401, and says plainly when the panel refuses the API login', async () => {
  const once = fakeXb({ total: 3, rejectFirst: 1 });
  const ok = await endpoint.run({ summaryOnly: true }, once);
  assert.equal(ok.awbs.length, 3);
  assert.deepEqual(once.logins, [false, true]);

  const never = fakeXb({ total: 3, rejectAlways: true });
  await assert.rejects(endpoint.run({ summaryOnly: true }, never), /refused the API login/);
});

test('asks for labels 50 AWBs at a time and refuses a label URL off the XpressBees domain', async () => {
  const xb = fakeXb({ total: 120 });
  const fetched = [];
  // Stop at the PDF download: the label fetches are what is under test here.
  const err = await endpoint.run({}, { ...xb, fetch: async (u) => { fetched.push(u); throw new Error('stop'); } }).catch((e) => e);
  assert.match(err.message, /stop/);
  const label = xb.calls.find((c) => c.path === '/ship/assets/label');
  assert.equal(label.opts.method, 'POST');
  assert.equal(label.opts.body.awbs.split(',').length, 50);
  assert.match(fetched[0], /^https:\/\/xb-ucp-files-s3\.xbees\.in\//);

  const evil = fakeXb({ total: 1 });
  const orig = evil.ucpFetch;
  evil.ucpFetch = async (p, o) => (p === '/ship/assets/label'
    ? { httpStatus: 200, data: { status: true, data: 'https://evil.example/x.pdf' } } : orig(p, o));
  await assert.rejects(endpoint.run({}, { ...evil, fetch: async () => assert.fail('must not fetch') }), (e) => e.code === 'NEW_LABEL_HOST' && /evil\.example/.test(e.message));
});

// ── WhatsApp send to the packing team ───────────────────────────────────────

const { _test: send } = require('../xpressbees-labels-send-scheduled');

/** XpressBees with `awbs` ready, whose label PDFs are synthetic labels for exactly the AWBs asked. */
function xbWithLabels(awbs) {
  const asked = [];
  return {
    asked,
    login: async () => 'tok',
    ucpFetch: async (path, opts) => {
      if (path === '/user/label/setting') return { httpStatus: 200, data: { data: { label_format: 'thermal' } } };
    if (path.startsWith('/shipment/list')) {
        const page = Number(new URLSearchParams(path.split('?')[1]).get('page'));
        return { httpStatus: 200, data: { data: { records: page === 1 ? awbs.map((a) => ({ awb_number: a, ship_status: 'pending pickup' })) : [] } } };
      }
      asked.push(opts.body.awbs);
      return { httpStatus: 200, data: { status: true, data: `https://xb-ucp-files-s3.xbees.in/labels/${opts.body.awbs}.pdf` } };
    },
    fetch: async (url) => {
      const list = decodeURIComponent(url.split('/labels/')[1].replace('.pdf', '')).split(',');
      const bytes = await labelPdf(list.map((a, i) => ({ awb: a, orderNo: `IC-${a}`, items: [{ name: `Book ${i % 2}`, qty: 1 }] })));
      return { ok: true, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
    },
  };
}

function fakeKv(init = {}) {
  const store = new Map(Object.entries(init));
  return { store, get: async (k) => store.get(k) ?? null, put: async (k, v) => { store.set(k, v); } };
}

function fakeWa({ template = true, document = true } = {}) {
  const sent = [];
  return {
    sent,
    uploadMedia: async () => ({ ok: true, id: 'm1' }),
    sendWhatsApp: async (o) => { sent.push({ kind: 'template', ...o }); return template ? { ok: true } : { ok: false, data: { error: { message: 'Template name does not exist' } } }; },
    sendDocument: async (to, o) => { sent.push({ kind: 'document', to, ...o }); return document ? { ok: true } : { ok: false, data: { error: { message: 'Re-engagement message' } } }; },
  };
}

test('sends only labels not sent before, and remembers them once delivered', async () => {
  const kv = fakeKv({ [send.SENT_KEY]: JSON.stringify({ 1001: new Date().toISOString() }) });
  const wa = fakeWa();
  const xb = xbWithLabels(['1001', '1002', '1003']);
  const r = await send.sendLabels({}, { kv, wa, courier: xb, phones: ['919811690850', '919718883454'] });
  assert.equal(r.sent, true);
  assert.equal(r.labels, 2);
  assert.deepEqual(xb.asked, ['1002,1003']);
  assert.equal(wa.sent.filter((s) => s.kind === 'template').length, 2);
  assert.equal(wa.sent[0].headerDocument.id, 'm1');
  assert.deepEqual(Object.keys(JSON.parse(kv.store.get(send.SENT_KEY))).sort(), ['1001', '1002', '1003']);

  // Next run: nothing new, nothing sent.
  const again = await send.sendLabels({}, { kv, wa: fakeWa(), courier: xbWithLabels(['1001', '1002', '1003']), phones: ['919811690850'] });
  assert.equal(again.sent, false);
  assert.equal(again.reason, 'no new labels');
});

test('falls back to a plain PDF without the template; marks nothing when no number got it', async () => {
  const kv = fakeKv();
  const viaDoc = await send.sendLabels({}, { kv, wa: fakeWa({ template: false }), courier: xbWithLabels(['1001']), phones: ['919811690850'] });
  assert.equal(viaDoc.whatsapp[0].via, 'document');
  assert.equal(viaDoc.marked, true);

  const kv2 = fakeKv();
  const none = await send.sendLabels({}, { kv: kv2, wa: fakeWa({ template: false, document: false }), courier: xbWithLabels(['1001']), phones: ['919811690850'] });
  assert.equal(none.sent, false);
  assert.match(none.whatsapp[0].error, /24 h/);
  assert.equal(kv2.store.size, 0, 'a failed send is retried next run');
});

test('dry run sends nothing; all=true includes labels sent before', async () => {
  const kv = fakeKv({ [send.SENT_KEY]: JSON.stringify({ 1001: new Date().toISOString() }) });
  const wa = fakeWa();
  const dry = await send.sendLabels({ dryRun: true }, { kv, wa, courier: xbWithLabels(['1001', '1002']), phones: ['919811690850'] });
  assert.deepEqual({ ready: dry.ready, new_labels: dry.new_labels, already_sent: dry.already_sent }, { ready: 2, new_labels: 1, already_sent: 1 });
  assert.equal(wa.sent.length, 0);
  const xb = xbWithLabels(['1001', '1002']);
  await send.sendLabels({ all: true }, { kv, wa, courier: xb, phones: ['919811690850'] });
  assert.deepEqual(xb.asked, ['1001,1002']);
});

test('no phones configured: nothing is built or sent', async () => {
  const r = await send.sendLabels({}, { kv: fakeKv(), wa: fakeWa(), courier: xbWithLabels(['1001']), phones: [] });
  assert.equal(r.sent, false);
});

// ── NimbusPost: the panel API and the WhatsApp send ─────────────────────────

const { _test: np } = require('../admin-nimbuspost-labels');
const { _test: npSend } = require('../nimbuspost-labels-send-scheduled');

/** NimbusPost Partner API with `awbs` in the Pickups tab (order id = 'S' + awb); label PDFs come back REVERSED. */
function fakeNp(awbs, { extra = [], labelUrl = null, rejectAlways = false } = {}) {
  const calls = [];
  const recs = [
    ...awbs.map((a, i) => ({ order_id: `S${a}`, status_tab: 'ready_to_ship',
      shipment: { awb: a, courier_name: 'DTDC Surface', created_at: new Date(Date.UTC(2026, 10, 1) - i * 60000).toISOString() } })),
    ...extra,
  ];
  return {
    calls,
    v2Fetch: async (path, opts = {}) => {
      calls.push({ path, opts });
      if (rejectAlways) return { httpStatus: 401, data: { success: false, error: { detail: 'invalid api key' } } };
      if (path.startsWith('/v2/orders')) {
        const q = new URLSearchParams(path.split('?')[1]);
        const limit = Number(q.get('limit'));
        const from = Number(q.get('cursor') || 0);
        const page = recs.slice(from, from + limit);
        const next = from + limit < recs.length ? String(from + limit) : null;
        return { httpStatus: 200, data: { success: true, data: page, meta: { pagination: { next_cursor: next, limit } } } };
      }
      const ids = opts.body.order_ids;
      return { httpStatus: 200, data: { success: true, data: { url: labelUrl || `https://labels.nimbuspost.com/bulk/${ids.join(',')}.pdf`, pageCount: ids.length } } };
    },
    fetch: async (url) => {
      const ids = decodeURIComponent(url.split('/bulk/')[1].replace('.pdf', '')).split(',');
      const bytes = await labelPdf(ids.reverse().map((id, i) => ({ awb: id.slice(1), orderNo: `IC-${id}`, items: [{ name: `Book ${i % 2}`, qty: 1 }] })));
      return { ok: true, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
    },
  };
}

test('NimbusPost: lists the Pickups tab across cursor pages, oldest first, skipping other tabs and unbooked rows', async () => {
  const awbs = Array.from({ length: 230 }, (_, i) => `7D${1000 + i}`);
  const n = fakeNp(awbs, { extra: [
    { order_id: 'X1', status_tab: 'in_transit', shipment: { awb: '9999' } },
    { order_id: 'X2', status_tab: 'ready_to_ship', shipment: { awb: '' } },
  ] });
  const out = await np.run({ summaryOnly: true }, n);
  assert.equal(out.awbs.length, 230);
  assert.equal(out.awbs[0], '7D1229', 'oldest booking first');
  const lists = n.calls.filter((c) => c.path.startsWith('/v2/orders'));
  assert.equal(lists.length, 2);
  const q = new URLSearchParams(lists[0].path.split('?')[1]);
  assert.equal(q.get('order_status'), 'ready_to_ship');
  assert.equal(q.get('has_shipment'), 'true');
});

test('NimbusPost: labels by order id 50 at a time, pages matched by AWB; a refused key is said plainly', async () => {
  const awbs = Array.from({ length: 60 }, (_, i) => `7D${1000 + i}`);
  const n = fakeNp(awbs);
  const out = await np.run({}, n);
  assert.equal(out.summary.labels, 60);
  const label = n.calls.filter((c) => c.path === '/v2/shipments/labels');
  assert.deepEqual(label.map((c) => c.opts.body.order_ids.length), [50, 10]);
  assert.equal(label[0].opts.method, 'POST');
  assert.equal(label[0].opts.body.order_ids[0], 'S7D1059');

  const bad = fakeNp(['7D1'], { labelUrl: 'http://insecure.example/x.pdf' });
  await assert.rejects(np.run({}, { ...bad, fetch: async () => assert.fail('must not fetch') }), /label download failed/);
  await assert.rejects(np.run({ summaryOnly: true }, fakeNp(['7D1'], { rejectAlways: true })), /refused the API key/);
});

test('NimbusPost: WhatsApp send uses its own sent list and names the courier', async () => {
  assert.equal(npSend.SENT_KEY, 'np-labels-sent:v1');
  assert.notEqual(npSend.SENT_KEY, send.SENT_KEY);
  const kv = fakeKv({ [npSend.SENT_KEY]: JSON.stringify({ '7D1': new Date().toISOString() }) });
  const wa = fakeWa();
  const r = await npSend.sendLabels({}, { kv, wa, courier: fakeNp(['7D1', '7D2', '7D3']), phones: ['919811690850'] });
  assert.equal(r.sent, true);
  assert.equal(r.labels, 2);
  assert.match(wa.sent[0].params[0], /\(NimbusPost\)$/);
  assert.match(wa.sent[0].headerDocument.filename, /^nimbuspost_labels_2_sorted_/);
  assert.deepEqual(Object.keys(JSON.parse(kv.store.get(npSend.SENT_KEY))).sort(), ['7D1', '7D2', '7D3']);
});

// NimbusPost's new labels are one picture each, with no text.
async function picturePdf(n) {
  const doc = await PDFDocument.create();
  for (let i = 0; i < n; i++) {
    const page = doc.addPage([283.9, 426]);
    page.drawRectangle({ x: 10, y: 10, width: 50, height: 50 });
  }
  return doc.save();
}

test('NimbusPost: picture-only labels come back unsorted, page count checked', async () => {
  const awbs = ['7D1', '7D2', '7D3'];
  const n = fakeNp(awbs);
  n.fetch = async () => { const b = await picturePdf(3); return { ok: true, arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) }; };
  const out = await np.run({}, n);
  assert.equal(out.summary.unsorted, true);
  assert.equal(out.summary.labels, 3);
  assert.equal((await PDFDocument.load(out.pdf)).getPageCount(), 3);

  n.fetch = async () => { const b = await picturePdf(2); return { ok: true, arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) }; };
  await assert.rejects(np.run({}, n), /2 label pages for 3 (AWBs|orders)/);
});

// ── picture labels in a bulk file: their books come from our order ──────────

const { _test: orderLabel } = require('../admin-order-label');
const textOf = (page) => readPage(page).texts.map((t) => t.t).join(' ');
/** What pdf-lib itself wrote on a page (hex strings), which readPage does not read. */
const written = (page) => {
  const { PDFArray, decodePDFRawStream } = require('pdf-lib');
  const c = page.node.Contents();
  const streams = c instanceof PDFArray ? c.asArray().map((r) => page.doc.context.lookup(r)) : [c];
  const raw = streams.map((s) => Buffer.from(decodePDFRawStream(s).decode()).toString('latin1')).join('\n');
  return [...raw.matchAll(/<([0-9A-Fa-f]+)>\s*Tj/g)].map((m) => Buffer.from(m[1], 'hex').toString('latin1')).join(' | ');
};
const picks = [
  { awb: '7D1', order: 'IC-20261220-AAAAA', courier: 'DTDC Surface', items: [{ title: 'Book X', qty: 1 }, { title: 'किताब Book Z', qty: 2 }] },
  { awb: '7D2', order: 'IC-CW-20261221-BBBBB-N2', courier: 'Delhivery', items: [{ title: 'Book X', qty: 1 }] },
  { awb: '7D3', order: 'IC-20261222-CCCCC', courier: 'Delhivery', items: [{ title: 'Book X', qty: 1 }] },
];
const pictures = (readable = {}) => {
  const n = fakeNp([...picks.map((p) => p.awb), ...Object.keys(readable)]);
  const all = n.v2Fetch;
  n.v2Fetch = async (path, opts = {}) => {
    const r = await all(path, opts);
    const want = path.startsWith('/v2/orders') ? new URLSearchParams(path.split('?')[1]).get('awb') : null;
    if (want) r.data.data = r.data.data.filter((x) => x.shipment.awb === want);
    return r;
  };
  n.fetch = async (url) => {
    const awb = decodeURIComponent(url).split('/bulk/S')[1].replace('.pdf', '');
    const b = readable[awb] ? await labelPdf([{ awb, orderNo: `IC-${awb}`, items: readable[awb] }]) : await picturePdf(1);
    return { ok: true, arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) };
  };
  return n;
};

test('bulk: picture labels get a pick list by order code, placed before the labels', async () => {
  const got = await orderLabel.bulkLabels([...picks, { awb: '9001', order: 'IC-20261223-DDDDD', courier: 'DTDC' }], pictures({ 9001: [{ name: 'Book Y', qty: 2 }] }));
  const pages = (await PDFDocument.load(got.pdf)).getPages();
  assert.equal(pages.length, 6, 'pick list, pick list by code, 1 readable label, 3 pictures');
  assert.match(written(pages[0]), /PICK LIST .* - 1 labels - 2 books/);
  const extra = written(pages[1]);
  assert.match(extra, /LAST 3 LABELS, by order code - 5 books/);
  assert.match(extra, /BBBBB-N2, \| CCCCC/, 'the two orders of one book share a row');
  assert.match(extra, /AAAAA \| 3x \| 1 x Book X; 2 x Book Z/, 'letters the font lacks are left out, not an error');
  assert.match(textOf(pages[2]), /9001/);
  assert.deepEqual([got.summary.labels, got.summary.units, got.summary.image_units], [1, 2, 5]);
  assert.deepEqual(got.summary.image_only, ['IC-CW-20261221-BBBBB-N2', 'IC-20261222-CCCCC', 'IC-20261220-AAAAA'], 'the pictures follow in the order of their list');
});

test('bulk: pictures alone, and pictures whose books are not known', async () => {
  const alone = await orderLabel.bulkLabels(picks, pictures());
  const pages = (await PDFDocument.load(alone.pdf)).getPages();
  assert.equal(pages.length, 4);
  assert.match(written(pages[0]), /LAST 3 LABELS/);
  const plain = await orderLabel.bulkLabels(picks.map(({ items, ...p }) => p), pictures());
  assert.deepEqual([(await PDFDocument.load(plain.pdf)).getPageCount(), plain.summary.image_units], [3, 0], 'as before when nobody says which books');
});
