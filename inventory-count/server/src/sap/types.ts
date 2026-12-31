export interface SnapshotRow {
  warehouse: string;
  itemCode: string;
  itemName: string;
  barcodes: string[];
  onHand: number;
  /** Serial-managed items: the serials in stock in this warehouse (each is 1 unit). */
  serials?: SerialNo[];
}

/** SAP OSRN: DistNumber = serial number, MnfSerial = manufacturer serial ("מס"ד יצרן"). Either may be typed. */
export interface SerialNo {
  serial: string;
  mnfSerial?: string | null;
}

export interface StockMovement {
  transNum: number;
  transType: number;
  baseRef: string | null;
  itemCode: string;
  warehouse: string;
  qty: number;
  createdAt: string | null;
}

/** An item found in a reference company (e.g. TEST) for something that is not in the counted company. */
export interface ReferenceItem {
  itemCode: string;
  itemName: string;
  /** Set when the code matched a serial (DistNumber or manufacturer serial). */
  serial: string | null;
  /** Label of the reference company, e.g. "TEST". */
  source: string;
}

export interface InventoryCountingInput {
  reference: string;
  /** Reference2 in SAP (max 11): the round's unique mark, used to find a document whose answer was lost */
  ref2?: string;
  countDate: string; // YYYY-MM-DD
  lines: {
    itemCode: string;
    warehouse: string;
    countedQty: number;
    /** Serial-managed items: the units found in this round (SAP OSRN.DistNumber + manufacturer serial). */
    serials?: { serial: string; mnfSerial?: string | null }[];
  }[];
}

export interface CountingDocLine {
  lineNum: number;
  itemCode: string;
  warehouse: string;
  countedQty: number;
  /** Stock in SAP as the counting document sees it now. */
  inWhsQty: number;
  variance: number;
  /** Serial- or batch-managed: posting a variance needs the exact serials/batches. */
  managed: boolean;
  /** The price SAP will value the posting line at, when known (last evaluated price). SAP refuses a line with a
   * variance and no positive price ("234000027 Specify a price that is positive"). */
  price?: number;
  /** Last purchase price: used ONLY for a line with no variance and no evaluated price (TEST_OIG 19.12: SAP refuses
   * such a line too). A line without a variance changes no stock value, so any positive price is neutral. */
  fallbackPrice?: number;
  /** The counting line's unit of measure. SAP's own posting lines carry it; without it SAP refused the posting
   * ("1470000825 UoM group of item ... has been changed", TEST_OIG 19.12). */
  uomCode?: string;
}

export interface CountingDoc {
  docEntry: number;
  docNum: number;
  open: boolean;
  lines: CountingDocLine[];
}

/**
 * Everything the app needs from SAP B1. Reads are read-only;
 * the only write is creating an Inventory Counting document, which does not change stock.
 */
export interface SapGateway {
  readonly mode: 'mock' | 'live';
  loadSnapshot(warehouses: string[]): Promise<{ rows: SnapshotRow[]; lastTransNum: number }>;
  getMovementsSince(warehouses: string[], transNum: number): Promise<StockMovement[]>;
  /** READ-ONLY: every (warehouse, item) with any stock movement after transNum - complete, no row limit. */
  getMovedItemsSince(warehouses: string[], transNum: number): Promise<{ warehouse: string; itemCode: string }[]>;
  /** READ-ONLY lookup in the reference company. Optional: null when not configured or not found. */
  lookupReference?(code: string): Promise<ReferenceItem | null>;
  /**
   * WRITE (Service Layer, POST /Items): creates the item master in the counted company by copying it from the
   * reference company. Never changes stock. If the item code already exists, nothing is written.
   */
  createItemFromReference?(itemCode: string): Promise<{ itemCode: string; itemName: string; created: boolean }>;
  createInventoryCounting(input: InventoryCountingInput): Promise<{ docEntry: number; docNum: number }>;
  /**
   * READ-ONLY: a counting document with this reference (Reference2) created on or after `since` (YYYY-MM-DD),
   * newest first; null if none. Used before every send, so a send whose answer was lost is never repeated.
   */
  findCountingByReference(reference: string, since: string): Promise<{ docEntry: number; docNum: number; open: boolean } | null>;
  /** READ-ONLY: numbers of the open counting documents that hold this item in this warehouse. */
  findOpenCountings(itemCode: string, warehouse: string): Promise<number[]>;
  /** READ-ONLY: is this counting document still open in SAP; null if there is no such document. */
  getCountingState(docEntry: number): Promise<{ docNum: number; open: boolean } | null>;
  /** READ-ONLY: an inventory posting made from this counting document, or null. */
  findPostingForCounting(countingEntry: number): Promise<{ docEntry: number; docNum: number } | null>;
  /** READ-ONLY: the counting document as it is in SAP now, with serial/batch management per line. */
  getInventoryCounting(docEntry: number): Promise<CountingDoc>;
  /**
   * WRITE THAT CHANGES STOCK (POST /InventoryPostings): posts the given lines of an open counting document,
   * setting SAP stock to the counted quantity. Only called after the authorised user's final confirmation.
   */
  createInventoryPosting(input: {
    countingEntry: number;
    countDate: string;
    remarks: string;
    lines: { lineNum: number; itemCode: string; warehouse: string; countedQty: number; price?: number; uomCode?: string }[];
  }): Promise<{ docEntry: number; docNum: number }>;
  close(): Promise<void>;
}
