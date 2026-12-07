import type { SerialNo } from './types.js';

/**
 * READ-ONLY. Serials in stock per warehouse for serial-managed items (OITM.ManSerNum = 'Y').
 * OSRN = serial master data (DistNumber = serial number, MnfSerial = manufacturer serial "מס"ד יצרן"),
 * OSRQ = quantity per warehouse. A unit is in stock when OSRQ.Quantity > 0.
 */
export function serialsQuery(whList: string, extraWhere = '') {
  return `
    SELECT Q.WhsCode, N.ItemCode, N.DistNumber, N.MnfSerial
    FROM OSRQ Q WITH (NOLOCK)
    JOIN OSRN N WITH (NOLOCK) ON N.ItemCode = Q.ItemCode AND N.SysNumber = Q.SysNumber
    JOIN OITM I WITH (NOLOCK) ON I.ItemCode = Q.ItemCode
    WHERE Q.WhsCode IN (${whList}) AND Q.Quantity > 0 AND I.ManSerNum = 'Y' ${extraWhere}`;
}

/** Groups rows by "warehouse|itemCode". */
export function groupSerials(rows: Record<string, unknown>[]) {
  const map = new Map<string, SerialNo[]>();
  for (const r of rows) {
    const serial = String(r.DistNumber ?? '').trim();
    const mnf = String(r.MnfSerial ?? '').trim();
    if (!serial && !mnf) continue;
    const key = `${String(r.WhsCode)}|${String(r.ItemCode)}`;
    if (!map.has(key)) map.set(key, []);
    map.get(key)!.push({ serial: serial || mnf, mnfSerial: mnf || null });
  }
  return map;
}
