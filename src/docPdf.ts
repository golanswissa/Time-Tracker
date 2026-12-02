import { jsPDF } from 'jspdf';
import type { Client, Entry, Invoice, Project, Quote } from './types';
import { entrySeconds, formatDDMMYYYY, formatMoney, formatMonthLong, monthKeyFromDateKey, parseMonthKey, secondsToHours } from './utils';

/**
 * Invoice / quote / report as real PDFs, drawn directly (no HTML capture) so
 * the text stays selectable and the files stay small. Layout mirrors the
 * on-screen document: A4, 15mm side margins, same sections in the same order.
 */

const PAGE_W = 210;
const L = 15;          // left margin
const R = 195;         // right edge
const INK = 0;
const MUTED = 110;     // grey for secondary lines
const RULE = 190;      // light rule

type Doc = jsPDF;

const money = (n: number, sym: string) => formatMoney(n, sym);

function newDoc(): Doc {
  const doc = new jsPDF({ unit: 'mm', format: 'a4' });
  doc.setFont('helvetica', 'normal');
  return doc;
}

function setText(doc: Doc, size: number, weight: 'normal' | 'bold' = 'normal', grey = INK) {
  doc.setFont('helvetica', weight);
  doc.setFontSize(size);
  doc.setTextColor(grey);
}

function rule(doc: Doc, y: number, grey = RULE, width = 0.2) {
  doc.setDrawColor(grey);
  doc.setLineWidth(width);
  doc.line(L, y, R, y);
}

/** Section label — small, uppercase, letter-spaced like the web doc. */
function sectionLabel(doc: Doc, text: string, y: number) {
  setText(doc, 7.5, 'bold');
  doc.text(text.toUpperCase(), L, y, { charSpace: 0.3 });
}

/** Shared top: from-name on the left, big title + meta rows on the right. */
function header(doc: Doc, fromName: string, title: string, meta: [string, string][], y: number) {
  setText(doc, 11, 'bold');
  doc.text(fromName || '', L, y);
  setText(doc, 26, 'bold');
  doc.text(title, R, y + 3, { align: 'right' });
  let my = y + 12;
  setText(doc, 9.5);
  for (const [k, v] of meta) {
    doc.text(`${k}: ${v}`, R, my, { align: 'right' });
    my += 5.2;
  }
  return Math.max(my, y + 12) + 10;
}

/** From / Bill-To (or Prepared For) side by side. Returns the new cursor. */
function parties(doc: Doc, leftLabel: string, leftLines: string[], rightLabel: string, rightLines: string[], y: number) {
  setText(doc, 7.5, 'bold');
  doc.text(leftLabel.toUpperCase(), L, y, { charSpace: 0.3 });
  doc.text(rightLabel.toUpperCase(), L + 90, y, { charSpace: 0.3 });

  setText(doc, 9.5);
  let ly = y + 7, ry = y + 7;
  for (const t of leftLines) { doc.text(t, L, ly); ly += 5; }
  for (const t of rightLines) { doc.text(t, L + 90, ry); ry += 5; }
  return Math.max(ly, ry) + 7;
}

/** Items table. cols are right-aligned money/number columns. */
function itemsTable(
  doc: Doc,
  headings: [string, string, string, string],
  rows: { desc: string; qty: number; rate: number; total: string }[],
  y: number
) {
  const C = { qty: 125, rate: 158, total: R };
  doc.setDrawColor(INK); doc.setLineWidth(0.4);
  doc.line(L, y, R, y);
  y += 5;
  setText(doc, 7.5, 'bold');
  doc.text(headings[0].toUpperCase(), L, y, { charSpace: 0.3 });
  doc.text(headings[1].toUpperCase(), C.qty, y, { align: 'right', charSpace: 0.3 });
  doc.text(headings[2].toUpperCase(), C.rate, y, { align: 'right', charSpace: 0.3 });
  doc.text(headings[3].toUpperCase(), C.total, y, { align: 'right', charSpace: 0.3 });
  y += 3;
  doc.setDrawColor(INK); doc.setLineWidth(0.4);
  doc.line(L, y, R, y);

  setText(doc, 9.5);
  for (const r of rows) {
    y += 7.5;
    const lines = doc.splitTextToSize(r.desc, 103) as string[];
    doc.text(lines, L, y);
    doc.text(String(r.qty), C.qty, y, { align: 'right' });
    doc.text(String(r.rate), C.rate, y, { align: 'right' });
    doc.text(r.total, C.total, y, { align: 'right' });
    y += (lines.length - 1) * 4.6 + 3.5;
    rule(doc, y);
  }
  return y + 8;
}

function totalsPanel(doc: Doc, rows: [string, string][], finalRow: [string, string], y: number) {
  const left = 118;
  setText(doc, 9.5);
  for (const [k, v] of rows) {
    doc.text(k, left, y);
    doc.text(v, R, y, { align: 'right' });
    y += 6.5;
  }
  y += 1;
  doc.setDrawColor(INK); doc.setLineWidth(0.4);
  doc.line(left, y, R, y);
  y += 7;
  setText(doc, 12.5, 'bold');
  doc.text(finalRow[0], left, y);
  doc.text(finalRow[1], R, y, { align: 'right' });
  return y + 12;
}

