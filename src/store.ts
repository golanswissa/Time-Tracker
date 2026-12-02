import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { isCloudEnabled } from './supabase';
import type {
  Client,
  Entry,
  Invoice,
  InvoiceLineItem,
  InvoicingSettings,
  Project,
  Quote,
  RateOverrides,
  RetainerSettings,
  ScheduledTask,
  Settings,
  Task,
  TaskStatus,
} from './types';
import {
  addDaysToKey,
  computeTieredAmount,
  describeTierSegment,
  effectiveRate,
  entrySeconds,
  formatInvoiceNumber,
  formatMonthLong,
  monthKey as monthKeyOf,
  monthKeyFromDateKey,
  parseMonthKey,
  secondsToHours,
  roundHours,
  splitHoursIntoTiers,
  todayKey,
  uid,
} from './utils';

const DEFAULT_COLORS = ['#171717', '#0F5D3A', '#0068d6', '#7928ca', '#b45309', '#b91c1c', '#0891b2', '#db2777'];

const DEFAULT_INVOICING: InvoicingSettings = {
  from: {},
  payment: {},
  terms: 'Payment due within 7 days.',
  numberPrefix: 'INV-',
  nextNumber: 1,
  defaultDueDays: 7,
  defaultTaxRate: 0,
  quotePrefix: 'QUO-',
  quoteNextNumber: 1,
  quoteValidDays: 30,
};

/** Recurring retainer billing — off until a client is chosen in Settings. */
const DEFAULT_RETAINER: RetainerSettings = {
  enabled: false,
  dayOfMonth: 29,
  monthlyCap: 18000,
  monthlyTarget: 18250,
  quoteTotal: 18410,
  tier1Hours: 100,
  tier1Rate: 100,
  tier2Rate: 80,
};

/** Keep only the non-empty keys, so a blank setting can't wipe a good fallback. */
function nonEmpty<T extends object>(o: T | undefined): Partial<T> {
  const out: Partial<T> = {};
  for (const [k, v] of Object.entries(o ?? {})) {
    if (v !== undefined && v !== null && String(v).trim() !== '') out[k as keyof T] = v as T[keyof T];
  }
  return out;
}

/**
 * From / Bill-To / Payment for a new invoice or quote. Primary source is your
 * invoicing settings plus the client's billing; anything still blank is filled
 * from your most recent invoice (this client's first, else any). Reads only
 * your own stored data — nothing is hardcoded — so a generated document never
 * comes out missing your details.
 */
function resolveDocParties(state: State, clientId: string) {
  const inv = state.settings.invoicing;
  const client = state.clients.find((c) => c.id === clientId);
  const byNewest = (a: Invoice, b: Invoice) => (a.createdAt < b.createdAt ? 1 : -1);
  const prior =
    state.invoices.filter((i) => i.clientId === clientId).slice().sort(byNewest)[0] ??
    state.invoices.slice().sort(byNewest)[0];
  return {
    billFrom: { ...nonEmpty(prior?.billFrom), ...nonEmpty(inv.from) },
    billTo: { ...nonEmpty(prior?.billTo), ...nonEmpty(client?.billing) },
    payment: { ...nonEmpty(prior?.payment), ...nonEmpty(inv.payment) },
    terms: inv.terms || prior?.terms,
  };
}

/** Shift a YYYY-MM key by n months. */
const addMonthsToKey = (key: string, n: number): string => {
  const d = parseMonthKey(key);
  d.setMonth(d.getMonth() + n);
  return monthKeyOf(d);
};

/**
 * Line items for a retainer invoice: the month's real hours per project, scaled
 * so the invoice lands exactly on the agreed monthly cap, then split across the
 * tiered rate (first `tier1Hours` at `tier1Rate`, the rest at `tier2Rate`).
 */
