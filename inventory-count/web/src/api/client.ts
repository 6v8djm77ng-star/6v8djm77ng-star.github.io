export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
  get isNetwork() {
    return this.status === 0;
  }
}

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      credentials: 'same-origin',
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, 'NETWORK', 'אין חיבור לשרת. הפעולה לא נשמרה.');
  }
  if (res.ok) return (await res.json()) as T;
  let payload: { error?: { code: string; message: string; details?: unknown } } = {};
  try {
    payload = await res.json();
  } catch {
    /* non-JSON error */
  }
  if (res.status === 401) window.dispatchEvent(new Event('auth:expired'));
  throw new ApiError(
    res.status,
    payload.error?.code ?? 'HTTP',
    payload.error?.message ?? `שגיאה ${res.status}`,
    payload.error?.details,
  );
}

export const api = {
  get: <T>(url: string) => request<T>('GET', url),
  post: <T>(url: string, body?: unknown) => request<T>('POST', url, body ?? {}),
  patch: <T>(url: string, body: unknown) => request<T>('PATCH', url, body),
};

// ---------- shared types (mirror server responses) ----------
export type Role = 'counter' | 'manager';
export interface User {
  id: number;
  username: string;
  displayName: string;
  role: Role;
  active: boolean;
  /** May transfer closed rounds to SAP (set on the server, SAP_POSTERS). */
  canPostSap: boolean;
  /** May allow a send to SAP (SAP_APPROVERS); the poster cannot send before that. */
  canApproveSap?: boolean;
  /** May add users and change PINs (USER_ADMINS: Izik's admin user and Moti). */
  canManageUsers: boolean;
  /** May add counters only (COUNTER_CREATORS), or any user when canManageUsers. */
  canAddCounters?: boolean;
}
export type RoundStatus = 'open' | 'paused' | 'review' | 'closed';
export interface Round {
  id: number;
  /** Assigned counters and anyone who saved a count in the round. */
  counters?: string[];
  name: string;
  status: RoundStatus;
  warehouses: string[];
  snapshotAt: string;
  createdAt: string;
  createdBy: string;
  closedAt: string | null;
  sapDocEntry: number | null;
  sapDocNum: number | null;
  sapSentAt: string | null;
  sapSentBy: string | null;
  sapPostingNum: number | null;
  sapPostedAt: string | null;
  sapPostedBy: string | null;
  sapManualLines: {
    itemCode: string;
    warehouse: string;
    countedQty: number;
    inWhsQty: number;
    variance: number;
    /** 'mismatch' = SAP's qty in the counting document differed from the frozen snapshot; otherwise a serial item */
    reason?: 'serial' | 'mismatch' | 'noprice';
    snapshotQty?: number;
  }[];
  /** counted items that moved in SAP after the snapshot: not updated automatically */
  sapMovedLines: { itemCode: string; warehouse: string; itemName: string; countedQty: number; sapQty: number; stage: 'send' | 'post' }[];
  /** a send to SAP whose answer was lost: SAP is checked before anything else is done with the round */
  sapSendAttemptedAt?: string | null;
  sapApprovedAt: string | null;
  sapApprovedBy: string | null;
  /** part of a consolidation: sent to SAP only together with its other rounds */
  consolidationId: number | null;
}
export interface Consolidation {
  id: number;
  name: string;
  createdAt: string;
  createdBy: string;
  rounds: { id: number; name: string; warehouses: string[]; closedAt: string | null }[];
  sapDocEntry: number | null;
  sapDocNum: number | null;
  sapSentAt: string | null;
  sapSentBy: string | null;
  sapSendAttemptedAt: string | null;
  sapApprovedAt: string | null;
  sapApprovedBy: string | null;
  sapMovedLines: Round['sapMovedLines'];
}
export interface ConsolidationCandidate {
  id: number;
  name: string;
  warehouses: string[];
  closedAt: string | null;
  lines: number;
}
export interface ConsolidatedLine {
  warehouse: string;
  itemCode: string;
  itemName: string;
  contributions: { roundId: number; roundName: string; qty: number }[];
  /** 'sum', a round id, or null = not approved yet */
  choice: string | null;
  qty: number;
}
/** qty null = has stock in SAP and was counted in none of the rounds */
export interface ConsolidatedItem {
  warehouse: string;
  itemCode: string;
  itemName: string;
  contributions: { roundId: number; roundName: string; qty: number }[];
  qty: number | null;
  sapQty: number;
  diff: number | null;
}
/** reported in a round as not in the list; not part of the document sent to SAP */
export interface ConsolidatedException {
  id: string;
  roundId: number;
  warehouse: string;
  code: string | null;
  barcode: string | null;
  serial: string | null;
  description: string;
  qty: number;
  notes: string | null;
  sapItemCode: string | null;
  reviewStatus: 'pending' | 'resolved';
  reviewNote: string | null;
  userName: string;
}
export interface ConsolidationView {
  consolidation: Consolidation;
  totalLines: number;
  overlaps: ConsolidatedLine[];
  pendingOverlaps: number;
  negative: number;
}
export interface Zone {
  id: number;
  warehouse: string;
  name: string;
}
export interface Assignment {
  userId: number;
  displayName: string;
  zoneId: number;
  zoneName: string;
  warehouse: string;
  finishedAt: string | null;
  /** Who else counts on this user's device. */
  helpers?: string | null;
}
/** A company the user can switch to: a separate instance with its own data and SAP login. */
export interface CompanyLink {
  key: string;
  label: string;
  urls: string[];
}
/** Public (no login): which company this instance is, and where the others are. */
export interface Health {
  companyName: string | null;
  companyKey: string | null;
  companies: CompanyLink[];
  sapMode: 'mock' | 'live';
}
export interface Meta {
  warehouses: { code: string; name: string }[];
  sapMode: 'mock' | 'live';
  companyName: string | null;
  /** Manager may create a TEST item in SAP (SAP_ALLOW_ITEM_CREATE). */
  itemCreate: boolean;
  /** Final step (Inventory Posting) is switched on in the server (SAP_ALLOW_POSTING). */
  sapPosting: boolean;
  /** an approver must allow every send to SAP */
  sapApproval?: boolean;
  /** "Print label" next to T/M serials: the lab engine is configured (LABEL_PRINT_URL). */
  labelPrint: boolean;
  reports: Record<string, string>;
}
export type Comparison = 'higher' | 'lower' | 'match';
export interface BlindItem {
  warehouse: string;
  itemCode: string;
  itemName: string;
  barcodes: string[];
  counted: boolean;
  recountRequested: boolean;
  recountNote?: string;
  serialManaged: boolean;
  matchedSerial?: string;
  serialCounted?: boolean;
  serials?: { serial: string; found: boolean }[];
  serialsFound?: number;
}
export interface CountResult {
  actionId: string;
  type: 'count' | 'recount' | 'correction';
  warehouse: string;
  itemCode: string;
  itemName: string;
  qty: number;
  /** null for a counter (blind count) */
  sapQty: number | null;
  totalCounted: number;
  totalRecounted: number;
  comparedQty: number;
  comparison: Comparison | null;
  createdAt: string;
  duplicate: boolean;
  serial: string | null;
}
export interface MyAction {
  id: string;
  warehouse: string;
  itemCode: string;
  itemName: string;
  serial?: string | null;
  qty: number;
  type: 'count' | 'recount' | 'correction';
  status: 'saved' | 'cancelled';
  note: string | null;
  cancelReason: string | null;
  createdAt: string;
}
export interface MyAssignment {
  assignment: {
    roundId: number;
    roundName: string;
    status: RoundStatus;
    zoneId: number;
    zoneName: string;
    warehouse: string;
    finishedAt: string | null;
  } | null;
  stats?: { actions: number; items: number; units: number };
}
export type ItemState = 'not_counted' | 'counted' | 'recount' | 'approved';
export interface ItemRow {
  warehouse: string;
  itemCode: string;
  itemName: string;
  sapQty: number;
  counted: number | null;
  recounted: number | null;
  approvedQty: number | null;
  finalQty: number | null;
  diff: number | null;
  comparison: Comparison | null;
  state: ItemState;
  actions: number;
  counters: number;
  zones: number;
  zoneNames: string;
  lastAt: string | null;
  openRecount: boolean;
  /** Counters' notes on this item. */
  notes: number;
}
/** A counter's free-text note next to an item. Never changes a quantity. */
export interface ItemNote {
  id: string;
  text: string;
  createdAt: string;
  userName: string;
}
export interface Dashboard {
  round: Round;
  totals: {
    expected: number;
    counted: number;
    notCounted: number;
    progress: number;
    withDiff: number;
    zeroFound: number;
    multiZone: number;
    openRecounts: number;
    recountsWaiting: number;
    recountsBack: number;
    exceptionsPending: number;
    approved: number;
  };
  byWarehouse: { warehouse: string; expected: number; counted: number; progress: number; withDiff: number }[];
  byUser: { userId: number; displayName: string; zoneName: string | null; warehouse: string | null; actions: number; items: number; lastAt: string | null }[];
  byZone: { zoneId: number; zoneName: string; warehouse: string; actions: number; items: number; counters: number }[];
  recent: { id: string; warehouse: string; itemCode: string; itemName: string; qty: number; type: string; status: string; userName: string; zoneName: string | null; createdAt: string }[];
}
export interface ItemHistory {
  warehouse: string;
  itemCode: string;
  itemName: string;
  barcodes: string[];
  sapQty: number;
  summary: ItemRow | null;
  serials: { mnfSerial: string; serial: string; found: boolean }[];
  actions: { id: string; qty: number; serial?: string | null; type: string; status: string; note: string | null; cancelReason: string | null; createdAt: string; userName: string; zoneName: string | null; cancelledBy: string | null }[];
  recounts: { id: number; note: string | null; status: string; createdAt: string; createdBy: string; assignedTo: string | null }[];
  approval: { approvedQty: number; note: string | null; approvedAt: string; approvedBy: string } | null;
  notes: ItemNote[];
}
/** Item found in the reference company (TEST) for a code that is missing in the counted company. */
export interface ReferenceItem {
  itemCode: string;
  itemName: string;
  serial: string | null;
  source: string;
}
export interface ExceptionItem {
  id: string;
  warehouse: string;
  code: string | null;
  barcode: string | null;
  serial: string | null;
  refSource: string | null;
  refItemCode: string | null;
  sapItemCode: string | null;
  sapItemAt: string | null;
  description: string;
  qty: number;
  notes: string | null;
  reviewStatus: 'pending' | 'resolved';
  reviewNote: string | null;
  createdAt: string;
  userName: string;
  zoneName: string | null;
  reviewedBy: string | null;
  hasPhoto: number | boolean;
}
export interface FreezeCheck {
  checkedAt: string;
  clean: boolean;
  movements: { transNum: number; transType: number; baseRef: string | null; itemCode: string; itemName: string; warehouse: string; qty: number; createdAt: string | null }[];
}

export interface ReportTable {
  type: string;
  title: string;
  round: { id: number; name: string; warehouses: string[]; snapshotAt: string; status: RoundStatus };
  generatedAt: string;
  sections: {
    name: string;
    columns: { header: string; key: string; width: number; numeric?: boolean }[];
    rows: Record<string, string | number | null>[];
  }[];
}
