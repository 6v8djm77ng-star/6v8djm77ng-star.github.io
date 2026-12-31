import { readFileSync, existsSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { loadDotEnv } from './env.js';
import { openDatabase } from './db/database.js';
import { buildApp, createServices } from './http/app.js';
import { createSapGateway } from './sap/index.js';
import { startHttps } from './https.js';
import { confirmRestart, watchRestart } from './restart.js';
import { noopNotifier, smtpNotifier } from './notify/mailer.js';
import { httpLabelPrinter } from './labels/printer.js';
import { parseCompanyLinks } from './companies.js';

loadDotEnv();
const cfg = loadConfig();
const here = dirname(fileURLToPath(import.meta.url));
const db = openDatabase(resolve(cfg.DB_PATH));
const sap = createSapGateway(cfg);
const notifier =
  cfg.SMTP_HOST && cfg.MAIL_FROM
    ? smtpNotifier(
        {
          host: cfg.SMTP_HOST,
          port: cfg.SMTP_PORT,
          from: cfg.MAIL_FROM,
          roundClosedTo: cfg.NOTIFY_ROUND_CLOSED_TO,
          appUrl: cfg.APP_URL,
          companyName: cfg.COMPANY_NAME,
        },
        (m) => console.log(m),
      )
    : noopNotifier;
const labelPrinter =
  cfg.LABEL_PRINT_URL && cfg.LABEL_PRINT_TOKEN ? httpLabelPrinter(cfg.LABEL_PRINT_URL, cfg.LABEL_PRINT_TOKEN) : undefined;
const services = createServices(db, sap, {
  ...cfg,
  notifier,
  labelPrinter,
  labelDefaultPrinter: cfg.LABEL_DEFAULT_PRINTER,
  // 18.12 (Izik): only Maly creates item masters in SAP, by hand. The app never does, whatever SAP_ALLOW_ITEM_CREATE says.
  allowItemCreate: false,
  sapPosters: cfg.SAP_POSTERS,
  sapApprovers: cfg.SAP_APPROVERS,
  userAdmins: cfg.USER_ADMINS,
  counterCreators: cfg.COUNTER_CREATORS,
  allowPosting: cfg.SAP_ALLOW_POSTING,
});

if (await services.users.ensureBootstrapAdmin(cfg.BOOTSTRAP_ADMIN_USERNAME, cfg.BOOTSTRAP_ADMIN_PIN)) {
  console.log(`Created first manager "${cfg.BOOTSTRAP_ADMIN_USERNAME}". Change the PIN after first login.`);
}

const app = await buildApp({
  services,
  sapMode: cfg.SAP_MODE,
  companyName: cfg.COMPANY_NAME || undefined,
  companyKey: cfg.COMPANY_KEY || undefined,
  sapDatabases: cfg.SAP_MODE === 'live' ? { sql: cfg.SAP_SQL_DATABASE, serviceLayer: cfg.SL_COMPANY_DB } : undefined,
  companies: parseCompanyLinks(cfg.COMPANY_LINKS),
  cookieSecure: cfg.COOKIE_SECURE,
  cookieName: cfg.SESSION_COOKIE || undefined,
  ssoSecret: cfg.SSO_SECRET || undefined,
  webDist: resolve(here, '../../web/dist'),
  logger: true,
});

await app.listen({ port: cfg.PORT, host: cfg.HOST });
await startHttps(app, {
  port: cfg.HTTPS_PORT,
  host: cfg.HOST,
  certFile: cfg.TLS_CERT_FILE,
  keyFile: cfg.TLS_KEY_FILE,
  baseDir: process.cwd(),
});
const logsDir = resolve(process.cwd(), 'logs');
confirmRestart(logsDir, app.log);
app.log.info(`SAP mode: ${cfg.SAP_MODE}`);
if ('source' in sap) app.log.info(`Demo items source: ${(sap as { source: string }).source === 'file' ? resolve(cfg.MOCK_DATA_PATH) : 'built-in sample data'}`);

// Daily online backup (consistent while running, WAL-safe). Keeps the last 14 copies.
const backupDir = resolve(dirname(resolve(cfg.DB_PATH)), 'backups');
const runBackup = async () => {
  try {
    mkdirSync(backupDir, { recursive: true });
    const file = resolve(backupDir, `inventory-${new Date().toISOString().slice(0, 10)}.db`);
    await db.backup(file);
    const old = readdirSync(backupDir).filter((f) => f.startsWith('inventory-') && f.endsWith('.db')).sort().slice(0, -14);
    old.forEach((f) => unlinkSync(resolve(backupDir, f)));
    app.log.info(`Backup written: ${file}`);
  } catch (e) {
    app.log.error(e, 'Backup failed');
  }
};
void runBackup();
const backupTimer = setInterval(() => void runBackup(), 24 * 3600 * 1000);
backupTimer.unref();

let shuttingDown = false;
const shutdown = async (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  app.log.info(`${signal} received, shutting down`);
  // Never hang on a stuck connection: in-flight requests get 10 s, then exit anyway.
  setTimeout(() => process.exit(0), 10_000).unref();
  try {
    await app.close();
    await sap.close();
  } catch (e) {
    app.log.error(e, 'Error during shutdown');
  } finally {
    db.close();
    process.exit(0);
  }
};
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
if (cfg.RESTART_WATCH) watchRestart(logsDir, () => void shutdown('restart.request'), app.log);
