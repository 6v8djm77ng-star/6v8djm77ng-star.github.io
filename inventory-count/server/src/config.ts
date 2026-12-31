import { z } from 'zod';

const bool = z
  .string()
  .optional()
  .transform((v) => v === 'true' || v === '1');

const schema = z.object({
  PORT: z.coerce.number().int().positive().default(8080),
  HOST: z.string().default('0.0.0.0'),
  // Optional HTTPS listener (camera needs a secure context). All three must be set; empty = off.
  HTTPS_PORT: z.preprocess((v) => (v === '' ? undefined : v), z.coerce.number().int().positive().optional()),
  TLS_CERT_FILE: z.string().optional(),
  TLS_KEY_FILE: z.string().optional(),
  DB_PATH: z.string().default('./data/inventory.db'),
  // Deploys restart the server by creating logs/restart.request (no admin rights needed). On unless 'false'.
  RESTART_WATCH: z
    .string()
    .optional()
    .transform((v) => v !== 'false'),
  COOKIE_SECURE: bool,
  // Different per instance on the same host (browsers share cookies across ports). Empty = ic_session.
  SESSION_COOKIE: z.string().regex(/^[A-Za-z0-9_]*$/).optional(),
  // Shown in the header and login screen so each instance shows which SAP company it counts.
  COMPANY_NAME: z.string().trim().max(60).optional(),
  // Company switcher: this instance's key and every company's links (see companies.ts). Empty = no switcher.
  COMPANY_KEY: z.string().trim().toLowerCase().optional(),
  COMPANY_LINKS: z.string().optional(),
  // One login for every company (Izik 21/12): the same random secret (32+ chars) in each company's .env. Empty = off.
  SSO_SECRET: z.string().trim().optional().refine((v) => !v || v.length >= 32, 'SSO_SECRET must be at least 32 characters'),
  BOOTSTRAP_ADMIN_USERNAME: z.string().default('admin'),
  BOOTSTRAP_ADMIN_PIN: z.string().optional(),
  WAREHOUSES: z.string().default('15:מחסן מעבדה,151:מחסן צבר'),
  SAP_MODE: z.enum(['mock', 'live']).default('mock'),
  // demo mode only: items file (real SKUs, read-only extract). Falls back to built-in sample data if missing.
  MOCK_DATA_PATH: z.string().default('./data/mock-items.json'),
  SAP_SQL_SERVER: z.string().optional(),
  SAP_SQL_DATABASE: z.string().optional(),
  SAP_SQL_USER: z.string().optional(),
  SAP_SQL_PASSWORD: z.string().optional(),
  SAP_SQL_ENCRYPT: bool,
  SL_URL: z.string().optional(),
  // Optional READ-ONLY reference company (e.g. TEST_OIG): describes items that are missing in the counted company.
  SAP_LOOKUP_DATABASE: z.string().optional(),
  SAP_LOOKUP_LABEL: z.string().default('TEST'),
  // Writes item masters to SAP (copied from the reference company). OFF unless explicitly 'true'.
  SAP_ALLOW_ITEM_CREATE: bool,
  // Usernames (comma separated) allowed to transfer counts to SAP. Set only here, never from the app's screens.
  SAP_POSTERS: z
    .string()
    .optional()
    .transform((v) => (v ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)),
  // Who approves a send to SAP before the poster can make it (Izik 31.12: counts were sent before he checked them).
  // Default: Izik's admin user. An empty value turns the approval step off.
  SAP_APPROVERS: z
    .string()
    .default('admin')
    .transform((v) => v.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)),
  // Usernames that manage users (add users, change PINs and roles). Izik 19.12: his admin user and Moti.
  USER_ADMINS: z
    .string()
    .default('admin,moti')
    .transform((v) => v.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)),
  // Managers who may also add COUNTERS only: no managers, no PIN/role/status changes. Izik 28.12: Shay. Empty = nobody.
  COUNTER_CREATORS: z
    .string()
    .default('shay')
    .transform((v) => v.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)),
  // WRITE that changes stock: Inventory Posting from the counting document. OFF unless explicitly 'true'.
  SAP_ALLOW_POSTING: bool,
  // E-mail notifications (Microsoft 365 direct send: the domain's MX host, port 25, internal recipients). Empty = off.
  SMTP_HOST: z.string().trim().optional(),
  SMTP_PORT: z.coerce.number().int().default(25),
  MAIL_FROM: z.string().trim().optional(),
  // Lab label engine (lab-refurb) reprint: base URL and a PRINT-ONLY token. Empty = no label button.
  LABEL_PRINT_URL: z.string().trim().optional(),
  LABEL_PRINT_TOKEN: z.string().trim().optional(),
  /** Printer key every tap goes to (the engine's LABEL_PRINTERS_EXTRA key, e.g. warehouse). Empty = the lab. */
  LABEL_DEFAULT_PRINTER: z.preprocess((v) => (typeof v === 'string' ? v.trim().toLowerCase() : v), z.union([z.literal(''), z.string().regex(/^[a-z0-9_-]{1,20}$/)]).default('warehouse')),
  // Who is told by mail that a round was closed and waits for the SAP transfer (comma separated addresses).
  NOTIFY_ROUND_CLOSED_TO: z
    .string()
    .optional()
    .transform((v) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean)),
  // This instance's address as users open it, for links in e-mails (e.g. http://LT-Izik-office:8081).
  APP_URL: z.string().trim().optional(),
  SL_COMPANY_DB: z.string().optional(),
  SL_USER: z.string().optional(),
  SL_PASSWORD: z.string().optional(),
  /** Inventory Posting price source (SL enum name). Empty = the one used by the company's latest stock posting. */
  SL_POSTING_PRICE_SOURCE: z.string().optional(),
  SL_TLS_VERIFY: z
    .string()
    .optional()
    .transform((v) => v !== 'false'),
});

export type Config = z.infer<typeof schema> & {
  warehouses: { code: string; name: string }[];
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.parse(env);
  const warehouses = parsed.WAREHOUSES.split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const [code, ...name] = part.split(':');
      return { code: (code ?? '').trim(), name: name.join(':').trim() || (code ?? '').trim() };
    });
  if (warehouses.length === 0) throw new Error('WAREHOUSES must list at least one warehouse');
  if (parsed.SAP_MODE === 'live') {
    const missing = [
      'SAP_SQL_SERVER',
      'SAP_SQL_DATABASE',
      'SAP_SQL_USER',
      'SAP_SQL_PASSWORD',
      'SL_URL',
      'SL_COMPANY_DB',
      'SL_USER',
      'SL_PASSWORD',
    ].filter((k) => !parsed[k as keyof typeof parsed]);
    if (missing.length) throw new Error(`SAP_MODE=live requires: ${missing.join(', ')}`);
    // Reads (SQL) and the counting document (Service Layer) must target the same SAP company.
    if (parsed.SAP_SQL_DATABASE!.toLowerCase() !== parsed.SL_COMPANY_DB!.toLowerCase()) {
      throw new Error(`SAP_SQL_DATABASE (${parsed.SAP_SQL_DATABASE}) and SL_COMPANY_DB (${parsed.SL_COMPANY_DB}) must be the same company`);
    }
  }
  return { ...parsed, warehouses };
}
