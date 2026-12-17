/**
 * Sends one test mail with this instance's SMTP settings (.env), to check the laptop can reach the mail server.
 *   node dist/tools/mail-test.js someone@oig.co.il
 * Changes nothing in the app or in SAP.
 */
import nodemailer from 'nodemailer';
import { loadDotEnv } from '../env.js';

loadDotEnv();
const to = process.argv[2];
const host = process.env.SMTP_HOST?.trim();
const from = process.env.MAIL_FROM?.trim();
const port = Number(process.env.SMTP_PORT || 25);
if (!to || !host || !from) {
  console.log('FAIL  usage: node dist/tools/mail-test.js <to>   (needs SMTP_HOST and MAIL_FROM in .env)');
  process.exit(1);
}
const t = nodemailer.createTransport({ host, port, secure: false, connectionTimeout: 15_000, greetingTimeout: 15_000 });
try {
  const info = await t.sendMail({
    from,
    to,
    subject: `ספירת מלאי: בדיקת מייל (${process.env.COMPANY_NAME ?? ''})`,
    text: '\u200Fזו בדיקה של שליחת מייל ממערכת ספירת המלאי. אין צורך לעשות דבר.',
  });
  console.log(`OK    sent via ${host}:${port} from ${from} to ${to} – ${info.response}`);
} catch (e) {
  console.log(`FAIL  ${host}:${port}: ${e instanceof Error ? e.message : e}`);
  process.exit(1);
}
