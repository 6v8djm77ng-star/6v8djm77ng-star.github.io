import nodemailer from 'nodemailer';

/**
 * E-mail notifications. Best effort: a failed mail is logged and never blocks or undoes the action that caused it.
 * Default transport = Microsoft 365 "direct send": SMTP to the domain's MX on port 25, no password, internal
 * recipients only. Empty SMTP_HOST = notifications off.
 */
export interface RoundClosedInfo {
  roundId: number;
  roundName: string;
  warehouses: string[];
  closedBy: string;
  closedAt: Date;
  countedLines: number;
  diffs: number;
  uncountedWithStock: number;
  movements: number;
  note?: string;
}

export interface Notifier {
  roundClosed(info: RoundClosedInfo): Promise<void>;
}

export const noopNotifier: Notifier = { roundClosed: async () => {} };

export interface MailConfig {
  host: string;
  port: number;
  from: string;
  roundClosedTo: string[];
  appUrl?: string;
  companyName?: string;
}

// Every line starts with U+200F so Outlook shows the plain-text mail right-to-left.
const rtl = (lines: string[]) => lines.map((l) => '\u200F' + l).join('\r\n');

export function roundClosedMessage(cfg: Pick<MailConfig, 'appUrl' | 'companyName'>, i: RoundClosedInfo) {
  const company = cfg.companyName ? ` ${cfg.companyName}` : '';
  const when = new Intl.DateTimeFormat('he-IL', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Jerusalem' }).format(i.closedAt);
  const link = cfg.appUrl ? `${cfg.appUrl.replace(/\/+$/, '')}/rounds/${i.roundId}/close` : '';
  const lines = [
    `סבב הספירה "${i.roundName}" נסגר וממתין להעברה ל-SAP.`,
    '',
    `נסגר ע"י: ${i.closedBy} · ${when}`,
    `מחסנים: ${i.warehouses.join(', ')}`,
    `פריטים שנספרו: ${i.countedLines}, מתוכם ${i.diffs} עם הפרש מול SAP.`,
  ];
  if (i.uncountedWithStock > 0) lines.push(`${i.uncountedWithStock} פריטים עם יתרה לא נספרו. הם לא נשלחים ל-SAP והיתרה שלהם לא משתנה.`);
  if (i.movements > 0) lines.push(`${i.movements} תנועות מלאי ב-SAP בזמן הספירה. הסבר: ${i.note ?? ''}`);
  lines.push('', 'מה עכשיו: לבדוק את ההפרשים ולהעביר ל-SAP כטיוטה (מסמך ספירה פתוח, בלי שינוי מלאי).');
  if (link) lines.push(link);
  return { subject: `ספירת מלאי${company}: סבב "${i.roundName}" נסגר וממתין להעברה ל-SAP`, text: rtl(lines) };
}

export function smtpNotifier(cfg: MailConfig, log: (msg: string) => void): Notifier {
  const transport = nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: false, // STARTTLS when the server offers it
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
  });
  return {
    async roundClosed(info) {
      if (!cfg.roundClosedTo.length) return;
      const m = roundClosedMessage(cfg, info);
      try {
        await transport.sendMail({ from: cfg.from, to: cfg.roundClosedTo, subject: m.subject, text: m.text });
        log(`mail: round ${info.roundId} closed -> ${cfg.roundClosedTo.join(', ')}`);
      } catch (e) {
        log(`mail FAILED: round ${info.roundId} closed -> ${cfg.roundClosedTo.join(', ')}: ${e instanceof Error ? e.message : e}`);
      }
    },
  };
}