function paymentBlock(doc: Doc, p: Invoice['payment'], terms: string | undefined, termsLabel: string, y: number) {
  sectionLabel(doc, 'Payment Details', y);
  y += 6;
  setText(doc, 9.5);
  const lines: [string, string | undefined][] = [
    ['Bank Name', p.bankName], ['Account Name', p.accountName], ['Account Number', p.accountNumber],
    ['BSB', p.bsb], ['Bank Address', p.bankAddress], ['SWIFT', p.swift],
  ];
  for (const [k, v] of lines) {
    if (!v) continue;
    doc.text(`${k}: ${v}`, L, y);
    y += 5;
  }
  if (terms) {
    y += 3;
    setText(doc, 9.5, 'normal', MUTED);
    const t = doc.splitTextToSize(`${termsLabel}: ${terms}`, R - L) as string[];
    doc.text(t, L, y);
    y += t.length * 4.6;
  }
  return y;
}

/**
 * Closing line. Sits at the foot of the page when the content leaves room,
 * otherwise follows straight on from it (and spills to a new page rather than
 * printing on top of the payment block).
 */
function thanks(doc: Doc, text: string, afterY: number) {
  const FOOT = 274;
  let y = afterY + 12 <= FOOT ? FOOT : afterY + 12;
  if (y > 288) { doc.addPage(); y = 30; }
  doc.setDrawColor(210); doc.setLineWidth(0.2);
  doc.line(L, y, R, y);
  setText(doc, 9.5, 'normal', MUTED);
  doc.text(text, PAGE_W / 2, y + 6, { align: 'center' });
}

function addrLines(s?: string) { return (s || '').split('\n').filter(Boolean); }

/* ------------------------------- invoice -------------------------------- */

export function invoicePdf(invoice: Invoice, clientName: string): Doc {
  const doc = newDoc();
  const sym = invoice.currencySymbol || '$';
  const sub = invoice.lineItems.reduce((a, l) => a + l.quantity * l.unitPrice, 0);
  const tax = sub * (invoice.taxRate || 0) / 100;

  let y = header(doc, invoice.billFrom.name || '', 'INVOICE', [
    ['Invoice Number', invoice.number],
    ['Issue Date', formatDDMMYYYY(invoice.issueDate)],
    ['Due Date', formatDDMMYYYY(invoice.dueDate)],
  ], 20);

  y = parties(doc, 'From',
    [invoice.billFrom.name || '', ...addrLines(invoice.billFrom.address),
      ...(invoice.billFrom.email ? ['', `Email: ${invoice.billFrom.email}`] : [])],
    'Bill To',
    [invoice.billTo.companyName || clientName,
      ...(invoice.billTo.contactName ? [`Client Contact Name: ${invoice.billTo.contactName}`] : []),
      ...addrLines(invoice.billTo.address)],
    y);

  y = itemsTable(doc, ['Description', 'Quantity', 'Unit Price', 'Total'],
    invoice.lineItems.map(l => ({
      desc: l.description, qty: l.quantity, rate: l.unitPrice,
      total: money(l.quantity * l.unitPrice, sym),
    })), y);

  y = totalsPanel(doc,
    [['Subtotal:', money(sub, sym)], [`Tax (${invoice.taxRate || 0}%):`, tax > 0 ? money(tax, sym) : `${sym}0`]],
    ['Total:', `${money(sub + tax, sym)} USD`], y);

  const endY = paymentBlock(doc, invoice.payment, invoice.terms, 'Payment Terms', y);
  thanks(doc, 'Thank you for your business.', endY);
  return doc;
}

/* -------------------------------- quote --------------------------------- */

