import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MockSapGateway } from '../src/sap/mock.js';

const dir = mkdtempSync(join(tmpdir(), 'mockitems-'));
const longName = 'ידית לקומקום חשמלי נירוסטה דגם 1.7 ליטר – חלק חילוף מקורי כולל ברגים ואטם סיליקון';

describe('demo mode with a real-items file', () => {
  it('loads items from the file (object or array form, BOM tolerated)', async () => {
    const file = join(dir, 'items.json');
    writeFileSync(
      file,
      '﻿' +
        JSON.stringify({
          items: [
            { warehouse: '15', itemCode: 'SP-10023', itemName: longName, barcodes: ['7290012345678', ''], onHand: 4 },
            { warehouse: '151', itemCode: 'ACC-77', itemName: 'מתאם', onHand: 0 },
          ],
        }),
    );
    const sap = new MockSapGateway(file);
    expect(sap.source).toBe('file');
    const snap = await sap.loadSnapshot(['15']);
    expect(snap.rows).toEqual([{ warehouse: '15', itemCode: 'SP-10023', itemName: longName, barcodes: ['7290012345678'], onHand: 4 }]);
  });

  it('falls back to built-in sample data when the file is missing', async () => {
    const sap = new MockSapGateway(join(dir, 'nope.json'));
    expect(sap.source).toBe('seed');
    expect((await sap.loadSnapshot(['151'])).rows.some((r) => r.itemCode === '1111')).toBe(true);
  });

  it('refuses a malformed file with a clear message instead of starting with bad data', () => {
    const file = join(dir, 'bad.json');
    writeFileSync(file, JSON.stringify([{ warehouse: 15, itemCode: 'X' }]));
    expect(() => new MockSapGateway(file)).toThrow(/item #1 must have/);
  });
});
