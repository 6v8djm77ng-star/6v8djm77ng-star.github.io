import type { SapGateway } from '../sap/types.js';
import { openDocumentConflict, SapRefusedError } from '../sap/refused.js';

/**
 * Izik 31.12: "failed, or the answer did not arrive" was shown for every failure, so Maly pressed again and again
 * while an old counting document in SAP held one of the items. When SAP said why, the screen says it too.
 * `notCreated`: SAP refused for a reason that proves no document was made, so the send is not left as unclear.
 */
export async function explainSendFailure(sap: SapGateway, e: unknown): Promise<{ message: string; notCreated: boolean }> {
  if (!(e instanceof SapRefusedError)) {
    return {
      message: 'יצירת מסמך הספירה ב-SAP נכשלה או שהתשובה לא הגיעה. בניסיון הבא המערכת תבדוק קודם ב-SAP אם המסמך כבר נוצר, ולא תיצור מסמך שני.',
      notCreated: false,
    };
  }
  const c = openDocumentConflict(e.sapMessage);
  if (!c) {
    return { message: `SAP דחה את מסמך הספירה. הסיבה שהתקבלה מ-SAP: ${e.sapMessage.slice(0, 250)}`, notCreated: false };
  }
  // the number only helps; without it the message is still right
  const docs = await sap.findOpenCountings(c.itemCode, c.warehouse).catch(() => [] as number[]);
  const which = docs.length ? `מסמך ספירה ${docs.join(', ')}` : 'מסמך ספירה אחר';
  return {
    message:
      `לא נוצר מסמך ב-SAP. פריט ${c.itemCode} במחסן ${c.warehouse} כבר נמצא ב${which}, שעדיין פתוח ב-SAP. ` +
      'שליחה חוזרת תיכשל כל עוד הוא פתוח. לפני שסוגרים אותו או מעדכנים ממנו מלאי, צריך לבדוק מה רשום בו.',
    notCreated: true,
  };
}