export function quotePdf(quote: Quote, clientName: string): Doc {
  const doc = newDoc();
  const sym = quote.currencySymbol || '$';
  const sub = quote.lineItems.reduce((a, l) => a + l.quantity * l.unitPrice, 0);
  const tax = sub * (quote.taxRate || 0) / 100;
  const hours = quote.lineItems.reduce((a, l) => a + l.quantity, 0);

  let y = header(doc, quote.billFrom.name || '', 'QUOTE', [
    ['Quote Number', quote.number],
    ['Issue Date', formatDDMMYYYY(quote.issueDate)],
    ['Valid Until', formatDDMMYYYY(quote.validUntil)],
  ], 20);

  y = parties(doc, 'From',
    [quote.billFrom.name || '', ...addrLines(quote.billFrom.address),
      ...(quote.billFrom.email ? ['', `Email: ${quote.billFrom.email}`] : [])],
    'Prepared For',
    [quote.billTo.companyName || clientName,
      ...(quote.billTo.contactName ? [`Client Contact Name: ${quote.billTo.contactName}`] : []),
      ...addrLines(quote.billTo.address)],
    y);

  if (quote.intro) {
    setText(doc, 9.5, 'normal', 60);
    const t = doc.splitTextToSize(quote.intro, R - L) as string[];
    doc.text(t, L, y);
    y += t.length * 4.6 + 6;
  }

  if (quote.scope.length) {
    sectionLabel(doc, 'Scope of Work', y);
    y += 7;
    setText(doc, 9.5);
    quote.scope.forEach((s, i) => {
      setText(doc, 9.5, 'normal', MUTED);
      doc.text(`${i + 1}.`, L, y);
      setText(doc, 9.5, 'bold');
      const t = doc.splitTextToSize(s.title, R - L - 8) as string[];
      doc.text(t, L + 7, y);
      y += t.length * 4.6 + 2;
      if (s.detail) {
        setText(doc, 8.5, 'normal', MUTED);
        const dt = doc.splitTextToSize(s.detail, R - L - 8) as string[];
        doc.text(dt, L + 7, y);
        y += dt.length * 4 + 1;
      }
      y += 2.5;
      rule(doc, y - 1, 225);
    });
    y += 6;
  }

  y = itemsTable(doc, ['Description', 'Hours', 'Rate / hr', 'Total'],
    quote.lineItems.map(l => ({
      desc: l.description, qty: l.quantity, rate: l.unitPrice,
      total: money(l.quantity * l.unitPrice, sym),
    })), y);

  y = totalsPanel(doc,
    [['Estimated hours:', String(Math.round(hours * 100) / 100)],
     ['Subtotal:', money(sub, sym)],
     [`Tax (${quote.taxRate || 0}%):`, tax > 0 ? money(tax, sym) : `${sym}0`]],
    ['Estimated Total:', `${money(sub + tax, sym)} USD`], y);

  const endY = paymentBlock(doc, quote.payment, quote.terms, 'Terms', y);
  thanks(doc, 'Thank you — looking forward to the month ahead.', endY);
  return doc;
}

/* -------------------------------- report -------------------------------- */

export function reportPdf(
  monthKey: string,
  client: Client | undefined,
  projects: Project[],
  entries: Entry[],
  sym: string
): Doc {
  const doc = newDoc();
  const label = formatMonthLong(parseMonthKey(monthKey));
  const ids = new Set(projects.map(p => p.id));
  const mine = entries.filter(e => ids.has(e.projectId) && monthKeyFromDateKey(e.date) === monthKey);

  setText(doc, 11, 'bold');
  doc.text(client?.name || 'Time report', L, 20);
  setText(doc, 20, 'bold');
  doc.text('TIME REPORT', R, 23, { align: 'right' });
  setText(doc, 9.5, 'normal', MUTED);
  doc.text(label, R, 31, { align: 'right' });

  const byProject = new Map<string, number>();
  for (const e of mine) byProject.set(e.projectId, (byProject.get(e.projectId) || 0) + entrySeconds(e));
  const rows = [...byProject.entries()]
    .map(([pid, s]) => ({ name: projects.find(p => p.id === pid)?.name || '—', hours: secondsToHours(s) }))
    .sort((a, b) => b.hours - a.hours);
  const totalHours = rows.reduce((a, r) => a + r.hours, 0);

  let y = 46;
  sectionLabel(doc, 'Summary', y);
  y += 7;
  setText(doc, 9.5);
  doc.text(`Total hours: ${totalHours.toFixed(2)}`, L, y); y += 5;
  doc.text(`Projects: ${rows.length}`, L, y); y += 5;
  doc.text(`Entries: ${mine.length}`, L, y); y += 10;

  y = itemsTable(doc, ['Project', 'Hours', '', 'Share'],
    rows.map(r => ({
      desc: r.name, qty: Math.round(r.hours * 100) / 100, rate: '' as unknown as number,
      total: totalHours > 0 ? `${((r.hours / totalHours) * 100).toFixed(1)}%` : '—',
    })), y);

  // Day-by-day detail
  sectionLabel(doc, 'Entries', y);
  y += 6;
  setText(doc, 8.5);
  const sorted = mine.slice().sort((a, b) => (a.date < b.date ? -1 : 1));
  for (const e of sorted) {
    if (y > 272) { doc.addPage(); y = 20; setText(doc, 8.5); }
    const pname = projects.find(p => p.id === e.projectId)?.name || '—';
    const h = secondsToHours(entrySeconds(e));
    doc.text(formatDDMMYYYY(e.date), L, y);
    doc.text(pname, L + 24, y);
    doc.text(h.toFixed(2), 125, y, { align: 'right' });
    if (e.notes) {
      setText(doc, 8.5, 'normal', MUTED);
      doc.text(doc.splitTextToSize(e.notes, 55)[0] as string, 132, y);
      setText(doc, 8.5);
    }
    y += 4.6;
  }
  void sym;
  return doc;
}
