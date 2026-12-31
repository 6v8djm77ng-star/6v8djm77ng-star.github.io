import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type Db = Database.Database;

/**
 * Ordered, append-only migrations. Never edit a released migration — add a new one.
 */
const migrations: string[] = [
  `
  CREATE TABLE users (
    id            INTEGER PRIMARY KEY,
    username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
    display_name  TEXT NOT NULL,
    role          TEXT NOT NULL CHECK (role IN ('counter','manager')),
    pin_hash      TEXT NOT NULL,
    active        INTEGER NOT NULL DEFAULT 1,
    created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );

  CREATE TABLE sessions (
    token_hash  TEXT PRIMARY KEY,
    user_id     INTEGER NOT NULL REFERENCES users(id),
    expires_at  TEXT NOT NULL,
    created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );

  CREATE TABLE rounds (
    id                 INTEGER PRIMARY KEY,
    name               TEXT NOT NULL,
    status             TEXT NOT NULL CHECK (status IN ('open','paused','review','closed')),
    snapshot_trans_num INTEGER NOT NULL,
    snapshot_at        TEXT NOT NULL,
    created_by         INTEGER NOT NULL REFERENCES users(id),
    created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    closed_at          TEXT,
    closed_by          INTEGER REFERENCES users(id),
    sap_doc_entry      INTEGER,
    sap_doc_num        INTEGER,
    sap_sent_at        TEXT
  );

  CREATE TABLE round_warehouses (
    round_id   INTEGER NOT NULL REFERENCES rounds(id),
    warehouse  TEXT NOT NULL,
    PRIMARY KEY (round_id, warehouse)
  );

  CREATE TABLE zones (
    id        INTEGER PRIMARY KEY,
    round_id  INTEGER NOT NULL REFERENCES rounds(id),
    warehouse TEXT NOT NULL,
    name      TEXT NOT NULL,
    UNIQUE (round_id, warehouse, name)
  );

  CREATE TABLE assignments (
    round_id INTEGER NOT NULL REFERENCES rounds(id),
    user_id  INTEGER NOT NULL REFERENCES users(id),
    zone_id  INTEGER NOT NULL REFERENCES zones(id),
    PRIMARY KEY (round_id, user_id)
  );

  -- SAP stock frozen at round opening. All comparisons use this, never live SAP.
  CREATE TABLE snapshot_items (
    round_id   INTEGER NOT NULL REFERENCES rounds(id),
    warehouse  TEXT NOT NULL,
    item_code  TEXT NOT NULL,
    item_name  TEXT NOT NULL,
    barcodes   TEXT NOT NULL DEFAULT '',
    sap_qty    REAL NOT NULL,
    PRIMARY KEY (round_id, warehouse, item_code)
  );
  CREATE INDEX ix_snapshot_name ON snapshot_items(round_id, item_name);

  CREATE TABLE barcodes (
    round_id  INTEGER NOT NULL REFERENCES rounds(id),
    barcode   TEXT NOT NULL,
    item_code TEXT NOT NULL,
    PRIMARY KEY (round_id, barcode, item_code)
  );

  -- Append-only log. id is generated on the device => retries are idempotent.
  CREATE TABLE count_actions (
    id             TEXT PRIMARY KEY,
    round_id       INTEGER NOT NULL REFERENCES rounds(id),
    warehouse      TEXT NOT NULL,
    item_code      TEXT NOT NULL,
    zone_id        INTEGER REFERENCES zones(id),
    user_id        INTEGER NOT NULL REFERENCES users(id),
    qty            REAL NOT NULL,
    type           TEXT NOT NULL CHECK (type IN ('count','recount','correction')),
    status         TEXT NOT NULL DEFAULT 'saved' CHECK (status IN ('saved','cancelled')),
    note           TEXT,
    cancel_reason  TEXT,
    cancelled_by   INTEGER REFERENCES users(id),
    cancelled_at   TEXT,
    created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE INDEX ix_actions_item ON count_actions(round_id, warehouse, item_code);
  CREATE INDEX ix_actions_user ON count_actions(round_id, user_id, created_at);

  CREATE TABLE exception_items (
    id           TEXT PRIMARY KEY,
    round_id     INTEGER NOT NULL REFERENCES rounds(id),
    warehouse    TEXT NOT NULL,
    zone_id      INTEGER REFERENCES zones(id),
    user_id      INTEGER NOT NULL REFERENCES users(id),
    code         TEXT,
    barcode      TEXT,
    description  TEXT NOT NULL,
    qty          REAL NOT NULL,
    notes        TEXT,
    review_status TEXT NOT NULL DEFAULT 'pending' CHECK (review_status IN ('pending','resolved')),
    review_note  TEXT,
    reviewed_by  INTEGER REFERENCES users(id),
    reviewed_at  TEXT,
    created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );

  CREATE TABLE recount_requests (
    id          INTEGER PRIMARY KEY,
    round_id    INTEGER NOT NULL REFERENCES rounds(id),
    warehouse   TEXT NOT NULL,
    item_code   TEXT NOT NULL,
    assigned_to INTEGER REFERENCES users(id),
    note        TEXT,
    status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','done')),
    created_by  INTEGER NOT NULL REFERENCES users(id),
    created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE INDEX ix_recount_item ON recount_requests(round_id, warehouse, item_code);

  CREATE TABLE approvals (
    round_id     INTEGER NOT NULL REFERENCES rounds(id),
    warehouse    TEXT NOT NULL,
    item_code    TEXT NOT NULL,
    approved_qty REAL NOT NULL,
    note         TEXT,
    approved_by  INTEGER NOT NULL REFERENCES users(id),
    approved_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY (round_id, warehouse, item_code)
  );

  CREATE TABLE audit_log (
    id        INTEGER PRIMARY KEY,
    at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    user_id   INTEGER REFERENCES users(id),
    action    TEXT NOT NULL,
    entity    TEXT NOT NULL,
    entity_id TEXT,
    details   TEXT
  );
  `,
  // v2: photo of an exception item (stored in the DB so it is part of the daily backup)
  `
  CREATE TABLE exception_photos (
    exception_id TEXT PRIMARY KEY REFERENCES exception_items(id),
    mime         TEXT NOT NULL,
    size         INTEGER NOT NULL,
    data         BLOB NOT NULL,
    created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  `,
  // v3: serial-managed items (warehouse 3). Each serial is one unit; counted at most once per round.
  `
  CREATE TABLE snapshot_serials (
    round_id   INTEGER NOT NULL REFERENCES rounds(id),
    warehouse  TEXT NOT NULL,
    item_code  TEXT NOT NULL,
    serial     TEXT NOT NULL,
    mnf_serial TEXT,
    PRIMARY KEY (round_id, warehouse, item_code, serial)
  );
  CREATE INDEX ix_serial ON snapshot_serials(round_id, warehouse, serial COLLATE NOCASE);
  CREATE INDEX ix_serial_mnf ON snapshot_serials(round_id, warehouse, mnf_serial COLLATE NOCASE);
  ALTER TABLE count_actions ADD COLUMN serial TEXT;
  CREATE UNIQUE INDEX ux_action_serial ON count_actions(round_id, warehouse, item_code, serial, type)
    WHERE serial IS NOT NULL AND status = 'saved';
  `,
  // v4: exception items may carry the unit's serial and where their description came from (e.g. TEST).
  `
  ALTER TABLE exception_items ADD COLUMN serial TEXT;
  ALTER TABLE exception_items ADD COLUMN ref_source TEXT;
  ALTER TABLE exception_items ADD COLUMN ref_item_code TEXT;
  CREATE INDEX ix_exception_serial ON exception_items(round_id, serial COLLATE NOCASE) WHERE serial IS NOT NULL;
  `,
  // v5: item master created in SAP from the reference company (manager action).
  `
  ALTER TABLE exception_items ADD COLUMN sap_item_code TEXT;
  ALTER TABLE exception_items ADD COLUMN sap_item_at TEXT;
  ALTER TABLE exception_items ADD COLUMN sap_item_by INTEGER REFERENCES users(id);
  `,
  // v6: counter marks "finished" (and may continue later); two-step SAP transfer (draft counting, then posting).
  `
  ALTER TABLE assignments ADD COLUMN finished_at TEXT;
  ALTER TABLE rounds ADD COLUMN sap_sent_by INTEGER REFERENCES users(id);
  ALTER TABLE rounds ADD COLUMN sap_posting_entry INTEGER;
  ALTER TABLE rounds ADD COLUMN sap_posting_num INTEGER;
  ALTER TABLE rounds ADD COLUMN sap_posted_at TEXT;
  ALTER TABLE rounds ADD COLUMN sap_posted_by INTEGER REFERENCES users(id);
  ALTER TABLE rounds ADD COLUMN sap_manual_lines TEXT;
  `,
  // v7: a free-text note a counter types next to an item. Never changes a quantity; reviewers read it.
  `
  CREATE TABLE item_notes (
    id         TEXT PRIMARY KEY,
    round_id   INTEGER NOT NULL REFERENCES rounds(id),
    warehouse  TEXT NOT NULL,
    item_code  TEXT NOT NULL,
    user_id    INTEGER NOT NULL REFERENCES users(id),
    text       TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE INDEX ix_item_notes ON item_notes(round_id, warehouse, item_code);
  `,
  // v8 (19.12): items that moved in SAP after the snapshot are kept out of the automatic SAP update (Izik 19.12).
  `
  ALTER TABLE rounds ADD COLUMN sap_moved_lines TEXT;
  `,
  // v9 (19.12, second review): a send to SAP whose answer was lost is remembered, so the round is not reopened or
  // sent again before SAP is checked; the audit log cannot be changed or deleted, only added to.
  `
  ALTER TABLE rounds ADD COLUMN sap_send_attempted_at TEXT;
  CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
  CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
  `,
  // v10 (Izik 27.12, Maly's EasySale-style flow): several closed rounds become one SAP counting document.
  // An item counted in more than one of them is summed by default; a manager approves each such item (or picks one round).
  `
  CREATE TABLE consolidations (
    id                    INTEGER PRIMARY KEY,
    name                  TEXT NOT NULL,
    created_by            INTEGER NOT NULL REFERENCES users(id),
    created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    sap_doc_entry         INTEGER,
    sap_doc_num           INTEGER,
    sap_sent_at           TEXT,
    sap_sent_by           INTEGER REFERENCES users(id),
    sap_send_attempted_at TEXT,
    sap_moved_lines       TEXT
  );
  CREATE TABLE consolidation_rounds (
    consolidation_id INTEGER NOT NULL REFERENCES consolidations(id),
    round_id         INTEGER NOT NULL UNIQUE REFERENCES rounds(id),
    PRIMARY KEY (consolidation_id, round_id)
  );
  CREATE TABLE consolidation_choices (
    consolidation_id INTEGER NOT NULL REFERENCES consolidations(id),
    warehouse        TEXT NOT NULL,
    item_code        TEXT NOT NULL,
    source           TEXT NOT NULL,
    approved_by      INTEGER NOT NULL REFERENCES users(id),
    approved_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY (consolidation_id, warehouse, item_code)
  );
  `,
  // v11 (Izik 27.12): two people sharing one tablet count under one user. The manager writes who else counts with him.
  `
  ALTER TABLE assignments ADD COLUMN helpers TEXT;
  `,
  // v12 (Maly 28.12): an exception item reported by mistake (e.g. OIG's appliance in a Uniko round) is cancelled by a
  // manager. It leaves the screens and the reports; the row stays, with who cancelled it and why.
  `
  ALTER TABLE exception_items ADD COLUMN cancelled_at TEXT;
  ALTER TABLE exception_items ADD COLUMN cancelled_by INTEGER REFERENCES users(id);
  ALTER TABLE exception_items ADD COLUMN cancel_reason TEXT;
  `,
  // v13 (Maly 30.12): a counting document closed in SAP without a posting gives its rounds back. Its number is kept per
  // reference, so a later send with the same reference never takes the old, closed document for its own.
  `
  CREATE TABLE sap_released_documents (
    reference   TEXT NOT NULL,
    doc_entry   INTEGER NOT NULL,
    doc_num     INTEGER,
    released_by INTEGER NOT NULL REFERENCES users(id),
    released_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    PRIMARY KEY (reference, doc_entry)
  );
  `,
  // v14 (Izik 31.12): the SAP poster sends a round or a consolidation only after an approver (SAP_APPROVERS) allowed it.
  `
  ALTER TABLE rounds ADD COLUMN sap_approved_at TEXT;
  ALTER TABLE rounds ADD COLUMN sap_approved_by INTEGER REFERENCES users(id);
  ALTER TABLE consolidations ADD COLUMN sap_approved_at TEXT;
  ALTER TABLE consolidations ADD COLUMN sap_approved_by INTEGER REFERENCES users(id);
  `,
];

export function openDatabase(path: string): Db {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  migrate(db);
  return db;
}

function migrate(db: Db) {
  const current = db.pragma('user_version', { simple: true }) as number;
  for (let v = current; v < migrations.length; v++) {
    db.transaction(() => {
      db.exec(migrations[v]!);
      db.pragma(`user_version = ${v + 1}`);
    })();
  }
}

export function audit(
  db: Db,
  userId: number | null,
  action: string,
  entity: string,
  entityId: string | number | null,
  details?: unknown,
) {
  db.prepare(
    'INSERT INTO audit_log (user_id, action, entity, entity_id, details) VALUES (?,?,?,?,?)',
  ).run(userId, action, entity, entityId === null ? null : String(entityId), details === undefined ? null : JSON.stringify(details));
}