function buildRetainerLineItems(
  projects: Project[],
  entries: Entry[],
  monthKey: string,
  r: RetainerSettings
): InvoiceLineItem[] {
  const { tier1Hours: t1h, tier1Rate: r1, tier2Rate: r2 } = r;
  const target = r.monthlyTarget || r.monthlyCap;
  // Hours that produce the target under the tiered rate.
  const targetHours = r2 > 0 ? t1h + Math.max(0, target - t1h * r1) / r2 : t1h;

  const ids = new Set(projects.map((p) => p.id));
  const byProject = new Map<string, number>();
  for (const e of entries) {
    if (!ids.has(e.projectId)) continue;
    if (monthKeyFromDateKey(e.date) !== monthKey) continue;
    byProject.set(e.projectId, (byProject.get(e.projectId) || 0) + entrySeconds(e));
  }
  const rows = Array.from(byProject.entries())
    .map(([pid, secs]) => ({ pid, hours: secondsToHours(secs) }))
    .filter((x) => x.hours > 0)
    .sort((a, b) => b.hours - a.hours);

  const tracked = rows.reduce((a, x) => a + x.hours, 0);
  const name = (pid: string) => projects.find((p) => p.id === pid)?.name || 'Design & studio work';
  // Bill the hours actually tracked. The target is a CEILING, not a magnet: a
  // heavy month is scaled back to it, a light month is billed as worked rather
  // than inflated. With nothing tracked at all, fall back to the full retainer.
  const billHours = tracked > 0 ? Math.min(tracked, targetHours) : targetHours;
  const scaled = tracked > 0
    ? rows.map((x) => ({ label: name(x.pid), hours: (x.hours / tracked) * billHours }))
    : [{ label: 'Design & studio retainer', hours: targetHours }];

  const round2 = (n: number) => Math.round(n * 100) / 100;
  const items: InvoiceLineItem[] = [];
  let t1Left = t1h;
  for (const s of scaled) {
    const h = round2(s.hours);
    if (h <= 0) continue;
    const atT1 = Math.min(h, t1Left);
    const atT2 = h - atT1;
    t1Left -= atT1;
    if (atT1 > 0) {
      items.push({
        id: uid(),
        description: atT2 > 0 ? `${s.label} — first ${round2(atT1)} hours` : s.label,
        quantity: round2(atT1),
        unitPrice: r1,
      });
    }
    if (atT2 > 0) {
      items.push({
        id: uid(),
        description: atT1 > 0 ? `${s.label} — additional hours` : s.label,
        quantity: round2(atT2),
        unitPrice: r2,
      });
    }
  }
  // Deliberately NOT forced to an exact round total — hours stay at the real
  // 2-decimal values so the invoice reads like tracked work, landing a few
  // dollars either side of the target.
  return items;
}

/** Default "Scope of work" categories for a new monthly retainer quote. */
const DEFAULT_QUOTE_SCOPE: string[] = [
  'Ongoing features in the Slide system portal',
  'Creation and build of new templates and variants for the Banner Builder',
  'Updating the brand system portal',
  'Updating icons and the image bank based on sales / PM requests',
  'Realize ID asset creations',
  'Ongoing Studio tasks',
];

interface State {
  clients: Client[];
  projects: Project[];
  tasks: Task[];
  entries: Entry[];
  invoices: Invoice[];
  quotes: Quote[];
  scheduledTasks: ScheduledTask[];
  rateOverrides: RateOverrides;
  settings: Settings;
}

/** Assumed billable hours available in a working day, for capacity math. */
export const DEFAULT_DAILY_HOURS = 8;

/** What a monthly retainer run produced, so the UI can link to the documents. */
export interface MonthlyRunResult {
  invoiceId?: string;
  quoteId?: string;
  /** Month the invoice covers (YYYY-MM). */
  invoiceMonth: string;
  /** Month the quote secures (YYYY-MM). */
  quoteMonth: string;
  createdInvoice: boolean;
  createdQuote: boolean;
}

interface Actions {
  // Clients
  addClient: (data: Omit<Client, 'id' | 'createdAt'>) => Client;
  updateClient: (id: string, data: Partial<Client>) => void;
  deleteClient: (id: string, strategy?: 'cascade' | 'orphan') => void;

  // Projects
  addProject: (data: Omit<Project, 'id' | 'createdAt' | 'status'> & { status?: 'active' | 'archived' }) => Project;
  updateProject: (id: string, data: Partial<Project>) => void;
  deleteProject: (id: string) => void;

  // Tasks
  addTask: (name: string) => Task;
  updateTask: (id: string, data: Partial<Task>) => void;
  deleteTask: (id: string) => void;

  // Entries
  addEntry: (data: Omit<Entry, 'id'>) => Entry;
  updateEntry: (id: string, data: Partial<Entry>) => void;
  deleteEntry: (id: string) => void;
  setEntryDuration: (id: string, seconds: number) => void;

  // Timer
  startTimer: (projectId: string, taskId: string, notes: string) => Entry;
  stopTimer: () => void;
  resumeEntry: (entryId: string) => void;

  // Rate overrides
  setRateOverride: (monthKey: string, projectId: string, rate: number | null) => void;

  // Invoices
  generateInvoiceFromMonth: (clientId: string, monthKey: string) => Invoice;
  /** Rebuild a month-linked draft invoice's line items from current time entries + rates. */
  regenerateInvoiceFromMonth: (invoiceId: string) => void;
  addInvoice: (data: Omit<Invoice, 'id' | 'number' | 'createdAt' | 'status'>) => Invoice;
  updateInvoice: (id: string, data: Partial<Invoice>) => void;
  finalizeInvoice: (id: string) => void;
  reopenInvoice: (id: string) => void;
  deleteInvoice: (id: string) => void;
  // Quotes
  createQuoteForMonth: (clientId: string, monthKey?: string) => Quote;
  updateQuote: (id: string, data: Partial<Quote>) => void;
  deleteQuote: (id: string) => void;
  // Recurring retainer billing
  runMonthlyBillingIfDue: (force?: boolean) => MonthlyRunResult | null;
  /** Mark a cycle's bundle as collected so the notification stops showing. */
  markBundleCollected: (cycle: string) => void;

