import { useMemo, useState } from 'react';
import { useStore } from '../store';
import { formatMoney, formatMonthLong, monthKey as monthKeyOf, parseMonthKey } from '../utils';

const addMonths = (key: string, n: number): string => {
  const d = parseMonthKey(key);
  d.setMonth(d.getMonth() + n);
  return monthKeyOf(d);
};
const totalOf = (lines: { quantity: number; unitPrice: number }[]) =>
  lines.reduce((a, l) => a + l.quantity * l.unitPrice, 0);

/**
 * Month-end notification. Appears once the monthly run has drafted documents
 * and stays until the bundle is downloaded or dismissed, so it can't be missed
 * on a reload. One click gives back a zip of invoice + report + next month's
 * quote.
 */
export function MonthlyBundleBanner() {
  const retainer = useStore((s) => s.settings.retainer);
  const invoices = useStore((s) => s.invoices);
  const quotes = useStore((s) => s.quotes);
  const clients = useStore((s) => s.clients);
  const projects = useStore((s) => s.projects);
  const entries = useStore((s) => s.entries);
  const currencySymbol = useStore((s) => s.settings.currencySymbol);
  const markBundleCollected = useStore((s) => s.markBundleCollected);

  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);

  const cycle = retainer?.lastRunMonth;
  const clientId = retainer?.clientId;

  const data = useMemo(() => {
    if (!cycle || !clientId) return null;
    const next = addMonths(cycle, 1);
    return {
      next,
      client: clients.find((c) => c.id === clientId),
      invoice: invoices.find((i) => i.clientId === clientId && i.monthKey === cycle),
      quote: quotes.find((q) => q.clientId === clientId && q.monthKey === next),
      projects: projects.filter((p) => p.clientId === clientId),
    };
  }, [cycle, clientId, clients, invoices, quotes, projects]);

  if (!cycle || !clientId || !data) return null;
  if (retainer?.lastBundleMonth === cycle) return null;
  if (!data.invoice && !data.quote) return null;

  const invTotal = data.invoice ? totalOf(data.invoice.lineItems) : 0;
  const quoTotal = data.quote ? totalOf(data.quote.lineItems) : 0;

  const onDownload = async () => {
    setBusy(true);
    try {
      // Loaded on demand — jsPDF + JSZip are heavy and only needed on a click.
      const { buildMonthlyBundle, saveBlob } = await import('../bundle');
      const { blob, filename } = await buildMonthlyBundle({
        monthKey: cycle,
        invoice: data.invoice,
        quote: data.quote,
        client: data.client,
        projects: data.projects,
        entries,
        currencySymbol,
      });
      saveBlob(blob, filename);
      setDone(filename);
      markBundleCollected(cycle);
    } catch (e) {
      alert(`Could not build the bundle: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="wk-bundle no-print" role="status">
      <span className="wk-bundle-dot" aria-hidden="true" />
      <div className="wk-bundle-text">
        <strong>{formatMonthLong(parseMonthKey(cycle))} invoice is ready</strong>
        <span className="wk-bundle-sub">
          {data.invoice && <>{data.invoice.number} · {formatMoney(invTotal, currencySymbol)}</>}
          {data.invoice && data.quote && <> &nbsp;·&nbsp; </>}
          {data.quote && <>{data.quote.number} ({formatMonthLong(parseMonthKey(data.next))}) · {formatMoney(quoTotal, currencySymbol)}</>}
          {done ? <> &nbsp;·&nbsp; saved as {done}</> : <> &nbsp;·&nbsp; invoice, time report &amp; next month&apos;s quote</>}
        </span>
      </div>
      <button className="wk-bundle-dl" onClick={onDownload} disabled={busy}>
        {busy ? 'Building…' : 'Download bundle (.zip)'}
      </button>
      <button className="wk-bundle-x" onClick={() => markBundleCollected(cycle)} aria-label="Dismiss">×</button>
    </div>
  );
}
