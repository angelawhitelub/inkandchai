/**
 * The daily "books to order" list as a PDF (restock-alert-scheduled): one row
 * per book waiting in orders no courier has picked up, most copies first.
 * Text is folded to Latin-1 like the Not Picked Up PDF (pdfSafe).
 */
const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');
const { pdfSafe } = require('./not-picked-up-pdf');
const { CLASS_LABEL } = require('./stock-health');

const PAGE_W = 842;   // A4 landscape
const PAGE_H = 595;
const MARGIN = 24;
const SIZE = 7.5;
const LINE = 9.5;

const COLS = [
  { key: 'n', title: '#', w: 22 },
  { key: 'title', title: 'Book', w: 318 },
  { key: 'copies', title: 'Copies', w: 40, right: true },
  { key: 'orders', title: 'Orders', w: 40, right: true },
  { key: 'no_awb', title: 'No AWB', w: 40, right: true },
  { key: 'oldest', title: 'Oldest', w: 40, right: true },
  { key: 'record', title: 'Stock record', w: 96 },
  { key: 'missing', title: 'Missing', w: 46, right: true },
  { key: 'picked', title: 'Picked up', w: 50, right: true },
  { key: 'pickup', title: 'Usual', w: 40, right: true },
  { key: 'source', title: 'Order from', w: 62 },
];

const pct = (v) => (v == null ? '-' : `${v}%`);

function cellsFor(r, i) {
  return {
    n: String(i + 1),
    title: r.title,
    copies: String(r.copies),
    orders: String(r.orders),
    no_awb: String(Math.max(0, r.orders - r.booked)),
    oldest: `${r.oldest_days}d`,
    record: CLASS_LABEL[r.class] || r.class || '',
    missing: pct(r.missing_rate),
    picked: pct(r.pickup_rate),
    pickup: r.pickup_median_days == null ? '-' : `${r.pickup_median_days}d`,
    source: r.source === 'Publisher' ? 'Publisher' : 'Amazon/other',
  };
}

function wrap(font, text, width, maxLines) {
  const words = pdfSafe(text).split(' ').filter(Boolean);
  const lines = [];
  let cur = '';
  const fits = (s) => font.widthOfTextAtSize(s, SIZE) <= width;
  for (const word of words) {
    const next = cur ? `${cur} ${word}` : word;
    if (fits(next)) cur = next;
    else { if (cur) lines.push(cur); cur = word; }
  }
  if (cur) lines.push(cur);
  if (lines.length > maxLines) {
    const kept = lines.slice(0, maxLines);
    let last = kept[maxLines - 1];
    while (last && !fits(`${last}...`)) last = last.slice(0, -1);
    kept[maxLines - 1] = `${last}...`;
    return kept;
  }
  return lines.length ? lines.map((l) => { let s = l; while (s.length > 1 && !fits(s)) s = s.slice(0, -1); return s; }) : [''];
}

/**
 * rows: restockList() output. Returns { bytes, count, copies, oldestDays }.
 */