  // Planner — scheduled tasks
  addScheduledTask: (data: Omit<ScheduledTask, 'id' | 'createdAt' | 'status'> & { status?: TaskStatus }) => ScheduledTask;
  updateScheduledTask: (id: string, data: Partial<ScheduledTask>) => void;
  deleteScheduledTask: (id: string) => void;
  moveTaskToDay: (id: string, date: string) => void;
  setTaskStatus: (id: string, status: TaskStatus) => void;
  /** Start (or restart) a timer tracked against a scheduled task. */
  startTaskTimer: (taskId: string, dateKey?: string) => Entry | undefined;
  /**
   * Manually set a task's tracked time for a single day (defaults to today).
   * Only that day's entries are rewritten; other days are untouched.
   */
  setTaskHours: (taskId: string, seconds: number, dateKey?: string) => void;

  // Settings
  updateSettings: (data: Partial<Settings>) => void;
  updateInvoicingSettings: (data: Partial<InvoicingSettings>) => void;

  // Data
  exportAll: () => string;
  importAll: (json: string) => { ok: true } | { ok: false; error: string };
  clearAll: () => void;
}

export type Store = State & Actions;

const initialState: State = {
  clients: [],
  projects: [],
  tasks: [],
  entries: [],
  invoices: [],
  quotes: [],
  scheduledTasks: [],
  rateOverrides: {},
  settings: {
    weekStart: 'mon',
    timeFormat: 'hhmm',
    themeMode: 'auto',
    currencySymbol: '$',
    invoicing: DEFAULT_INVOICING,
    retainer: DEFAULT_RETAINER,
  },
};

export const DEFAULT_PROJECT_COLORS = DEFAULT_COLORS;

/**
 * Legacy shape: projects used to carry `client: string` + `hourlyRate`.
 * Convert to clients[] entity + project.clientId.
 */
function migrateLegacyProjects(state: Partial<State>): Partial<State> {
  const legacyProjects = (state.projects ?? []) as Array<Project & { client?: string }>;
  const hasLegacy = legacyProjects.some((p) => 'client' in p && !(p as Project).clientId);
  if (!hasLegacy) return state;

  const existingClients = state.clients ?? [];
  const byName = new Map<string, Client>();
  existingClients.forEach((c) => byName.set(c.name.trim().toLowerCase(), c));

  const newClients: Client[] = [...existingClients];
  const newProjects: Project[] = legacyProjects.map((p) => {
    if ((p as Project).clientId) {
      const { client: _legacy, ...rest } = p as Project & { client?: string };
      return rest as Project;
    }
    const rawName = (p.client ?? 'Personal').trim() || 'Personal';
    const key = rawName.toLowerCase();
    let c = byName.get(key);
    if (!c) {
      c = {
        id: uid(),
        name: rawName,
        color: p.color || DEFAULT_COLORS[0],
        hourlyRate: undefined,
        createdAt: new Date().toISOString(),
      };
      byName.set(key, c);
      newClients.push(c);
    }
    const { client: _legacy, ...rest } = p as Project & { client?: string };
    return { ...(rest as Project), clientId: c.id };
  });

  return { ...state, clients: newClients, projects: newProjects };
}

function normalizeSettings(s: Partial<Settings> | undefined): Settings {
  const base = initialState.settings;
  if (!s) return base;
  return {
    ...base,
    ...s,
    invoicing: {
      ...DEFAULT_INVOICING,
      ...(s.invoicing ?? {}),
      from: { ...(s.invoicing?.from ?? {}) },
      payment: { ...(s.invoicing?.payment ?? {}) },
    },
    retainer: { ...DEFAULT_RETAINER, ...(s.retainer ?? {}) },
  };
}

/**
 * Build invoice line items for one client-month from time entries.
 * Tiered projects split into one line per tier segment (e.g. first 100 hrs @ $100,
 * then $80 above); flat projects produce a single line. A month rate override on a
 * project takes precedence over its tiers. Shared by invoice creation + regeneration.
 */
function buildMonthLineItems(
  client: Client,
  clientProjects: Project[],
  entries: Entry[],
  rateOverrides: RateOverrides,
  monthKey: string
): InvoiceLineItem[] {
  const projectIdSet = new Set(clientProjects.map((p) => p.id));
  const monthEntries = entries.filter(
    (e) => projectIdSet.has(e.projectId) && monthKeyFromDateKey(e.date) === monthKey
  );

  const projectSeconds = new Map<string, number>();
  for (const e of monthEntries) {
    projectSeconds.set(e.projectId, (projectSeconds.get(e.projectId) || 0) + entrySeconds(e));
  }

  const lineItems: InvoiceLineItem[] = [];
  const sortedProjects = clientProjects
    .filter((p) => projectSeconds.has(p.id))
    .sort((a, b) => (projectSeconds.get(b.id)! - projectSeconds.get(a.id)!));

  for (const p of sortedProjects) {
    const hours = (projectSeconds.get(p.id) || 0) / 3600;
    const monthOverride = rateOverrides?.[monthKey]?.[p.id];

    if (p.rateTiers && p.rateTiers.length > 0 && monthOverride == null) {
      for (const seg of splitHoursIntoTiers(hours, p.rateTiers)) {
        if (seg.hours <= 0) continue;
        lineItems.push({
          id: uid(),
          description: `${p.name} — ${describeTierSegment(seg)}`,
          quantity: roundHours(seg.hours),
          unitPrice: seg.rate,
        });
      }
    } else {
      const rate = monthOverride != null ? monthOverride : effectiveRate(p, client);
      lineItems.push({
        id: uid(),
        description: p.name,
        quantity: roundHours(hours),
        unitPrice: rate,
      });
    }
  }
  return lineItems;
}

