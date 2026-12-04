import { fingerprint, requireRule, total } from "../domain/shared.js";
import type { State } from "../persistence/state.js";
import type { Order } from "../intake/orders.js";
import type { Visit } from "../dispatch/calendar.js";
import { intersects } from "../domain/shared.js";
import { stockBalance } from "../dispatch/materials.js";
import { invoiceBalance } from "../settlement/invoice.js";
import type { Invoice } from "../settlement/invoice.js";
import type { Correction } from "../settlement/correction.js";

export interface Finding {
  code: string;
  subject: string;
  message: string;
}

function finding(out: Finding[], ok: unknown, code: string, subject: string, message: string): void {
  if (!ok) {
    out.push({ code, subject, message });
  }
}

function checkOrder(state: State, order: Order, out: Finding[]): void {
  const quote = order.acceptedQuote ? state.quotes[order.acceptedQuote] : undefined;
  const visit = order.liveVisit ? state.calendar.visits[order.liveVisit] : undefined;
  if (order.acceptedQuote) {
    finding(out, quote?.accepted && quote.orderId === order.id,
      "ORDER_QUOTE", order.id, "工单确认报价缺失或属于另一工单");
  }
  if (order.liveVisit) {
    finding(out, visit && visit.orderId === order.id && visit.status !== "cancelled",
      "ORDER_VISIT", order.id, "工单预约缺失或已取消");
    finding(out, visit?.quoteId === quote?.id, "ORDER_TERMS", order.id, "预约引用的报价不同");
  }
  if (order.outcome === "completed") {
    finding(out, order.invoice && state.invoices[order.invoice]?.orderId === order.id
      && visit?.status === "finished", "COMPLETION", order.id, "完结工单缺少已完工预约或账单");
  }
  if (order.outcome === "cancelled") {
    finding(out, !order.liveVisit && !order.invoice, "CANCELLATION", order.id, "已取消工单仍有预约或账单");
  }
}

function checkVisit(state: State, visit: Visit, out: Finding[]): void {
  const { id } = visit;
  const quote = state.quotes[visit.quoteId];
  const shift = state.calendar.shifts[visit.shift];
  const order = state.orders[visit.orderId];
  const hold = state.warehouse.holds[id];
  finding(out, order && quote?.orderId === order.id, "VISIT_SOURCE", id, "预约未关联到本工单的报价");
  finding(out, shift?.employee === visit.employee && visit.start >= shift.start && visit.end <= shift.end
    && shift.area === order?.location.area && shift.categories.includes(order.category),
    "VISIT_SHIFT", id, "预约超出了技师班次承诺");
  const wanted = visit.status === "finished" ? "consumed" : visit.status === "cancelled" ? "released" : "held";
  finding(out, hold?.state === wanted && hold.quoteId === visit.quoteId, "VISIT_STOCK", id, "预约与库存预留状态不同步");
  if (hold && quote) {
    const requested = quote.lines.filter(x => x.price.kind === "part");
    finding(out, hold.items.length === requested.length && hold.items.every(item =>
      requested.some(q => q.price.code === item.code && q.quantity === item.quantity)),
    "HOLD_TERMS", id, "库存预留未覆盖报价材料与数量");
  }
  const versions = state.field.completion[id] ?? [];
  for (const [index, version] of versions.entries()) {
    const { visitId, quoteId, lines, sent } = version;
    finding(out, version.digest === fingerprint({ visitId, quoteId, lines, sent }),
      "COMPLETION_DIGEST", id, "完工确认单摘要与历史明细不一致");
    finding(out, visitId === id && quoteId === visit.quoteId,
      "COMPLETION_SCOPE", id, "完工单引用错了报价或预约");
    if (index < versions.length - 1) {
      finding(out, !version.accepted && version.objections.length > 0,
        "COMPLETION_HISTORY", id, "上一份完工确认单未被提出异议就已被替换");
    }
    for (const line of lines) {
      finding(out, line.evidenceIds.every(key => state.evidence[key]?.visitId === id &&
        state.evidence[key]?.lineId === line.lineId), "COMPLETION_EVIDENCE", id, "完工明细引用了其他工作凭证");
    }
  }
  if (visit.status === "finished") {
    const latest = versions.at(-1);
    finding(out, latest?.accepted, "FINISHED_CONSENT", id, "完工预约没有客户确认记录");
    finding(out, hold && latest && hold.items.every(item =>
      latest.lines.find(line => line.lineId === item.code)?.quantity === item.used),
    "HOLD_ACTUAL", id, "扣减材料的数量与客户确认的施工数量不同");
  }
}

