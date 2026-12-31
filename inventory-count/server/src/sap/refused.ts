/** SAP answered and said no (HTTP 400 with a business error): unlike a timeout, it is known what happened. */
export class SapRefusedError extends Error {
  constructor(
    message: string,
    /** SAP's own text, e.g. "1470000497 - Item 20279 in warehouse 01 has already been added to another open document" */
    public sapMessage: string,
  ) {
    super(message);
    this.name = 'SapRefusedError';
  }
}

/** The business text inside a Service Layer error body, or null when the body is something else. */
export function sapErrorText(body: string): string | null {
  try {
    const m = (JSON.parse(body) as { error?: { message?: string | { value?: string } } }).error?.message;
    const text = typeof m === 'string' ? m : m?.value;
    return text?.trim() || null;
  } catch {
    return null;
  }
}

/** The item and warehouse SAP names when the item is already in another open counting document. */
export function openDocumentConflict(sapMessage: string): { itemCode: string; warehouse: string } | null {
  if (!sapMessage.includes('1470000497')) return null;
  const m = /Item (.+?) in warehouse (\S+) has already been added/.exec(sapMessage);
  return m ? { itemCode: m[1]!, warehouse: m[2]! } : null;
}