export const useStore = create<Store>()(
  persist(
    (set, get) => ({
      ...initialState,

      // ---------- Clients ----------
      addClient: ({ name, color, hourlyRate, notes, billing }) => {
        const c: Client = {
          id: uid(),
          name: name.trim(),
          color: color || DEFAULT_COLORS[0],
          hourlyRate: hourlyRate && hourlyRate > 0 ? hourlyRate : undefined,
          notes: notes?.trim() || undefined,
          billing: billing && Object.values(billing).some((v) => v && String(v).trim()) ? billing : undefined,
          createdAt: new Date().toISOString(),
        };
        set((s) => ({ clients: [...s.clients, c] }));
        return c;
      },
      updateClient: (id, data) =>
        set((s) => ({
          clients: s.clients.map((c) =>
            c.id === id
              ? {
                  ...c,
                  ...data,
                  hourlyRate:
                    data.hourlyRate !== undefined
                      ? data.hourlyRate && data.hourlyRate > 0
                        ? data.hourlyRate
                        : undefined
                      : c.hourlyRate,
                }
              : c
          ),
        })),
      deleteClient: (id, strategy = 'cascade') =>
        set((s) => {
          const projectIds = s.projects.filter((p) => p.clientId === id).map((p) => p.id);
          if (strategy === 'cascade') {
            return {
              clients: s.clients.filter((c) => c.id !== id),
              projects: s.projects.filter((p) => p.clientId !== id),
              entries: s.entries.filter((e) => !projectIds.includes(e.projectId)),
            };
          }
          const fallback = s.clients.find((c) => c.name === 'Personal') ?? {
            id: uid(),
            name: 'Personal',
            color: DEFAULT_COLORS[0],
            hourlyRate: undefined,
            notes: undefined,
            createdAt: new Date().toISOString(),
          };
          const nextClients = s.clients.find((c) => c.id === fallback.id)
            ? s.clients.filter((c) => c.id !== id)
            : [...s.clients.filter((c) => c.id !== id), fallback];
          return {
            clients: nextClients,
            projects: s.projects.map((p) => (p.clientId === id ? { ...p, clientId: fallback.id } : p)),
          };
        }),

      // ---------- Projects ----------
      addProject: ({ clientId, name, color, status, hourlyRate, rateTiers }) => {
        const p: Project = {
          id: uid(),
          clientId,
          name,
          color,
          status: status || 'active',
          hourlyRate: hourlyRate && hourlyRate > 0 ? hourlyRate : undefined,
          rateTiers: rateTiers && rateTiers.length > 0 ? rateTiers : undefined,
          createdAt: new Date().toISOString(),
        };
        set((s) => ({ projects: [...s.projects, p] }));
        return p;
      },
      updateProject: (id, data) =>
        set((s) => ({
          projects: s.projects.map((p) =>
            p.id === id
              ? {
                  ...p,
                  ...data,
                  hourlyRate:
                    data.hourlyRate !== undefined
                      ? data.hourlyRate && data.hourlyRate > 0
                        ? data.hourlyRate
                        : undefined
                      : p.hourlyRate,
                  rateTiers:
                    data.rateTiers !== undefined
                      ? data.rateTiers && data.rateTiers.length > 0
                        ? data.rateTiers
                        : undefined
                      : p.rateTiers,
                }
              : p
          ),
        })),
      deleteProject: (id) =>
        set((s) => ({
          projects: s.projects.filter((p) => p.id !== id),
          entries: s.entries.filter((e) => e.projectId !== id),
        })),

      // ---------- Tasks ----------
      addTask: (name) => {
        const t: Task = { id: uid(), name, active: true };
        set((s) => ({ tasks: [...s.tasks, t] }));
        return t;
      },
      updateTask: (id, data) =>
        set((s) => ({
          tasks: s.tasks.map((t) => (t.id === id ? { ...t, ...data } : t)),
        })),
      deleteTask: (id) =>
        set((s) => ({
          tasks: s.tasks.filter((t) => t.id !== id),
          entries: s.entries.filter((e) => e.taskId !== id),
        })),

      // ---------- Entries ----------
      addEntry: (data) => {
        const e: Entry = { ...data, id: uid() };
        set((s) => ({ entries: [...s.entries, e] }));
        return e;
      },
      updateEntry: (id, data) =>
        set((s) => ({
          entries: s.entries.map((e) => (e.id === id ? { ...e, ...data } : e)),
        })),
      deleteEntry: (id) =>
        set((s) => ({ entries: s.entries.filter((e) => e.id !== id) })),
      setEntryDuration: (id, seconds) =>
        set((s) => ({
          entries: s.entries.map((e) =>
            e.id === id
              ? { ...e, durationSeconds: Math.max(0, Math.floor(seconds)), isRunning: false, startedAt: undefined }
              : e
          ),
        })),

      // ---------- Timer ----------
      startTimer: (projectId, taskId, notes) => {
        get().stopTimer();
        const entry: Entry = {
          id: uid(),
          projectId,
          taskId,
          notes,
          date: todayKey(),
          durationSeconds: 0,
          isRunning: true,
          startedAt: new Date().toISOString(),
        };
        set((s) => ({ entries: [...s.entries, entry] }));
        return entry;
      },
      stopTimer: () => {
        const running = get().entries.find((e) => e.isRunning);
        if (!running || !running.startedAt) return;
        const elapsed = Math.max(0, Math.floor((Date.now() - new Date(running.startedAt).getTime()) / 1000));
        set((s) => ({
          entries: s.entries.map((e) =>
            e.id === running.id
              ? { ...e, durationSeconds: e.durationSeconds + elapsed, isRunning: false, startedAt: undefined }
              : e
          ),
        }));
      },
      resumeEntry: (entryId) => {
        // Resume the SAME entry in place: stop any other running timer (so only
        // one runs at a time), then continue accumulating into this entry —
        // keeping its existing duration. Pause/resume no longer forks new rows.
        get().stopTimer();
        const target = get().entries.find((e) => e.id === entryId);
        if (!target || target.isRunning) return;
        set((s) => ({
          entries: s.entries.map((e) =>
            e.id === entryId
              ? { ...e, isRunning: true, startedAt: new Date().toISOString() }
              : e
          ),
        }));
      },

      // ---------- Rate overrides ----------
      setRateOverride: (monthKey, projectId, rate) =>
        set((s) => {
          const current = s.rateOverrides || {};
          const forMonth = { ...(current[monthKey] || {}) };
          if (rate === null || rate === undefined || isNaN(rate)) {
            delete forMonth[projectId];
          } else {
            forMonth[projectId] = Math.max(0, rate);
          }
          const next = { ...current };
          if (Object.keys(forMonth).length === 0) {
            delete next[monthKey];
          } else {
            next[monthKey] = forMonth;
          }
          return { rateOverrides: next };
        }),

      // ---------- Invoices ----------
      generateInvoiceFromMonth: (clientId, monthKey) => {
        const state = get();
        const client = state.clients.find((c) => c.id === clientId);
        if (!client) throw new Error('Client not found');

        const projects = state.projects.filter((p) => p.clientId === clientId);
        const lineItems = buildMonthLineItems(client, projects, state.entries, state.rateOverrides, monthKey);

        const inv = state.settings.invoicing;
        const issueDate = todayKey();
        const dueDate = addDaysToKey(issueDate, inv.defaultDueDays || 0);
        const number = formatInvoiceNumber(inv.numberPrefix || 'INV-', inv.nextNumber || 1);

        const invoice: Invoice = {
          id: uid(),
          number,
          status: 'draft',
          issueDate,
          dueDate,
          clientId,
          monthKey,
          billFrom: { ...inv.from },
          billTo: { ...(client.billing ?? {}) },
          payment: { ...inv.payment },
          lineItems,
          taxRate: inv.defaultTaxRate || 0,
          terms: inv.terms,
          currencySymbol: state.settings.currencySymbol,
          createdAt: new Date().toISOString(),
        };

        set((s) => ({
          invoices: [...s.invoices, invoice],
          settings: {
            ...s.settings,
            invoicing: {
              ...s.settings.invoicing,
              nextNumber: (s.settings.invoicing.nextNumber || 1) + 1,
            },
          },
        }));
        return invoice;
      },

      regenerateInvoiceFromMonth: (invoiceId) => {
        const state = get();
        const invoice = state.invoices.find((i) => i.id === invoiceId);
        if (!invoice || !invoice.monthKey || invoice.status !== 'draft') return;
        const client = state.clients.find((c) => c.id === invoice.clientId);
        if (!client) return;
        const projects = state.projects.filter((p) => p.clientId === invoice.clientId);
        const lineItems = buildMonthLineItems(
          client,
          projects,
          state.entries,
          state.rateOverrides,
          invoice.monthKey
        );
        set((s) => ({
          invoices: s.invoices.map((i) => (i.id === invoiceId ? { ...i, lineItems } : i)),
        }));
      },

      addInvoice: (data) => {
        const state = get();
        const inv = state.settings.invoicing;
        const number = formatInvoiceNumber(inv.numberPrefix || 'INV-', inv.nextNumber || 1);
        const invoice: Invoice = {
          ...data,
          id: uid(),
          number,
          status: 'draft',
          createdAt: new Date().toISOString(),
        };
        set((s) => ({
          invoices: [...s.invoices, invoice],
          settings: {
            ...s.settings,
            invoicing: {
              ...s.settings.invoicing,
              nextNumber: (s.settings.invoicing.nextNumber || 1) + 1,
            },
          },
        }));
        return invoice;
      },
      updateInvoice: (id, data) =>
        set((s) => ({
          invoices: s.invoices.map((inv) => (inv.id === id ? { ...inv, ...data } : inv)),
        })),
      finalizeInvoice: (id) =>
        set((s) => ({
          invoices: s.invoices.map((inv) =>
            inv.id === id ? { ...inv, status: 'final', finalizedAt: new Date().toISOString() } : inv
          ),
        })),
      reopenInvoice: (id) =>
        set((s) => ({
          invoices: s.invoices.map((inv) =>
            inv.id === id ? { ...inv, status: 'draft', finalizedAt: undefined } : inv
          ),
        })),
      deleteInvoice: (id) =>
        set((s) => ({ invoices: s.invoices.filter((inv) => inv.id !== id) })),

      // ---------- Quotes ----------
      createQuoteForMonth: (clientId, monthKey) => {
        const state = get();
        const client = state.clients.find((c) => c.id === clientId);
        if (!client) throw new Error('Client not found');
        const inv = state.settings.invoicing;

        // Derive the tiered rates from the client's projects (fall back to the
        // Realize default: first 100 h @ $100, then $80).
        const projects = state.projects.filter((p) => p.clientId === clientId);
        const tiers = projects.find((p) => p.rateTiers && p.rateTiers.length > 0)?.rateTiers;
        const ret = state.settings.retainer;
        const useRetainer = !!ret?.enabled && ret.clientId === clientId;
        const rate1 = useRetainer ? ret!.tier1Rate : tiers?.[0]?.rate ?? client.hourlyRate ?? 100;
        const rate2 = useRetainer ? ret!.tier2Rate : tiers?.[1]?.rate ?? 80;
        const cap1 = useRetainer ? ret!.tier1Hours : tiers?.[0]?.uptoHours ?? 100;
        // A quote is the PO next month's invoice gets billed against, so it
        // asks for quoteTotal — deliberately ABOVE the invoice ceiling, so the
        // invoice always lands under it and never matches it exactly.
        const quoteTotal = useRetainer
          ? ret!.quoteTotal || ret!.monthlyTarget || ret!.monthlyCap
          : 0;
        const tier2Hours = useRetainer && rate2 > 0
          ? Math.max(0, Math.round(((quoteTotal - cap1 * rate1) / rate2) * 100) / 100)
          : 100;

        const issueDate = todayKey();
        const validUntil = addDaysToKey(issueDate, inv.quoteValidDays ?? 30);
        const number = formatInvoiceNumber(inv.quotePrefix || 'QUO-', inv.quoteNextNumber || 1);
        const monthLabel = monthKey ? formatMonthLong(parseMonthKey(monthKey)) : '';

        const quote: Quote = {
          id: uid(),
          number,
          issueDate,
          validUntil,
          clientId,
          monthKey,
          // Settings + client billing, backfilled from your latest invoice so a
          // quote never comes out missing your details.
          ...(() => {
            const p = resolveDocParties(state, clientId);
            return { billFrom: p.billFrom, billTo: p.billTo, payment: p.payment };
          })(),
          intro: monthLabel
            ? `Estimate for the ${monthLabel} monthly design retainer.`
            : 'Estimate for the monthly design retainer.',
          scope: DEFAULT_QUOTE_SCOPE.map((title) => ({ id: uid(), title })),
          lineItems: [
            { id: uid(), description: `Monthly design & studio retainer — first ${cap1} hours`, quantity: cap1, unitPrice: rate1 },
            { id: uid(), description: `Additional hours above ${cap1}`, quantity: tier2Hours, unitPrice: rate2 },
          ],
          taxRate: inv.defaultTaxRate || 0,
          terms: 'This is an estimate for the work described above; final billing is based on hours actually tracked.',
          currencySymbol: state.settings.currencySymbol,
          createdAt: new Date().toISOString(),
        };

        set((s) => ({
          quotes: [...s.quotes, quote],
          settings: {
            ...s.settings,
            invoicing: {
              ...s.settings.invoicing,
              quoteNextNumber: (s.settings.invoicing.quoteNextNumber || 1) + 1,
            },
          },
        }));
        return quote;
      },
      updateQuote: (id, data) =>
        set((s) => ({
          quotes: s.quotes.map((q) => (q.id === id ? { ...q, ...data } : q)),
        })),
      deleteQuote: (id) =>
        set((s) => ({ quotes: s.quotes.filter((q) => q.id !== id) })),

      // ---------- Recurring retainer billing ----------
      runMonthlyBillingIfDue: (force) => {
        const state = get();
        const r = state.settings.retainer;
        if (!r || !r.enabled || !r.clientId) return null;
        const client = state.clients.find((c) => c.id === r.clientId);
        if (!client) return null;

        // The latest cycle that should have run: this month once we're past the
        // run day, otherwise last month — which also catches a missed run.
        const thisMonth = monthKeyOf(new Date());
        const dueCycle =
          new Date().getDate() >= r.dayOfMonth ? thisMonth : addMonthsToKey(thisMonth, -1);
        if (!force && r.lastRunMonth === dueCycle) return null;

        const quoteCycle = addMonthsToKey(dueCycle, 1);
        const inv = state.settings.invoicing;

        // Invoice for the month that's ending.
        let invoiceId = state.invoices.find(
          (i) => i.clientId === r.clientId && i.monthKey === dueCycle
        )?.id;
        let createdInvoice = false;
        if (!invoiceId) {
          const projects = state.projects.filter((p) => p.clientId === r.clientId);
          const issueDate = todayKey();
          const parties = resolveDocParties(state, r.clientId);
          const invoice: Invoice = {
            id: uid(),
            number: formatInvoiceNumber(inv.numberPrefix || 'INV-', inv.nextNumber || 1),
            status: 'draft',
            issueDate,
            dueDate: addDaysToKey(issueDate, inv.defaultDueDays || 0),
            clientId: r.clientId,
            monthKey: dueCycle,
            billFrom: parties.billFrom,
            billTo: parties.billTo,
            payment: parties.payment,
            lineItems: buildRetainerLineItems(projects, state.entries, dueCycle, r),
            taxRate: inv.defaultTaxRate || 0,
            terms: parties.terms,
            currencySymbol: state.settings.currencySymbol,
            createdAt: new Date().toISOString(),
          };
          invoiceId = invoice.id;
          createdInvoice = true;
          set((s) => ({
            invoices: [...s.invoices, invoice],
            settings: {
              ...s.settings,
              invoicing: {
                ...s.settings.invoicing,
                nextNumber: (s.settings.invoicing.nextNumber || 1) + 1,
              },
            },
          }));
        }

        // Quote securing the month ahead.
        let quoteId = state.quotes.find(
          (q) => q.clientId === r.clientId && q.monthKey === quoteCycle
        )?.id;
        let createdQuote = false;
        if (!quoteId) {
          quoteId = get().createQuoteForMonth(r.clientId, quoteCycle).id;
          createdQuote = true;
        }

        set((s) => ({
          settings: {
            ...s.settings,
            retainer: { ...(s.settings.retainer ?? r), lastRunMonth: dueCycle },
          },
        }));
        return { invoiceId, quoteId, invoiceMonth: dueCycle, quoteMonth: quoteCycle, createdInvoice, createdQuote };
      },

      markBundleCollected: (cycle) =>
        set((s) => ({
          settings: {
            ...s.settings,
            retainer: { ...(s.settings.retainer ?? DEFAULT_RETAINER), lastBundleMonth: cycle },
          },
        })),

      // ---------- Planner: scheduled tasks ----------
      addScheduledTask: (data) => {
        const t: ScheduledTask = {
          ...data,
          id: uid(),
          status: data.status || 'todo',
          createdAt: new Date().toISOString(),
        };
        set((s) => ({ scheduledTasks: [...s.scheduledTasks, t] }));
        return t;
      },
      updateScheduledTask: (id, data) =>
        set((s) => ({
          scheduledTasks: s.scheduledTasks.map((t) => (t.id === id ? { ...t, ...data } : t)),
        })),
      deleteScheduledTask: (id) =>
        set((s) => ({
          scheduledTasks: s.scheduledTasks.filter((t) => t.id !== id),
          // Remove the task's own tracked time too — deleting the card clears its hours.
          // (Historical/billable entries aren't linked to a task, so they're untouched.)
          entries: s.entries.filter((e) => e.scheduledTaskId !== id),
        })),
      moveTaskToDay: (id, date) =>
        set((s) => ({
          scheduledTasks: s.scheduledTasks.map((t) => (t.id === id ? { ...t, date } : t)),
        })),
      setTaskStatus: (id, status) =>
        set((s) => ({
          scheduledTasks: s.scheduledTasks.map((t) => (t.id === id ? { ...t, status } : t)),
        })),
      startTaskTimer: (taskId, dateKey) => {
        const state = get();
        const task = state.scheduledTasks.find((t) => t.id === taskId);
        if (!task) return undefined;
        const projectId = task.projectId || state.projects[0]?.id;
        const category = state.settings.defaultTaskId || state.tasks[0]?.id;
        if (!projectId || !category) return undefined; // need a project + a task category to track
        get().stopTimer();
        const entry: Entry = {
          id: uid(),
          projectId,
          taskId: category,
          notes: task.title,
          // Track against the day you're viewing (defaults to today), so the time
          // lands on the same day the card shows — matching the hours editor.
          date: dateKey || todayKey(),
          durationSeconds: 0,
          isRunning: true,
          startedAt: new Date().toISOString(),
          scheduledTaskId: task.id,
        };
        set((s) => ({
          entries: [...s.entries, entry],
          scheduledTasks: s.scheduledTasks.map((t) =>
            t.id === taskId && t.status === 'todo' ? { ...t, status: 'doing' } : t
          ),
        }));
        return entry;
      },
      setTaskHours: (taskId, seconds, dateKey) =>
        set((s) => {
          const task = s.scheduledTasks.find((t) => t.id === taskId);
          if (!task) return {} as Partial<State>;
          const projectId = task.projectId || s.projects[0]?.id;
          const category = s.settings.defaultTaskId || s.tasks[0]?.id;
          // The hours field edits ONE day's tracked time (the day you're viewing
          // the task on). Entries on other days are left untouched, so editing a
          // task's hours on one day can never move time recorded on another day.
          const day = dateKey || todayKey();
          const rest = s.entries.filter(
            (e) => e.scheduledTaskId !== taskId || e.date !== day
          );
          const secs = Math.max(0, Math.floor(seconds));
          if (secs > 0 && projectId && category) {
            rest.push({
              id: uid(),
              projectId,
              taskId: category,
              notes: task.title,
              date: day,
              durationSeconds: secs,
              isRunning: false,
              scheduledTaskId: taskId,
            });
          }
          return { entries: rest };
        }),

      updateSettings: (data) =>
        set((s) => ({
          settings: {
            ...s.settings,
            ...data,
            invoicing: data.invoicing
              ? { ...s.settings.invoicing, ...data.invoicing }
              : s.settings.invoicing,
          },
        })),
      updateInvoicingSettings: (data) =>
        set((s) => ({
          settings: {
            ...s.settings,
            invoicing: {
              ...s.settings.invoicing,
              ...data,
              from: { ...s.settings.invoicing.from, ...(data.from ?? {}) },
              payment: { ...s.settings.invoicing.payment, ...(data.payment ?? {}) },
            },
          },
        })),

      // ---------- Data ----------
      exportAll: () => {
        const { clients, projects, tasks, entries, invoices, quotes, scheduledTasks, rateOverrides, settings } = get();
        return JSON.stringify(
          { version: 6, clients, projects, tasks, entries, invoices, quotes, scheduledTasks, rateOverrides, settings },
          null,
          2
        );
      },
      importAll: (json) => {
        try {
          const parsed = JSON.parse(json);
          if (!parsed || typeof parsed !== 'object') throw new Error('Invalid data');
          const {
            projects = [],
            tasks = [],
            entries = [],
            invoices = [],
            quotes = [],
            scheduledTasks = [],
            rateOverrides,
            settings,
          } = parsed;
          let { clients = [] } = parsed;
          if (
            !Array.isArray(projects) ||
            !Array.isArray(tasks) ||
            !Array.isArray(entries) ||
            !Array.isArray(invoices)
          ) {
            throw new Error('Missing required arrays');
          }
          const migrated = migrateLegacyProjects({ clients, projects });
          clients = migrated.clients ?? clients;
          const newProjects = migrated.projects ?? projects;
          set({
            clients,
            projects: newProjects,
            tasks,
            entries,
            invoices,
            quotes: Array.isArray(quotes) ? quotes : [],
            scheduledTasks: Array.isArray(scheduledTasks) ? scheduledTasks : [],
            rateOverrides: rateOverrides && typeof rateOverrides === 'object' ? rateOverrides : {},
            settings: normalizeSettings(settings),
          });
          return { ok: true };
        } catch (e) {
          return { ok: false, error: (e as Error).message };
        }
      },
      clearAll: () => set({ ...initialState }),
    }),
    {
      name: 'tracker:v1',
      version: 4,
      migrate: (persisted) => persisted as State,
      merge: (persisted, current) => {
        const p = (persisted ?? {}) as Partial<State>;
        const migrated = migrateLegacyProjects({
          clients: p.clients,
          projects: p.projects,
        });
        return {
          ...current,
          ...p,
          clients: migrated.clients ?? p.clients ?? [],
          projects: migrated.projects ?? p.projects ?? [],
          invoices: p.invoices ?? [],
          quotes: p.quotes ?? [],
          scheduledTasks: p.scheduledTasks ?? [],
          rateOverrides: p.rateOverrides ?? {},
          settings: normalizeSettings(p.settings),
        };
      },
    }
  )
);