function checkOverlap(visits: Visit[], out: Finding[]): void {
  const byEmployee = new Map<string, Visit[]>();
  for (const visit of visits) {
    if (visit.status === "cancelled") {
      continue;
    }
    const rows = byEmployee.get(visit.employee) ?? [];
    rows.push(visit);
    byEmployee.set(visit.employee, rows);
  }
  for (const rows of byEmployee.values()) {
    rows.sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));
    let prior: Visit | undefined;
    for (const next of rows) {
      if (prior) {
        finding(out, !intersects(prior.start, prior.end, next.start, next.end),
          "VISIT_OVERLAP", next.id, "技师预约与 " + prior.id + " 冲突");
      }
      if (!prior || next.end > prior.end) {
        prior = next;
      }
    }
  }
}

function checkWarehouse(state: State, out: Finding[]): void {
  const prefix = new Map<string, number>();
  const make = (area: string, code: string) => area + ":" + code;
  for (const movement of state.warehouse.movements) {
    const key = make(movement.area, movement.code);
    const after = (prefix.get(key) ?? 0) + movement.amount;
    finding(out, after === movement.after && after >= 0,
      "STOCK_MOVEMENT", movement.code, "库存流水的余额无法复算");
    prefix.set(key, after);
  }
  for (const row of Object.values(state.warehouse.counts)) {
    const current = stockBalance(state.warehouse, row.area, row.code);
    finding(out, current.onHand === prefix.get(make(row.area, row.code)),
      "STOCK_BALANCE", row.code, "库存当前余额与流水末项不同");
    finding(out, current.available >= 0, "STOCK_OVERSOLD", row.code, "有效预留超过实物库存");
  }
}

function checkInvoice(state: State, invoice: Invoice, seen: Set<string>, out: Finding[]): void {
  const { id, lines, credits, refunds, payments, originalCents } = invoice;
  const order = state.orders[invoice.orderId];
  const versions = order?.liveVisit ? state.field.completion[order.liveVisit] ?? [] : [];
  const completed = versions.find(x => x.digest === invoice.completionDigest);
  finding(out, completed?.accepted && completed.quoteId === invoice.quoteId,
    "BILL_SOURCE", id, "账单无法回溯到同一报价的已确认完工记录");
  finding(out, originalCents === total(lines.map(line => line.cents)), "BILL_TOTAL", id, "账单原始合计不符");
  for (const line of lines) {
    const quoteLine = state.quotes[invoice.quoteId]?.lines.find(x => x.id === line.id);
    const actual = completed?.lines.find(x => x.lineId === line.id);
    finding(out, quoteLine?.price.cents === line.centsPerUnit && actual?.quantity === line.units &&
      line.cents === line.centsPerUnit * line.units, "BILL_TERMS", id, "账单明细偏离确认单价或数量");
    finding(out, total(credits.filter(c => c.lineId === line.id).map(c => c.cents)) <= line.cents,
      "BILL_CREDIT", id, "项目冲减超过原始金额");
  }
  for (const credit of credits) {
    const resolution = state.claims[credit.disputeId];
    finding(out, resolution?.resolved && resolution.assessment?.cents === credit.cents &&
      resolution.invoiceId === id && resolution.lineId === credit.lineId,
    "CREDIT_CAUSE", id, "冲减未对应同一账单项目的已结案认定");
  }
  for (const item of [...payments, ...refunds]) {
    finding(out, !seen.has(item.id), "RECEIPT_DUPLICATE", id, "收退款凭单被多次使用");
    seen.add(item.id);
  }
  finding(out, total(refunds.map(x => x.cents)) <= total(payments.map(x => x.cents)),
    "REFUND_CASH", id, "累计实退超过实际收款");
}

