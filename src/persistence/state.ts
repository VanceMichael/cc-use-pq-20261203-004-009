import type { Catalog } from "../offer/catalog.js";
import type { QuoteBook } from "../offer/quotes.js";
import type { OrderBook } from "../intake/orders.js";
import type { Calendar } from "../dispatch/calendar.js";
import type { Warehouse } from "../dispatch/materials.js";
import type { EvidenceBook } from "../field/evidence.js";
import type { FieldBook } from "../field/work.js";
import type { InvoiceBook } from "../settlement/invoice.js";
import type { CorrectionBook } from "../settlement/correction.js";
import type { ClaimBook } from "../aftercare/claims.js";

export interface State {
  catalog: Catalog;
  orders: OrderBook;
  quotes: QuoteBook;
  calendar: Calendar;
  warehouse: Warehouse;
  evidence: EvidenceBook;
  field: FieldBook;
  invoices: InvoiceBook;
  corrections: CorrectionBook;
  claims: ClaimBook;
}

export function emptyState(): State {
  return {
    catalog: {},
    orders: {},
    quotes: {},
    calendar: { shifts: {}, visits: {} },
    warehouse: { counts: {}, holds: {}, movements: [] },
    evidence: {},
    field: { actual: {}, completion: {} },
    invoices: {},
    corrections: {},
    claims: {},
  };
}

/**
 * 解析台账 JSON 并补齐后加的聚合表，使旧快照数据库在新版本下可继续读写。
 * 既有字段一律以落盘内容为准，不做任何金额或记录改写。
 */
export function parseState(data: string): State {
  const state = JSON.parse(data) as Partial<State>;
  if (!state.corrections) {
    state.corrections = {};
  }
  return state as State;
}
