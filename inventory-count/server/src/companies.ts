/** One company the user can switch to. Each company is a separate instance (own DB, own SAP login). */
export interface CompanyLink {
  key: string;
  label: string;
  /** Same instance reached different ways (Tailscale https, office LAN http). The browser picks the one on its own host. */
  urls: string[];
}

/**
 * COMPANY_LINKS="oig|או.אי.ג'י.|https://host,http://pc:8081;uniko|יוניקו|https://host:10000,http://pc:8082"
 * Bad entries are skipped, never thrown: a typo here must not stop the counting server.
 */
export function parseCompanyLinks(raw: string | undefined): CompanyLink[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: CompanyLink[] = [];
  for (const part of raw.split(';')) {
    const [key, label, urls] = part.split('|').map((s) => (s ?? '').trim());
    if (!key || !label || !urls || !/^[a-z0-9_-]{1,20}$/i.test(key) || seen.has(key.toLowerCase())) continue;
    const list = urls
      .split(',')
      .map((u) => u.trim().replace(/\/+$/, ''))
      .filter((u) => {
        try {
          const p = new URL(u);
          return (p.protocol === 'http:' || p.protocol === 'https:') && p.pathname === '/' && !p.search && !p.username;
        } catch {
          return false;
        }
      });
    if (!list.length) continue;
    seen.add(key.toLowerCase());
    out.push({ key: key.toLowerCase(), label: label.slice(0, 40), urls: list });
  }
  return out;
}