function checkCorrections(state: State, out: Finding[]): void {
  const movedByReceipt = new Map<string, { invoiceId: string; receiptId: string; moved: number }>();
  for (const correction of Object.values(state.corrections)) {
    checkOneCorrection(state, correction, out, movedByReceipt);
  }
  for (const aggregate of movedByReceipt.values()) {
    const invoice = state.invoices[aggregate.invoiceId];
    const receipt = invoice?.payments.find(payment => payment.id === aggregate.receiptId);
    finding(out, receipt !== undefined && aggregate.moved <= receipt.cents,
      "CORRECTION_RECEIPT_CAP", aggregate.receiptId, "同一凭单累计更正超过原收款金额");
  }
  for (const invoice of Object.values(state.invoices)) {
    finding(out, invoiceBalance(invoice).cash >= 0,
      "CORRECTION_CASH", invoice.id, "账单更正归属后净实收为负，可能搬走了已退或已转资金");
  }
}

function checkOneCorrection(
  state: State, correction: Correction, out: Finding[],
  movedByReceipt: Map<string, { invoiceId: string; receiptId: string; moved: number }>,
): void {
  const { id } = correction;
  finding(out, Number.isSafeInteger(correction.cents) && correction.cents > 0 &&
    Number.isSafeInteger(correction.requestedCents) && correction.requestedCents >= correction.cents &&
    correction.deferredCents === correction.requestedCents - correction.cents,
    "CORRECTION_TOTALS", id, "更正单金额勾稽不符");
  const source = state.invoices[correction.sourceInvoice];
  const target = state.invoices[correction.targetInvoice];
  finding(out, source !== undefined && source.orderId === correction.sourceOrder,
    "CORRECTION_SOURCE", id, "更正来源账单缺失或工单引用不一致");
  finding(out, target !== undefined && target.orderId === correction.targetOrder,
    "CORRECTION_TARGET", id, "更正目标账单缺失或工单引用不一致");
  finding(out, correction.sourceInvoice !== correction.targetInvoice,
    "CORRECTION_SAME", id, "更正的来源与目标账单相同");
  if (source) {
    const receipt = source.payments.find(payment => payment.id === correction.sourceReceipt);
    finding(out, receipt !== undefined, "CORRECTION_RECEIPT", id,
      "更正引用的原始收款凭单不在来源账单上");
    const leg = source.corrections.find(item => item.correctionId === id && item.direction === "out");
    finding(out, leg !== undefined && leg.cents === correction.cents &&
      leg.receiptId === correction.sourceReceipt &&
      leg.counterpartInvoice === correction.targetInvoice,
      "CORRECTION_LEG", id, "来源账单更正转出腿与更正单不一致");
    if (receipt) {
      const key = correction.sourceInvoice + ":" + correction.sourceReceipt;
      const prior = movedByReceipt.get(key);
      movedByReceipt.set(key, {
        invoiceId: correction.sourceInvoice,
        receiptId: correction.sourceReceipt,
        moved: (prior?.moved ?? 0) + correction.cents,
      });
    }
  }
  if (target) {
    const leg = target.corrections.find(item => item.correctionId === id && item.direction === "in");
    finding(out, leg !== undefined && leg.cents === correction.cents &&
      leg.receiptId === correction.sourceReceipt &&
      leg.counterpartInvoice === correction.sourceInvoice,
      "CORRECTION_LEG", id, "目标账单更正转入腿与更正单不一致");
  }
}

export function reconcile(state: State): Finding[] {
  const findings: Finding[] = [];
  const orders = Object.values(state.orders);
  const visits = Object.values(state.calendar.visits);
  const receiptIds = new Set<string>();
  for (const order of orders) {
    checkOrder(state, order, findings);
  }
  for (const visit of visits) {
    checkVisit(state, visit, findings);
  }
  checkOverlap(visits, findings);
  checkWarehouse(state, findings);
  for (const invoice of Object.values(state.invoices)) {
    checkInvoice(state, invoice, receiptIds, findings);
  }
  checkCorrections(state, findings);
  return findings;
}

export function enforceReconciled(state: State): void {
  const [first] = reconcile(state);
  requireRule(!first, "DATA_INTEGRITY", first ? first.subject + "：" + first.message : "", 500);
}
