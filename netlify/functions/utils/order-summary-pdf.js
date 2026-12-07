'use strict';

/**
 * "Order Summary Report" PDF -- the layout of the packing program's
 * Python/order_summary.py (reportlab), drawn with pdf-lib so the admin can
 * build it in one click (admin-pickup-report-pdf.js):
 *
 *   title, "N orders | U total units | ! L unshipped > 3 days - action needed"
 *   Product Totals: Product Name / SKU / Orders / Alone / With others / Total Qty,
 *     most copies first (navy header, striped rows)
 *   page break
 *   Order mix: single 1 copy / same product several copies / mixed
 *   Orders: late ones first (oldest first), then most copies first; PREPAID
 *     badge red, LATE Nd badge, late rows pink, prepaid rows faint pink
 *
 * Input orders: [{ order_id, order_date (YYYY-MM-DD), payment_mode, panel,
 *   courier, awb, items: [{ name, sku, qty }] }]
 *
 * Helvetica only draws Latin-1: a Hindi/Urdu title is shown by its romanised
 * slug with a * (order-report-pdf displayTitle), else folded to "?".
 */

const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');
const { displayTitle, safe, latinOnly } = require('./order-report-pdf');

const MM = 72 / 25.4;
const W = 595.28; const H = 841.89; const M = 15 * MM;      // A4, 15 mm margins
const SIZE = 9; const LEAD = 11; const PAD = 4;
const LATE_THRESHOLD_DAYS = 3;
const MAX_ORDERS = 5000;

const hex = (h) => rgb(parseInt(h.slice(1, 3), 16) / 255, parseInt(h.slice(3, 5), 16) / 255, parseInt(h.slice(5, 7), 16) / 255);
const C = {
  navy: hex('#1f3a5f'), grid: hex('#aaaaaa'), stripe: hex('#f4f6fa'), red: hex('#c62828'), darkRed: hex('#b71c1c'),
  late: hex('#ffe5e5'), prepaid: hex('#fff4f4'), grey: hex('#555555'), rule: hex('#888888'), faint: hex('#cccccc'),
  ink: rgb(0, 0, 0), white: rgb(1, 1, 1), dim: hex('#666666'),
};

const istDay = (d) => new Date(d).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

