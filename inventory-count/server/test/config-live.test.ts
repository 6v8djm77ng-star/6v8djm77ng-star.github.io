import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

const live = {
  SAP_MODE: 'live',
  SAP_SQL_SERVER: 'sap',
  SAP_SQL_DATABASE: 'SAP_OIG',
  SAP_SQL_USER: 'reader',
  SAP_SQL_PASSWORD: 'x',
  SL_URL: 'https://sap:50000/b1s/v1',
  SL_COMPANY_DB: 'SAP_OIG',
  SL_USER: 'u',
  SL_PASSWORD: 'p',
};

describe('live config', () => {
  it('accepts the same company for reads and writes', () => {
    expect(loadConfig({ ...live, SL_COMPANY_DB: 'sap_oig' }).SAP_MODE).toBe('live');
  });
  it('refuses reading one company and writing to another', () => {
    expect(() => loadConfig({ ...live, SL_COMPANY_DB: 'SAP_UNIKO' })).toThrow(/same company/);
  });
  it('reads the company name', () => {
    expect(loadConfig({ COMPANY_NAME: 'יוניקו' }).COMPANY_NAME).toBe('יוניקו');
  });
});
