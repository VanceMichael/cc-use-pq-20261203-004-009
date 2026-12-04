import { found, identifier, interval, requireRule, role, total } from "../domain/shared.js";
import type { Actor } from "../domain/shared.js";
import { orderAt } from "../intake/orders.js";
import type { Order } from "../intake/orders.js";
import { acceptedQuote, quoteHistory } from "../offer/quotes.js";
import { currentPrices, categoryPrices } from "../offer/catalog.js";
import { offerWindows } from "../dispatch/calendar.js";
import type { Window } from "../dispatch/calendar.js";
import { stockBalance } from "../dispatch/materials.js";
import { evidenceForVisit } from "../field/evidence.js";
import { invoiceBalance } from "../settlement/invoice.js";
import { claimsForOrder, withheldTotal } from "../aftercare/claims.js";
import type { Ledger } from "../persistence/database.js";
import type { State } from "../persistence/state.js";

function readAllowed(state: State, order: Order, actor: Actor): void {
  if (actor.role === "customer") {
    requireRule(actor.id === order.customer, "OWNER", "不能读取其他客户工单", 403);
  }
  if (actor.role === "technician") {
    const visit = order.liveVisit ? state.calendar.visits[order.liveVisit] : undefined;
    requireRule(visit?.employee === actor.id, "ASSIGNMENT", "当前技师未获派该工单", 403);
  }
}

export function orderDetail(ledger: Ledger, id: string, actor: Actor) {
  const { revision, value: state } = ledger.read();
  const order = orderAt(state.orders, id);
  readAllowed(state, order, actor);
  const visits = Object.values(state.calendar.visits).filter(item => item.orderId === order.id)
    .sort((a, b) => a.scheduled.at - b.scheduled.at || a.id.localeCompare(b.id));
  if (actor.role === "technician") {
    const visit = found(visits.find(item => item.id === order.liveVisit), "当前预约");
    const quote = found(state.quotes[visit.quoteId], "当前报价");
    return {
      revision, order: { id: order.id, location: order.location, issue: order.issue, asset: order.asset },
      visits: [visit], workScope: quote.lines.map(item => ({ id: item.id, scope: item.scope, units: item.quantity })),
      evidence: evidenceForVisit(state.evidence, visit.id), records: state.field.actual[visit.id] ?? {},
    };
  }
  const invoice = order.invoice ? state.invoices[order.invoice] : undefined;
  const withheld = invoice ? withheldTotal(state.claims, invoice) : undefined;
  return {
    revision, order, quotes: quoteHistory(state.quotes, order.id), visits,
    fulfillment: visits.map(visit => ({
      visitId: visit.id, evidence: evidenceForVisit(state.evidence, visit.id),
      confirmations: state.field.completion[visit.id] ?? [],
    })),
    invoice, balance: invoice ? invoiceBalance(invoice, withheld) : undefined,
    claims: claimsForOrder(state.claims, order.id),
  };
}

export function publicPrices(ledger: Ledger, category: string) {
  const { revision, at, value: { catalog } } = ledger.read();
  const sheet = currentPrices(catalog, Math.max(at, ledger.now()));
  return { revision, sheet: sheet.id, effectiveAt: sheet.effectiveAt, prices: categoryPrices(sheet, identifier(category)) };
}

export function offeredVisits(ledger: Ledger, id: string, horizon: Window, actor: Actor) {
  role(actor, "desk", "customer");
  const { revision, at, value: state } = ledger.read();
  const order = orderAt(state.orders, id);
  readAllowed(state, order, actor);
  requireRule(order.outcome === "open" && !order.liveVisit, "VISIT_STAGE", "该工单暂不可预约");
  const quote = acceptedQuote(state.quotes, order);
  const materialReady = quote.lines.filter(line => line.price.kind === "part").every(line =>
    stockBalance(state.warehouse, order.location.area, line.price.code).available >= line.quantity);
  return {
    revision, quoteId: quote.id, materialReady,
    windows: materialReady ? offerWindows(state.calendar, order, quote, horizon, Math.max(at, ledger.now())) : [],
  };
}

export function orderJournal(ledger: Ledger, id: string, after: number, limit: number, actor: Actor) {
  role(actor, "desk", "reviewer", "finance", "customer");
  const { value: state } = ledger.read();
  const order = orderAt(state.orders, id);
  readAllowed(state, order, actor);
  return ledger.history(after, limit, order.id);
}

