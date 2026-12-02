import JSZip from 'jszip';
import { invoicePdf, quotePdf, reportPdf } from './docPdf';
import type { Client, Entry, Invoice, Project, Quote } from './types';
import { formatMonthLong, parseMonthKey } from './utils';

/**
 * The month-end bundle: the invoice for the month that closed, the time report
 * behind it, and the quote securing the next month — zipped so it's one click
 * to download and forward.
 */

const slug = (monthKey: string) => formatMonthLong(parseMonthKey(monthKey)).replace(/\s+/g, '-');

export interface BundleInput {
  /** Month the invoice + report cover (YYYY-MM). */
  monthKey: string;
  invoice?: Invoice;
  /** Quote securing the following month. */
  quote?: Quote;
  client?: Client;
  projects: Project[];
  entries: Entry[];
  currencySymbol: string;
}

export async function buildMonthlyBundle(input: BundleInput): Promise<{ blob: Blob; filename: string; contents: string[] }> {
  const zip = new JSZip();
  const contents: string[] = [];
  const name = input.client?.name || 'Client';

  if (input.invoice) {
    const f = `${input.invoice.number}-invoice-${slug(input.monthKey)}.pdf`;
    zip.file(f, invoicePdf(input.invoice, name).output('arraybuffer'));
    contents.push(f);
  }
  if (input.quote) {
    const f = `${input.quote.number}-quote-${slug(input.quote.monthKey || input.monthKey)}.pdf`;
    zip.file(f, quotePdf(input.quote, name).output('arraybuffer'));
    contents.push(f);
  }
  const rf = `time-report-${slug(input.monthKey)}.pdf`;
  zip.file(rf, reportPdf(input.monthKey, input.client, input.projects, input.entries, input.currencySymbol).output('arraybuffer'));
  contents.push(rf);

  const blob = await zip.generateAsync({ type: 'blob' });
  const filename = `${name.replace(/[^\w-]+/g, '-')}-${slug(input.monthKey)}.zip`;
  return { blob, filename, contents };
}

/** Hand the blob to the browser as a download. */
export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Revoke on the next tick so Safari has started the download.
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
