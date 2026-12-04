import { found, identifier, integer, requireRule, role, text, total } from "../domain/shared.js";
import type { Stamp } from "../domain/shared.js";
import type { Order } from "../intake/orders.js";
import type { Quote } from "../offer/quotes.js";
import type { Completion } from "../field/work.js";
import type { CorrectionLeg } from "./correction.js";

export interface InvoiceLine {
  id: string;
  label: string;
  scope: string;
  centsPerUnit: number;
  units: number;
  cents: number;
  warrantyDays: number;
}
export interface Payment {
  id: string;
  cents: number;
  channel: "bank" | "counter";
  stamp: Stamp;
}
export interface Credit {
  id: string;
  disputeId: string;
  lineId: string;
  cents: number;
  reason: string;
  stamp: Stamp;
}
export interface Refund {
  id: string;
  cents: number;
  stamp: Stamp;
}
export interface Invoice {
  id: string;
  orderId: string;
  quoteId: string;
  completionDigest: string;
  lines: InvoiceLine[];
  billed: Stamp;
  originalCents: number;
  payments: Payment[];
  credits: Credit[];
  refunds: Refund[];
  /** 错账更正产生的归属调整腿（转出/转入），不改变原始收退款凭单。 */
  corrections: CorrectionLeg[];
}
export type InvoiceBook = Record<string, Invoice>;

export function issueInvoice(
  book: InvoiceBook, order: Order, quote: Quote, completion: Completion, stamp: Stamp,
): Invoice {
  const id = order.id;
  requireRule(!book[id], "INVOICE_EXISTS", "工单已出账");
  requireRule(quote.orderId === order.id && completion.quoteId === quote.id &&
    completion.visitId === order.liveVisit && completion.accepted,
    "INVOICE_SOURCE", "确认报价和完工记录不配套");
  const lines: InvoiceLine[] = [];
  for (const performed of completion.lines) {
    const quoted = found(quote.lines.find(line => line.id === performed.lineId), "结算明细");
    if (!performed.quantity) {
      continue;
    }
    const price = quoted.price;
    lines.push({
      id: performed.lineId, label: price.label, scope: quoted.scope, centsPerUnit: price.cents,
      units: performed.quantity, cents: total([price.cents * performed.quantity]),
      warrantyDays: price.warrantyDays,
    });
  }
  const invoice: Invoice = {
    id, orderId: order.id, quoteId: quote.id, completionDigest: completion.digest, lines,
    billed: stamp, originalCents: total(lines.map(line => line.cents)),
    credits: [], payments: [], refunds: [], corrections: [],
  };
  book[id] = invoice;
  return invoice;
}

export function lineNet(invoice: Invoice, id: string): number {
  const line = found(invoice.lines.find(entry => entry.id === id), "账单明细");
  return line.cents - total(invoice.credits.filter(credit => credit.lineId === id).map(x => x.cents));
}

export function invoiceBalance(invoice: Invoice, withheldCents = 0) {
  const credits = total(invoice.credits.map(credit => credit.cents));
  const paid = total(invoice.payments.map(payment => payment.cents));
  const refunded = total(invoice.refunds.map(refund => refund.cents));
  // 更正腿只重分配已登记收款的归属：转入增加本单归属现金，转出减少。
  // 原始 payments/refunds 保持不动，因此跨账单合计的净实收不会因更正增加。
  const correctionIn = total(
    invoice.corrections.filter(leg => leg.direction === "in").map(leg => leg.cents),
  );
  const correctionOut = total(
    invoice.corrections.filter(leg => leg.direction === "out").map(leg => leg.cents),
  );
  const net = invoice.originalCents - credits;
  const cash = paid - refunded + correctionIn - correctionOut;
  const due = Math.max(net - cash, 0);
  return {
    net, credits, paid, refunded, cash, due,
    refundable: Math.max(cash - net, 0),
    collectible: Math.max(due - withheldCents, 0),
    withheld: Math.min(due, withheldCents),
  };
}

function checkReceipt(book: InvoiceBook, idValue: string): string {
  const id = identifier(idValue, "收退款凭单");
  for (const invoice of Object.values(book)) {
    requireRule(!invoice.payments.some(payment => payment.id === id) &&
                !invoice.refunds.some(refund => refund.id === id),
                "RECEIPT_EXISTS", "该收退款凭单已登记");
  }
  return id;
}

export function settlePayment(
  book: InvoiceBook, invoice: Invoice, id: string, cents: number,
  channel: Payment["channel"], withheld: number, stamp: Stamp,
): Payment {
  role(stamp.by, "finance");
  const paymentId = checkReceipt(book, id);
  integer(cents, "收款金额", 1, Number.MAX_SAFE_INTEGER);
  requireRule(channel === "bank" || channel === "counter", "CHANNEL", "收款渠道无效", 400);
  requireRule(cents <= invoiceBalance(invoice, withheld).collectible, "PAYMENT_LIMIT", "收款超过可收金额");
  const entry = { id: paymentId, cents, channel, stamp };
  invoice.payments.push(entry);
  return entry;
}

export function settleRefund(book: InvoiceBook, invoice: Invoice, id: string, cents: number, stamp: Stamp): Refund {
  role(stamp.by, "finance");
  const refundId = checkReceipt(book, id);
  integer(cents, "退款金额", 1, Number.MAX_SAFE_INTEGER);
  requireRule(cents <= invoiceBalance(invoice).refundable, "REFUND_LIMIT", "退款超过已确认的应退金额");
  const entry = { id: refundId, cents, stamp };
  invoice.refunds.push(entry);
  return entry;
}

export function applyCredit(
  invoice: Invoice, caseId: string, lineId: string, cents: number, reason: string, stamp: Stamp,
): Credit {
  role(stamp.by, "reviewer");
  const id = identifier(caseId, "异议编号");
  requireRule(!invoice.credits.some(entry => entry.id === id), "CREDIT_EXISTS", "该异议已冲减");
  integer(cents, "冲减金额", 1, Number.MAX_SAFE_INTEGER);
  requireRule(cents <= lineNet(invoice, lineId), "CREDIT_LIMIT", "冲减不能超过该项目剩余金额");
  const credit = { id, disputeId: caseId, lineId, cents, reason: text(reason, "冲减原因"), stamp };
  invoice.credits.push(credit);
  return credit;
}
