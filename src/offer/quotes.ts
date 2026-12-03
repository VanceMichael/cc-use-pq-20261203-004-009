import { authorizeCustomer, ensureOpen, linkQuote } from "../intake/orders.js";
import type { Order } from "../intake/orders.js";
import { currentPrices } from "./catalog.js";
import type { Catalog, Price } from "./catalog.js";
import { distinct, fingerprint, found, identifier, integer, requireRule, role, text, total } from "../domain/shared.js";
import type { Stamp } from "../domain/shared.js";

export interface Selection {
  code: string;
  quantity: number;
  scope: string;
}
export interface QuoteLine {
  id: string;
  price: Price;
  quantity: number;
  scope: string;
  totalCents: number;
}
export interface Quote {
  id: string;
  orderId: string;
  version: number;
  sheetId: string;
  lines: QuoteLine[];
  totalCents: number;
  durationMinutes: number;
  published: Stamp;
  validUntil: number;
  digest: string;
  accepted?: Stamp;
  supersededAt?: number;
  declined?: { stamp: Stamp; reason: string };
}
export type QuoteBook = Record<string, Quote>;

function buildLines(order: Order, catalog: Catalog, selections: Selection[], stamp: Stamp) {
  const sheet = currentPrices(catalog, stamp.at);
  requireRule(selections.length > 0 && selections.length <= 80, "QUOTE_LINES", "报价明细数量不正确", 400);
  distinct(selections.map(s => s.code), "报价价目");
  const lines = selections.map(s => {
    const price = found(sheet.prices[identifier(s.code, "价目编号")], "价目");
    requireRule(
      price.category === order.category,
      "WRONG_CATEGORY", "报价项目不属于当前维修类别", 400,
    );
    const quantity = integer(s.quantity, "报价数量", price.minQuantity, price.maxQuantity);
    return {
      id: price.code,
      price: { ...price },
      quantity,
      scope: text(s.scope, "施工范围"),
      totalCents: total([price.cents * quantity]),
    };
  });
  requireRule(lines.some(line => line.price.kind === "labor"), "LABOR_REQUIRED", "报价必须包含维修工序", 400);
  requireRule(lines.filter(line => line.price.kind === "travel").length <= 1,
    "TRAVEL_DUPLICATE", "同一报价只能收一次上门费", 400);
  return { lines, sheetId: sheet.id };
}

export function issueQuote(
  book: QuoteBook,
  catalog: Catalog,
  order: Order,
  idInput: string,
  validUntil: number,
  selections: Selection[],
  stamp: Stamp,
): Quote {
  role(stamp.by, "desk");
  ensureOpen(order);
  const id = identifier(idInput, "报价号");
  requireRule(!book[id], "QUOTE_EXISTS", "报价号已存在");
  requireRule(!order.liveVisit, "VISIT_EXISTS", "已预约工单不可改报价");
  integer(validUntil, "报价有效期", stamp.at + 1, stamp.at + 30 * 86_400_000);
  const prior = quoteHistory(book, order.id);
  const { lines, sheetId } = buildLines(order, catalog, selections, stamp);
  const terms = {
    id,
    orderId: order.id,
    version: (prior[0]?.version ?? 0) + 1,
    sheetId,
    lines,
    totalCents: total(lines.map(line => line.totalCents)),
    durationMinutes: total(lines.map(line => line.quantity * line.price.minutes), "预计工时"),
    published: stamp,
    validUntil,
  };
  requireRule(terms.durationMinutes <= 720, "QUOTE_DURATION", "工序预计超过单次上门时长", 400);
  const quote = { ...terms, digest: fingerprint(terms) };
  for (const previous of prior) {
    if (!previous.accepted && !previous.declined && previous.supersededAt === undefined) {
      previous.supersededAt = stamp.at;
    }
  }
  book[id] = quote;
  return quote;
}

function available(quote: Quote, order: Order, stamp: Stamp): void {
  ensureOpen(order);
  authorizeCustomer(order, stamp.by);
  requireRule(quote.orderId === order.id, "QUOTE_ORDER", "报价与工单不一致", 400);
  requireRule(!quote.accepted && !quote.declined && quote.supersededAt === undefined,
    "QUOTE_STALE", "该报价已经处理或已被替换");
  requireRule(stamp.at < quote.validUntil, "QUOTE_EXPIRED", "报价已过期");
}

export function confirmQuote(quote: Quote, order: Order, digest: string, stamp: Stamp): Quote {
  available(quote, order, stamp);
  requireRule(digest === quote.digest, "QUOTE_DIGEST", "确认的报价摘要与已展示报价不一致");
  linkQuote(order, quote.id);
  quote.accepted = stamp;
  return quote;
}

export function declineQuote(quote: Quote, order: Order, reason: string, stamp: Stamp): Quote {
  available(quote, order, stamp);
  quote.declined = { stamp, reason: text(reason, "拒绝原因") };
  return quote;
}

export function quoteHistory(book: QuoteBook, orderId: string): Quote[] {
  return Object.values(book).filter(item => item.orderId === orderId).sort((a, b) => b.version - a.version);
}

export function acceptedQuote(book: QuoteBook, order: Order): Quote {
  const quote = found(order.acceptedQuote ? book[order.acceptedQuote] : undefined, "已确认报价");
  requireRule(quote.accepted && quote.orderId === order.id, "QUOTE_REQUIRED", "当前工单尚无已确认报价");
  return quote;
}
