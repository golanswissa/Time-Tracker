export type ProjectStatus = 'active' | 'archived';

export interface Client {
  id: string;
  name: string;
  color: string;
  /** Default hourly rate for all projects under this client. Projects may override. */
  hourlyRate?: number;
  notes?: string;
  /** Bill-to details used when generating invoices for this client. */
  billing?: ClientBilling;
  createdAt: string;
}

export interface ClientBilling {
  companyName?: string;
  contactName?: string;
  email?: string;
  /** Multi-line address. Newlines preserved on the invoice. */
  address?: string;
}

/**
 * A tier in a rate plan. Hours below `uptoHours` (cumulative for the month)
 * bill at `rate`. The last tier should omit `uptoHours` to mean "no cap".
 */
export interface RateTier {
  uptoHours?: number;
  rate: number;
}

export interface Project {
  id: string;
  clientId: string;
  name: string;
  color: string;
  status: ProjectStatus;
  /** Short one-line description shown on the project card. */
  description?: string;
  /** Optional cover image URL. When absent, a generated geometric pattern is used. */
  image?: string;
  /** Project-level override of the client's hourly rate. Undefined = inherit client rate. */
  hourlyRate?: number;
  /**
   * Optional tiered billing. When set, monthly invoices for this project split
   * hours into segments per tier instead of using a flat rate.
   * If a month override is set on this project, it takes precedence over tiers.
   */
  rateTiers?: RateTier[];
  createdAt: string;
}

/**
 * Per-month rate overrides. Outer key is YYYY-MM (local), inner key is projectId.
 */
export type RateOverrides = Record<string, Record<string, number>>;

export interface Task {
  id: string;
  name: string;
  active: boolean;
}

export interface Entry {
  id: string;
  projectId: string;
  taskId: string;
  notes: string;
  date: string; // YYYY-MM-DD (local)
  durationSeconds: number;
  isRunning: boolean;
  startedAt?: string;
  /** If this entry was tracked against a planner task, its id. */
  scheduledTaskId?: string;
}

/* ----------------------- Planner (scheduled tasks) ----------------------- */

export type TaskStatus = 'todo' | 'doing' | 'done' | 'blocked';
export type TaskPriority = 'asap' | 'high' | 'normal' | 'low';
export type TaskKind = 'design' | 'print' | 'meeting' | 'email' | 'admin';

/**
 * A planned, schedulable to-do — distinct from `Task` (which is a time-entry
 * category). Lives on the Plan board, can have a deadline, and accumulates
 * actual hours from linked time entries.
 */
export interface ScheduledTask {
  id: string;
  title: string;
  description?: string;
  /** Free-form notes / links. Lives only in the side panel, never on the card. */
  notes?: string;
  clientId?: string;
  projectId?: string;
  /** Day this task is scheduled on (YYYY-MM-DD, local). */
  date: string;
  /** Optional hard deadline (YYYY-MM-DD, local). */
  deadline?: string;
  status: TaskStatus;
  priority: TaskPriority;
  kind: TaskKind;
  /** Planning estimate, in hours. */
  estimateHours?: number;
  /** URLs pulled from the source message (Figma, Drive, …). */
  links?: string[];
  /** Image attachments as data URLs (pasted screenshots). */
  attachments?: string[];
  /** Where it came from. */
  source?: 'manual' | 'paste';
  /** Original pasted text, if created from a capture. */
  rawText?: string;
  createdAt: string;
}

export type WeekStart = 'mon' | 'sun';
export type TimeFormat = 'hhmm' | 'decimal';
/** Theme: follow the clock (5pm–6am = night), or force day/night. */
export type ThemeMode = 'auto' | 'day' | 'night';

export interface InvoiceFromDetails {
  name?: string;
  email?: string;
  address?: string;
}

export interface InvoicePaymentDetails {
  bankName?: string;
  accountName?: string;
  accountNumber?: string;
  bsb?: string;
  swift?: string;
  bankAddress?: string;
}

export interface InvoicingSettings {
  from: InvoiceFromDetails;
  payment: InvoicePaymentDetails;
  /** Default payment terms shown on every invoice. */
  terms?: string;
  /** Default invoice number prefix, e.g. "INV-". */
  numberPrefix: string;
  /** Next invoice number to assign. Auto-increments on creation. */
  nextNumber: number;
  /** Default due-by horizon, in days from issue date. */
  defaultDueDays: number;
  /** Default tax rate (percentage, 0-100). 0 disables tax line. */
  defaultTaxRate: number;
  /** Quote number prefix, e.g. "QUO-". */
  quotePrefix?: string;
  /** Next quote number to assign. Auto-increments on creation. */
  quoteNextNumber?: number;
  /** Default validity horizon for a quote, in days from issue date. */
  quoteValidDays?: number;
}