// --- seed defaults for first run ---
export const seedIfEmpty = () => {
  // NEVER seed demo data when cloud sync is on. A returning user's data lives in
  // the cloud and is restored a moment after boot; seeding here races with that
  // restore and — worse — the seed mutations can be pushed up and clobber the
  // real cloud data. Cloud users simply start from their cloud state (empty only
  // if they genuinely have nothing yet).
  if (isCloudEnabled) return;
  const { clients, projects, tasks, addClient, addProject, addTask } = useStore.getState();
  if (clients.length === 0) {
    const personal = addClient({ name: 'Personal', color: '#171717', hourlyRate: undefined });
    addClient({ name: 'Acme Co.', color: '#0068d6', hourlyRate: 120 });
    if (projects.length === 0) {
      addProject({ clientId: personal.id, name: 'Site redesign', color: '#171717' });
      addProject({ clientId: personal.id, name: 'Learning', color: '#0F5D3A' });
    }
  }
  if (tasks.length === 0) {
    ['Development', 'Design', 'Research', 'Meetings', 'Writing'].forEach((name) => addTask(name));
  }
};

/** Helpers used by the report views to compute consistent earnings. */
export const computeProjectMonthAmount = (
  hours: number,
  project: Project | undefined,
  client: Client | undefined,
  monthOverride: number | undefined
): number => {
  if (monthOverride != null) return hours * monthOverride;
  if (project?.rateTiers && project.rateTiers.length > 0) {
    return computeTieredAmount(hours, project.rateTiers);
  }
  const rate = effectiveRate(project, client, undefined);
  return hours * rate;
};