export function warehouseView(ledger: Ledger, area: string, code: string, actor: Actor) {
  role(actor, "desk");
  const { value: { warehouse }, revision } = ledger.read();
  identifier(area, "仓库区域");
  identifier(code, "材料编号");
  return {
    revision, ...stockBalance(warehouse, area, code),
    movements: warehouse.movements.filter(item => item.area === area && item.code === code),
    reservations: Object.values(warehouse.holds)
      .filter(hold => hold.area === area && hold.items.some(item => item.code === code))
      .map(hold => ({
        visit: hold.visitId, state: hold.state, opened: hold.opened, closed: hold.closed,
        items: hold.items.filter(item => item.code === code),
      })),
  };
}

export function cashStatement(ledger: Ledger, start: number, end: number, actor: Actor) {
  role(actor, "finance", "reviewer");
  interval(start, end);
  const { revision, value: { invoices } } = ledger.read();
  const inside = (time: number) => start <= time && time < end;
  const rows = Object.values(invoices).flatMap(invoice => {
    const billed = inside(invoice.billed.at) ? invoice.originalCents : 0;
    const paid = total(invoice.payments.filter(x => inside(x.stamp.at)).map(x => x.cents));
    const refunded = total(invoice.refunds.filter(x => inside(x.stamp.at)).map(x => x.cents));
    const credits = total(invoice.credits.filter(x => inside(x.stamp.at)).map(x => x.cents));
    // 更正腿按更正生效时间归入本期；它们只重分配归属，不产生新的收/退款凭单。
    const correctionIn = total(invoice.corrections.filter(x => x.direction === "in" && inside(x.stamp.at))
      .map(x => x.cents));
    const correctionOut = total(invoice.corrections.filter(x => x.direction === "out" && inside(x.stamp.at))
      .map(x => x.cents));
    if (!inside(invoice.billed.at) && !paid && !refunded && !credits && !correctionIn && !correctionOut) {
      return [];
    }
    return [{
      invoice: invoice.id, billed, paid, refunded, credits, cash: paid - refunded,
      correctionIn, correctionOut, correctionNet: correctionIn - correctionOut,
    }];
  });
  rows.sort((a, b) => a.invoice.localeCompare(b.invoice));
  return {
    revision, start, end, rows,
    totals: {
      billed: total(rows.map(x => x.billed)),
      paid: total(rows.map(x => x.paid)),
      refunded: total(rows.map(x => x.refunded)),
      credits: total(rows.map(x => x.credits)),
      cash: total(rows.map(x => x.cash)),
      correctionIn: total(rows.map(x => x.correctionIn)),
      correctionOut: total(rows.map(x => x.correctionOut)),
      correctionNet: total(rows.map(x => x.correctionNet)),
    },
  };
}

/**
 * 更正期间台账：按更正生效时间返回本期全部错账更正单。
 * 每条记录都能追到被转的原始收款凭单、来源/目标两张已出账单、
 * 申请与实际划转金额、留源金额及双方更正前余额口径。
 */
export function correctionStatement(ledger: Ledger, start: number, end: number, actor: Actor) {
  role(actor, "finance", "reviewer");
  interval(start, end);
  const { revision, value: { corrections } } = ledger.read();
  const inside = (time: number) => start <= time && time < end;
  const rows = Object.values(corrections)
    .filter(correction => inside(correction.stamp.at))
    .sort((a, b) => a.stamp.at - b.stamp.at || a.id.localeCompare(b.id));
  return {
    revision, start, end, rows,
    totals: {
      count: rows.length,
      requestedCents: total(rows.map(x => x.requestedCents)),
      movedCents: total(rows.map(x => x.cents)),
      deferredCents: total(rows.map(x => x.deferredCents)),
    },
  };
}

/** `correctionStatement` 的语义别名。 */
export const correctionReport = correctionStatement;

/** 供工单视图使用：返回该账单涉及的更正单摘要（不含对方余额快照）。 */
export function correctionLegsForOrder(ledger: Ledger, orderId: string, actor: Actor) {
  const { value: state } = ledger.read();
  const order = orderAt(state.orders, orderId);
  readAllowed(state, order, actor);
  const invoice = order.invoice ? state.invoices[order.invoice] : undefined;
  return {
    corrections: invoice ? invoice.corrections.slice().sort((a, b) => a.stamp.at - b.stamp.at) : [],
  };
}