/**
 * Recurring monthly retainer billing. On/after `dayOfMonth` the app drafts the
 * invoice for the month that's ending plus the quote securing the next month,
 * both sized to `monthlyCap` using the tiered rate.
 */
export interface RetainerSettings {
  enabled: boolean;
  /** Client the retainer is with. */
  clientId?: string;
  /** Day of the month the run fires (e.g. 29). */
  dayOfMonth: number;
  /** Agreed monthly ceiling, e.g. 18000 — the figure not to blow past. */
  monthlyCap: number;
  /**
   * Ceiling an INVOICE may reach, e.g. 18250. Defaults to the cap. Kept off a
   * round number so the total reads like real tracked work.
   */
  monthlyTarget?: number;
  /**
   * What a QUOTE asks for, e.g. 18410. Must sit ABOVE monthlyTarget: the quote
   * is the PO the following month's invoice is billed against, so the invoice
   * has to land under it — never equal to it, never over.
   */
  quoteTotal?: number;
  /** Hours billed at the top rate before the lower rate kicks in. */
  tier1Hours: number;
  tier1Rate: number;
  tier2Rate: number;
  /** Cycle (YYYY-MM) the run last completed, so it only fires once a month. */
  lastRunMonth?: string;
  /**
   * Cycle (YYYY-MM) whose bundle has been downloaded or dismissed. While this
   * trails `lastRunMonth` the app shows the "ready to download" notification,
   * so it survives reloads instead of flashing once and vanishing.
   */
  lastBundleMonth?: string;
}

export interface Settings {
  weekStart: WeekStart;
  timeFormat: TimeFormat;
  /** Theme override; defaults to 'auto' (time-based). */
  themeMode?: ThemeMode;
  currencySymbol: string;
  defaultProjectId?: string;
  defaultTaskId?: string;
  invoicing: InvoicingSettings;
  retainer?: RetainerSettings;
}

export interface InvoiceLineItem {
  id: string;
  description: string;
  /** Quantity — typically hours, but can be units for flat-fee items. */
  quantity: number;
  unitPrice: number;
}

export type InvoiceStatus = 'draft' | 'final';

export interface Invoice {
  id: string;
  number: string;
  status: InvoiceStatus;
  issueDate: string; // YYYY-MM-DD
  dueDate: string;
  clientId: string;
  /** If generated from a monthly report, the month it covers (YYYY-MM). */
  monthKey?: string;
  /** Snapshotted at creation; editable on draft. */
  billFrom: InvoiceFromDetails;
  billTo: ClientBilling;
  payment: InvoicePaymentDetails;
  lineItems: InvoiceLineItem[];
  /** Tax rate (percentage). 0 means no tax line. */
  taxRate: number;
  notes?: string;
  terms?: string;
  currencySymbol: string;
  createdAt: string;
  finalizedAt?: string;
}

/* --------------------------------- Quotes -------------------------------- */

/** One line of the "Scope of work" list on a quote (title + optional detail). */
export interface QuoteScopeItem {
  id: string;
  title: string;
  detail?: string;
}

/**
 * A quote / estimate for upcoming work. Reuses the invoice's document chrome
 * (From / Bill-To / payment / terms) but its body is a scope-of-work list plus
 * an hours × rate estimate (reusing InvoiceLineItem for the pricing lines).
 */
export interface Quote {
  id: string;
  number: string; // e.g. QUO-001
  issueDate: string; // YYYY-MM-DD
  /** Quote is valid until this date. */
  validUntil: string;
  clientId: string;
  /** The month this quote covers (YYYY-MM), if generated for one. */
  monthKey?: string;
  /** Snapshotted at creation; editable. */
  billFrom: InvoiceFromDetails;
  billTo: ClientBilling;
  payment: InvoicePaymentDetails;
  /** One-line intro above the scope list. */
  intro?: string;
  /** The scope-of-work items. */
  scope: QuoteScopeItem[];
  /** Pricing lines (hours × rate). Reuses the invoice line-item shape. */
  lineItems: InvoiceLineItem[];
  /** Tax rate (percentage). 0 means no tax line. */
  taxRate: number;
  notes?: string;
  terms?: string;
  currencySymbol: string;
  createdAt: string;
}

export type Route =
  | 'timer'
  | 'today'
  | 'plan'
  | 'clients'
  | 'reports'
  | 'projects'
  | 'tasks'
  | 'invoices'
  | 'settings';