async function buildRestockPdf(rows, { minDays = 2, generatedAt = new Date() } = {}) {
  const doc = await PDFDocument.create();
  doc.setTitle('Books to order');
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const grey = rgb(0.4, 0.4, 0.4);
  const red = rgb(0.75, 0.15, 0.15);

  const copies = rows.reduce((n, r) => n + r.copies, 0);
  const oldestDays = rows.reduce((n, r) => Math.max(n, r.oldest_days), 0);
  const when = generatedAt.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

  const pages = [];
  let page;
  let y;
  const header = () => {
    page = doc.addPage([PAGE_W, PAGE_H]);
    pages.push(page);
    y = PAGE_H - MARGIN;
    if (pages.length === 1) {
      page.drawText('Ink & Chai - books to order', { x: MARGIN, y: y - 12, size: 14, font: bold });
      page.drawText(pdfSafe(`Generated ${when} IST`), { x: MARGIN, y: y - 26, size: 8, font, color: grey });
      page.drawText(pdfSafe(`${rows.length} books, ${copies} copies, waiting in orders no courier has picked up (waiting ${minDays}+ days, or a book we are often short of). Oldest: ${oldestDays} days. Most copies first.`),
        { x: MARGIN, y: y - 38, size: 8.5, font });
      page.drawText(pdfSafe('Missing = customers who said the book never came, per delivery. Picked up = share of the last 60 days\' orders a courier took. Usual = median days from order to pickup. Order from = Publisher when the book has the Publisher Sourced badge.'),
        { x: MARGIN, y: y - 50, size: 7, font, color: grey });
      y -= 62;
    }
    let x = MARGIN;
    page.drawRectangle({ x: MARGIN, y: y - 12, width: PAGE_W - 2 * MARGIN, height: 13, color: rgb(0.92, 0.92, 0.92) });
    for (const c of COLS) {
      const w = bold.widthOfTextAtSize(c.title, SIZE);
      page.drawText(c.title, { x: c.right ? x + c.w - 4 - w : x + 2, y: y - 9, size: SIZE, font: bold });
      x += c.w;
    }
    y -= 15;
  };
  header();
  if (!rows.length) page.drawText('Nothing is waiting: every order has been picked up.', { x: MARGIN, y: y - 10, size: 9, font });

  rows.forEach((r, i) => {
    const cells = cellsFor(r, i);
    const lines = Object.fromEntries(COLS.map((c) => [c.key, wrap(font, cells[c.key], c.w - 6, c.key === 'title' ? 2 : 1)]));
    const height = Math.max(...Object.values(lines).map((l) => l.length)) * LINE + 4;
    if (y - height < MARGIN + 14) header();
    let x = MARGIN;
    for (const c of COLS) {
      lines[c.key].forEach((text, li) => {
        const f = c.key === 'copies' || (c.key === 'record' && r.class === 'short') ? bold : font;
        const w = f.widthOfTextAtSize(text, SIZE);
        page.drawText(text, {
          x: c.right ? x + c.w - 4 - w : x + 2, y: y - 8 - li * LINE, size: SIZE, font: f,
          color: (c.key === 'oldest' && r.oldest_days >= 7) || (c.key === 'record' && r.class === 'short') ? red : undefined,
        });
      });
      x += c.w;
    }
    y -= height;
    page.drawLine({ start: { x: MARGIN, y: y + 1 }, end: { x: PAGE_W - MARGIN, y: y + 1 }, thickness: 0.3, color: rgb(0.8, 0.8, 0.8) });
  });

  pages.forEach((p, i) => p.drawText(`Page ${i + 1} of ${pages.length}`, { x: PAGE_W - MARGIN - 60, y: MARGIN - 12, size: 7, font, color: grey }));
  return { bytes: await doc.save(), count: rows.length, copies, oldestDays };
}

/** The same rows as CSV, for a spreadsheet. */
function restockCsv(rows) {
  const q = (v) => { const s = String(v == null ? '' : v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const head = ['Book', 'Copies needed', 'Orders waiting', 'AWB booked', 'No AWB yet', 'Oldest wait (days)', 'Stuck 3+ days', 'Stock record', 'Missing %', 'Picked up % (60 d)', 'Usual days to pickup', 'Delivered (all time)', 'Order from', 'Link'];
  const body = rows.map((r) => [r.title, r.copies, r.orders, r.booked, Math.max(0, r.orders - r.booked), r.oldest_days, r.stuck,
    CLASS_LABEL[r.class] || r.class, r.missing_rate == null ? '' : r.missing_rate, r.pickup_rate == null ? '' : r.pickup_rate,
    r.pickup_median_days == null ? '' : r.pickup_median_days, r.delivered, r.source === 'Publisher' ? 'Publisher' : 'Amazon/other',
    r.slug ? `https://inkandchai.in/product/${r.slug}` : ''].map(q).join(','));
  return `﻿${[head.join(','), ...body].join('\n')}\n`;
}

module.exports = { buildRestockPdf, restockCsv, _test: { cellsFor } };