function ageDays(orderDate, now) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(orderDate || ''));
  if (!m) return null;
  const today = istDay(now);
  return Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${m[1]}-${m[2]}-${m[3]}T00:00:00Z`)) / 86400e3);
}

/** Merges each order's lines by title and works out lateness, as order_summary.summarize does. */
function prepare(raw, now) {
  return (Array.isArray(raw) ? raw : []).slice(0, MAX_ORDERS).map((o) => {
    const items = new Map();
    for (const i of Array.isArray(o.items) ? o.items : []) {
      const name = displayTitle(i.name || i.title || '', i.slug);
      const qty = Math.max(0, parseInt(i.qty, 10) || 0);
      if (!name) continue;
      const slot = items.get(name) || { sku: '', qty: 0 };
      slot.sku = slot.sku || String(i.sku || '');
      slot.qty += qty;
      items.set(name, slot);
    }
    const age = ageDays(o.order_date, now);
    return {
      order_id: String(o.order_id || ''), order_date: String(o.order_date || ''),
      payment_mode: String(o.payment_mode || ''), panel: String(o.panel || ''),
      courier: String(o.courier || ''), awb: String(o.awb || ''),
      items, age, late: age != null && age > LATE_THRESHOLD_DAYS,
      units: [...items.values()].reduce((s, i) => s + i.qty, 0),
    };
  }).filter((o) => o.order_id);
}

function aggregateProducts(orders) {
  const totals = new Map();
  for (const o of orders) {
    const alone = o.items.size === 1;
    for (const [name, info] of o.items) {
      const t = totals.get(name) || { sku: '', qty: 0, order_count: 0, alone: 0, with_others: 0 };
      t.sku = t.sku || info.sku;
      t.qty += info.qty;
      t.order_count += 1;
      t[alone ? 'alone' : 'with_others'] += 1;
      totals.set(name, t);
    }
  }
  return [...totals.entries()].sort((a, b) => b[1].qty - a[1].qty);
}

const MIX = [['single', 'Single product, 1 copy'], ['same_multi', 'Same product, multiple copies'],
  ['mixed', 'Mixed products (2+ different)'], ['no_items', 'No products listed']];
const mixType = (o) => (!o.items.size ? 'no_items' : o.items.size > 1 ? 'mixed' : o.units > 1 ? 'same_multi' : 'single');

/** Late first (oldest first), then most copies first -- order_summary.build_pdf's sort. */
const sortOrders = (orders) => [...orders].sort((a, b) => (a.late ? 0 : 1) - (b.late ? 0 : 1)
  || (a.late ? (b.age || 0) - (a.age || 0) : b.units - a.units));

function wrap(font, text, width, size = SIZE) {
  const words = safe(text).split(' ').filter(Boolean);
  const lines = []; let cur = '';
  const fits = (s) => font.widthOfTextAtSize(s, size) <= width;
  for (let w of words) {
    while (!fits(w) && w.length > 1) {
      let cut = w.length - 1;
      while (cut > 1 && !fits(w.slice(0, cut))) cut -= 1;
      if (cur) { lines.push(cur); cur = ''; }
      lines.push(w.slice(0, cut)); w = w.slice(cut);
    }
    const next = cur ? `${cur} ${w}` : w;
    if (fits(next)) cur = next; else { if (cur) lines.push(cur); cur = w; }
  }
  if (cur) lines.push(cur);
  return lines.length ? lines : [''];
}

async function buildOrderSummaryPdf({ orders: raw, title = 'Order Summary Report', subtitle = '', notes = [], now = new Date() } = {}) {
  const orders = prepare(raw, now);
  const doc = await PDFDocument.create();
  doc.setTitle(title);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const when = now.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' });

  let page; let y; let pageNo = 0;
  const pages = [];
  const newPage = () => { page = doc.addPage([W, H]); pages.push(page); pageNo += 1; y = H - M; };
  const text = (s, x, yy, f = font, size = SIZE, color = C.ink) => page.drawText(safe(s), { x, y: yy, size, font: f, color });

  /**
   * A table in the order_summary style. cols: [{ title, w, align }]; rows: [{ cells: [lines[] | runs], bg, ruleBelow }]
   * A cell is an array of lines; a line is a string or [{ t, f, color, bg }] runs (badges).
   */
  const drawRow = (cols, cells, { bg, head = false, rowBg } = {}) => {
    const lineCount = Math.max(1, ...cells.map((c) => c.length));
    const h = lineCount * LEAD + 2 * PAD;
    let x = M;
    const fill = head ? C.navy : (bg || rowBg);
    if (fill) page.drawRectangle({ x: M, y: y - h, width: cols.reduce((s, c) => s + c.w, 0), height: h, color: fill });
    cols.forEach((c, k) => {
      (cells[k] || []).forEach((ln, j) => {
        const by = y - PAD - (j + 1) * LEAD + 2.5;
        const runs = Array.isArray(ln) ? ln : [{ t: ln }];
        const widthOf = (r) => (r.f || (head ? bold : font)).widthOfTextAtSize(safe(r.t), SIZE);
        const total = runs.reduce((s, r) => s + widthOf(r) + (r.bg ? 4 : 0), 0) + (runs.length - 1) * 3;
        let rx = c.align === 'right' ? x + c.w - PAD - total : x + PAD;
        for (const r of runs) {
          const f = r.f || (head ? bold : font);
          const tw = widthOf(r);
          if (r.bg) { page.drawRectangle({ x: rx, y: by - 2.2, width: tw + 4, height: LEAD - 0.5, color: r.bg }); rx += 2; }
          page.drawText(safe(r.t), { x: rx, y: by, size: SIZE, font: f, color: r.color || (head ? C.white : C.ink) });
          rx += tw + (r.bg ? 2 : 0) + 3;
        }
      });
      x += c.w;
    });
    return h;
  };

  /** cols, rows with { cells, bg, rule }; grid = full grid (totals tables) or order style (box + column lines). */
  const table = (cols, rows, { grid = true, stripe = false } = {}) => {
    const width = cols.reduce((s, c) => s + c.w, 0);
    const headCells = cols.map((c) => wrap(bold, c.title, c.w - 2 * PAD));
    const lines = (top, bottom) => {
      // vertical lines + outer box for the band [bottom, top]
      let x = M;
      cols.forEach((c, k) => {
        x += c.w;
        if (k < cols.length - 1) page.drawLine({ start: { x, y: top }, end: { x, y: bottom }, thickness: 0.25, color: grid ? C.grid : C.faint });
      });
      page.drawRectangle({ x: M, y: bottom, width, height: top - bottom, borderColor: grid ? C.grid : C.rule, borderWidth: grid ? 0.25 : 0.5 });
    };
    let bandTop = y;
    const head = () => { bandTop = y; const h = drawRow(cols, headCells, { head: true }); y -= h; };
    head();
    rows.forEach((r, i) => {
      const cells = r.cells.map((cell, k) => cell.flatMap((ln) => (Array.isArray(ln) ? [ln] : wrap(font, ln, cols[k].w - 2 * PAD))));
      const need = Math.max(1, ...cells.map((c) => c.length)) * LEAD + 2 * PAD;
      if (y - need < M) { lines(bandTop, y); newPage(); head(); }
      const h = drawRow(cols, cells, { bg: r.bg, rowBg: stripe && i % 2 === 1 ? C.stripe : null });
      y -= h;
      if (grid) page.drawLine({ start: { x: M, y }, end: { x: M + width, y }, thickness: 0.25, color: C.grid });
      else if (r.rule) page.drawLine({ start: { x: M, y }, end: { x: M + width, y }, thickness: 0.5, color: C.rule });
    });
    lines(bandTop, y);
  };

  newPage();
  // Title (reportlab "Title" style: 18 pt bold, centred)
  const tw = bold.widthOfTextAtSize(safe(title), 18);
  text(title, (W - tw) / 2, y - 18, bold, 18); y -= 34;
  const late = orders.filter((o) => o.late).length;
  const units = orders.reduce((s, o) => s + o.units, 0);
  const runs = [{ t: `${orders.length} orders  |  ${units} total units` }];
  if (late) runs.push({ t: `|  ${late} unshipped > ${LATE_THRESHOLD_DAYS} days - action needed`, f: bold, color: C.red });
  let rx = M;
  for (const r of runs) { page.drawText(safe(r.t), { x: rx, y: y - 10, size: 10, font: r.f || font, color: r.color || C.ink }); rx += (r.f || font).widthOfTextAtSize(safe(r.t), 10) + font.widthOfTextAtSize('  ', 10); }
  y -= 16;
  for (const line of [subtitle, `Generated ${when} IST`, ...notes].filter(Boolean)) {
    for (const ln of wrap(font, line, W - 2 * M, 8.5)) { text(ln, M, y - 9, font, 8.5, C.dim); y -= 11; }
  }
  y -= 12;

  // Product Totals
  text('Product Totals (across all orders)', M, y - 16, bold, 16); y -= 26;
  for (const ln of wrap(font, 'Alone / With others: orders where this was the only title (any number of copies) / orders where it came together with other titles.', W - 2 * M)) { text(ln, M, y - 9); y -= LEAD; }
  y -= 8;
  const totals = aggregateProducts(orders);
  table([{ title: 'Product Name', w: 88 * MM }, { title: 'SKU', w: 30 * MM }, { title: 'Orders', w: 16 * MM },
    { title: 'Alone / With others', w: 28 * MM }, { title: 'Total Qty', w: 18 * MM }],
  totals.map(([name, t]) => ({ cells: [[name], [t.sku || '-'], [String(t.order_count)], [`${t.alone} / ${t.with_others}`], [String(t.qty)]] })),
  { grid: true, stripe: true });

  // Page break, then order mix
  newPage();
  const mix = Object.fromEntries(MIX.map(([k]) => [k, { orders: 0, units: 0 }]));
  for (const o of orders) { const m = mix[mixType(o)]; m.orders += 1; m.units += o.units; }
  const mixRows = MIX.filter(([k]) => k !== 'no_items' || mix[k].orders).map(([k, label]) => ({
    cells: [[label], [String(mix[k].orders)], [`${orders.length ? ((100 * mix[k].orders) / orders.length).toFixed(1) : '0.0'}%`], [String(mix[k].units)]],
  }));
  const B = (s) => [[{ t: s, f: bold }]];
  mixRows.push({ cells: [B('Total'), B(String(orders.length)), B(orders.length ? '100.0%' : '0.0%'), B(String(units))], bg: C.stripe });
  table([{ title: 'Order type', w: 90 * MM }, { title: 'Orders', w: 25 * MM }, { title: '% of orders', w: 30 * MM }, { title: 'Units', w: 25 * MM }], mixRows, { grid: true });
  y -= 6 * MM;

  // Orders
  const rows = [];
  for (const o of sortOrders(orders)) {
    const items = [...o.items.entries()].sort((a, b) => b[1].qty - a[1].qty);
    const prepaid = o.payment_mode.trim().toLowerCase() === 'prepaid';
    const badges = [prepaid ? { t: 'PREPAID', f: bold, color: C.white, bg: C.red } : { t: o.payment_mode || '-', color: C.grey }];
    if (o.late) badges.push({ t: `! LATE ${o.age}d`, f: bold, color: C.white, bg: C.darkRed });
    // Panel / courier, then the AWB, each cut to the column so nothing runs into the books.
    const fit = (t) => { let x = safe(t); while (x && font.widthOfTextAtSize(x, SIZE) > 45 * MM - 2 * PAD) x = x.slice(0, -1); return x; };
    const where = [o.panel, o.courier && o.courier !== o.panel ? o.courier : ''].filter(Boolean).join(' - ');
    const idCell = [o.order_id, badges, ...[where, o.awb].filter(Boolean).map((t) => [{ t: fit(t), color: C.grey }])];
    const bg = o.late ? C.late : prepaid ? C.prepaid : null;
    if (!items.length) rows.push({ cells: [idCell, ['(no books found)'], ['-'], ['0']], bg, rule: true });
    // One table row per order (the books stacked), so an order never splits across pages.
    else rows.push({ cells: [idCell, items.map(([n]) => n), items.map(([, i]) => i.sku || '-'), items.map(([, i]) => String(i.qty))], bg, rule: true, stacked: true });
  }
  tableStacked();

  function tableStacked() {
    const cols = [{ title: 'Order Id', w: 45 * MM }, { title: 'Product Name', w: 90 * MM }, { title: 'SKU', w: 30 * MM }, { title: 'Qty', w: 15 * MM, align: 'right' }];
    // Books stack line-for-line: pad each book's wrapped lines so SKU/Qty sit beside their title.
    const aligned = rows.map((r) => {
      if (!r.stacked) return r;
      const names = []; const skus = []; const qtys = [];
      r.cells[1].forEach((n, k) => {
        const nl = wrap(font, n, cols[1].w - 2 * PAD);
        const sl = wrap(font, r.cells[2][k], cols[2].w - 2 * PAD);
        const span = Math.max(nl.length, sl.length);
        for (let j = 0; j < span; j++) { names.push(nl[j] || ' '); skus.push(sl[j] || ' '); qtys.push(j === 0 ? r.cells[3][k] : ' '); }
      });
      return { ...r, cells: [r.cells[0], names.map((t) => [{ t }]), skus.map((t) => [{ t }]), qtys.map((t) => [{ t }])] };
    });
    table(cols, aligned, { grid: false });
  }

  if (totals.some(([name]) => / \*$/.test(name))) {
    if (y < M + 20) newPage();
    text('* Hindi/Urdu title shown by its web address name (the PDF font cannot draw that script).', M, y - 12, font, 7.5, C.dim);
  }
  pages.forEach((p, i) => p.drawText(`${safe(title)} - ${when} IST - page ${i + 1} of ${pages.length}`, { x: M, y: 18, size: 7, font, color: C.dim }));
  return {
    bytes: await doc.save(),
    summary: { orders: orders.length, units, late, titles: totals.length, pages: pages.length },
  };
}

module.exports = { buildOrderSummaryPdf, prepare, aggregateProducts, sortOrders, ageDays, mixType, LATE_THRESHOLD_DAYS, MAX_ORDERS, latinOnly };
