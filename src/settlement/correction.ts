import { identifier, integer, requireRule, role, text, total } from "../domain/shared.js";
import type { Actor, Stamp } from "../domain/shared.js";
import { withheldTotal } from "../aftercare/claims.js";
import type { ClaimBook } from "../aftercare/claims.js";
import { invoiceBalance } from "./invoice.js";
import type { Invoice, InvoiceBook } from "./invoice.js";

/**
 * 错账更正（收款串单划转）。
 *
 * 背景：一笔银行/柜台收款凭单已按原日期登记在来源账单上，且原日报已发出、
 * 凭单只允许使用一次，不能删除或重记。更正不新增收款凭单，而是在两张已出
 * 账单之间建立一对“更正腿”：来源账单记转出、目标账单记转入，原始 Payment
 * 与原期间报表保持原样。更正单本身按生效时间落在更正发生的期间，供财务按期
 * 追溯“哪笔旧收款、转了多少、转入哪张已出账单”。
 */

/** 挂在账单上的更正归属调整腿（不是新的收退款凭单）。 */
export interface CorrectionLeg {
  correctionId: string;
  direction: "out" | "in";
  /** 被更正的原始收款凭单号，两条腿一致。 */
  receiptId: string;
  /** 对方账单 id。 */
  counterpartInvoice: string;
  /** 本腿实际划转金额（分）。 */
  cents: number;
  reason: string;
  stamp: Stamp;
}

/** 登记更正时的规范输入。 */
export interface CorrectionInput {
  /** 更正单号（业务编号，全局唯一）。 */
  id: string;
  /** 错登收款的来源账单 id（即原工单 id）。 */
  source: string;
  /** 款项应归属的目标已出账单 id。 */
  target: string;
  /** 来源账单上的原始收款凭单号。 */
  receipt: string;
  /** 申请更正金额（分），可为凭单剩余金额的一部分。 */
  cents: number;
  reason: string;
}

/** 面向动作入口的宽松输入：兼容规范字段与常见别名字段，由 normalize 收口校验。 */
export interface CorrectionActionInput {
  id?: string;
  correctionId?: string;
  correctionNo?: string;
  source?: string;
  sourceInvoice?: string;
  sourceId?: string;
  from?: string;
  fromInvoice?: string;
  target?: string;
  targetInvoice?: string;
  targetId?: string;
  to?: string;
  toInvoice?: string;
  receipt?: string;
  receiptId?: string;
  receiptNo?: string;
  voucher?: string;
  voucherId?: string;
  voucherNo?: string;
  paymentId?: string;
  cents?: number;
  amount?: number;
  sum?: number;
  money?: number;
  reason?: string;
  note?: string;
  memo?: string;
  remark?: string;
  description?: string;
  [key: string]: unknown;
}

export interface BalanceSnapshot {
  net: number;
  credits: number;
  paid: number;
  refunded: number;
  cash: number;
  due: number;
  withheld: number;
  collectible: number;
  refundable: number;
}

export interface CorrectionLimits {
  /** 该凭单扣除既往更正后仍可更正的金额。 */
  receiptRemaining: number;
  /** 来源账单当前净实收（已扣实际退款与既往更正转出/转入）。 */
  sourceCash: number;
  /** 目标账单当前可收范围（已扣认定冲减与未结收费异议暂缓）。 */
  targetCollectible: number;
  requested: number;
  moved: number;
  deferred: number;
  /** 本次实际划转受哪一道上限约束；requested 表示申请额本身小于各上限。 */
  binding: "requested" | "receipt" | "source" | "target";
}

export interface Correction {
  id: string;
  sourceInvoice: string;
  sourceOrder: string;
  sourceReceipt: string;
  targetInvoice: string;
  targetOrder: string;
  /** 财务申请更正的金额。 */
  requestedCents: number;
  /** 本次实际生效划转的金额。 */
  cents: number;
  /** 因上限未能本次划转、仍留在来源侧待后续处理的金额。 */
  deferredCents: number;
  reason: string;
  /** 更正生效戳，决定归属哪个查询期间。 */
  stamp: Stamp;
  actor: Actor;
  limits: CorrectionLimits;
  /** 更正前来源/目标余额快照，用于区分冲减、异议暂缓与本次转入的影响。 */
  sourceBefore: BalanceSnapshot;
  targetBefore: BalanceSnapshot;
}

export type CorrectionBook = Record<string, Correction>;
/** 语义别名，便于按“更正记录”理解。 */
export type CorrectionRecord = Correction;

function snapshot(invoice: Invoice, withheld = 0): BalanceSnapshot {
  const balance = invoiceBalance(invoice, withheld);
  return {
    net: balance.net,
    credits: balance.credits,
    paid: balance.paid,
    refunded: balance.refunded,
    cash: balance.cash,
    due: balance.due,
    withheld: balance.withheld,
    collectible: balance.collectible,
    refundable: balance.refundable,
  };
}

function asRecord(value: unknown, name: string): Record<string, unknown> {
  requireRule(value !== null && typeof value === "object" && !Array.isArray(value),
    "INPUT", name + "必须为 JSON 对象", 400);
  return value as Record<string, unknown>;
}

function pick(data: Record<string, unknown>, ...keys: string[]): unknown {
  for (const key of keys) {
    if (Object.hasOwn(data, key) && data[key] !== undefined) {
      return data[key];
    }
  }
  return undefined;
}

/**
 * 把动作/HTTP 层的宽松输入归一为规范 CorrectionInput。
 * 规范字段优先，同时接受各常见别名字段（sourceInvoice/fromInvoice、
 * receiptId/paymentId/voucherNo、amount/sum、note/memo 等）。
 */
export function normalizeCorrectionInput(raw: unknown): CorrectionInput {
  const data = asRecord(raw, "更正请求");
  const id = identifier(pick(data, "id", "correctionId", "correctionNo"), "更正单号");
  const source = identifier(
    pick(data, "source", "sourceInvoice", "sourceId", "from", "fromInvoice"), "来源账单");
  const target = identifier(
    pick(data, "target", "targetInvoice", "targetId", "to", "toInvoice"), "转入账单");
  const receipt = identifier(
    pick(data, "receipt", "receiptId", "receiptNo", "voucher", "voucherId", "voucherNo", "paymentId"),
    "原始收款凭单");
  const cents = integer(pick(data, "cents", "amount", "sum", "money"), "更正金额", 1, Number.MAX_SAFE_INTEGER);
  const reason = text(pick(data, "reason", "note", "memo", "remark", "description"), "更正原因", 800);
  return { id, source, target, receipt, cents, reason };
}

/** 同一原始凭单已经通过各更正单转出的金额。 */
export function correctedOnReceipt(book: CorrectionBook, sourceInvoice: string, receiptId: string): number {
  return total(
    Object.values(book)
      .filter(correction => correction.sourceInvoice === sourceInvoice &&
        correction.sourceReceipt === receiptId)
      .map(correction => correction.cents),
  );
}

/** 某张账单涉及的全部更正单（作为来源或目标），按生效时间排序。 */
export function correctionsForInvoice(book: CorrectionBook, invoiceId: string): Correction[] {
  return Object.values(book)
    .filter(correction => correction.sourceInvoice === invoiceId || correction.targetInvoice === invoiceId)
    .sort((a, b) => a.stamp.at - b.stamp.at || a.id.localeCompare(b.id));
}

/**
 * 办理一笔错账更正。整个调用在台账事务内执行，状态为最新已提交版本，
 * 因此两个人对同一凭单的并发登记会被串行化，第二次只能按剩余可更正资金判断。
 *
 * 实际划转额取四道上限的最小值：
 *  1. 申请额；
 *  2. 该原始凭单尚未被既往更正转出的金额（凭单级防重复挪用）；
 *  3. 来源账单当前净实收（已扣实际退款，不能搬走已退资金）；
 *  4. 目标账单当前可收范围（已扣认定冲减与收费异议暂缓，超出部分留源）。
 * 当任一道资金上限为 0 时拒绝办理；存在部分空间时办理可划转部分，
 * 未划转金额记入 deferredCents，保留在来源侧等待后续处理。
 */
export function registerCorrection(
  book: CorrectionBook,
  invoices: InvoiceBook,
  claims: ClaimBook,
  input: CorrectionInput,
  stamp: Stamp,
): Correction {
  role(stamp.by, "finance");
  const id = identifier(input.id, "更正单号");
  requireRule(!book[id], "CORRECTION_EXISTS", "该更正单号已使用");
  const sourceId = identifier(input.source, "来源账单");
  const targetId = identifier(input.target, "转入账单");
  const receiptId = identifier(input.receipt, "原始收款凭单");
  const requested = integer(input.cents, "更正金额", 1, Number.MAX_SAFE_INTEGER);
  const reason = text(input.reason, "更正原因", 800);
  requireRule(sourceId !== targetId, "CORRECTION_SAME", "更正必须在两张不同的已出账单之间");

  const source = invoices[sourceId];
  requireRule(source !== undefined, "NOT_FOUND", "来源账单不存在", 404);
  const target = invoices[targetId];
  requireRule(target !== undefined, "NOT_FOUND", "目标账单不存在", 404);

  // 原始凭单必须是来源账单上登记的收款（退款凭单同号段也不会被当作收款）。
  const receipt = source.payments.find(payment => payment.id === receiptId);
  requireRule(receipt !== undefined, "CORRECTION_RECEIPT", "来源账单上找不到该原始收款凭单");

  const usedOnReceipt = correctedOnReceipt(book, source.id, receipt.id);
  const receiptRemaining = receipt.cents - usedOnReceipt;
  requireRule(receiptRemaining > 0, "CORRECTION_EXHAUSTED", "该凭单的可更正资金已全部转出");

  // 来源可动资金按校正后净实收计算：原始收款不动，减去已实际退款与既往更正腿。
  const sourceBalance = invoiceBalance(source);
  const sourceCash = sourceBalance.cash;
  requireRule(sourceCash > 0, "CORRECTION_SOURCE_EMPTY", "来源账单没有尚未退还或转出的资金可更正");

  // 目标可收范围与正常收款使用同一口径：净账单扣除未结收费异议暂缓。
  const targetWithheld = withheldTotal(claims, target);
  const targetBalance = invoiceBalance(target, targetWithheld);
  const targetCollectible = targetBalance.collectible;
  requireRule(targetCollectible > 0, "CORRECTION_TARGET_RANGE",
    "目标账单当前没有可转入的可收范围（收费异议暂缓或已结清）");

  const moved = Math.min(requested, receiptRemaining, sourceCash, targetCollectible);
  requireRule(moved > 0, "CORRECTION_NO_AMOUNT", "当前没有可更正金额");
  const deferred = requested - moved;
  const binding: CorrectionLimits["binding"] =
    moved === requested ? "requested"
      : moved === receiptRemaining ? "receipt"
        : moved === sourceCash ? "source"
          : "target";

  const correction: Correction = {
    id,
    sourceInvoice: source.id,
    sourceOrder: source.orderId,
    sourceReceipt: receipt.id,
    targetInvoice: target.id,
    targetOrder: target.orderId,
    requestedCents: requested,
    cents: moved,
    deferredCents: deferred,
    reason,
    stamp,
    actor: stamp.by,
    limits: {
      receiptRemaining,
      sourceCash,
      targetCollectible,
      requested,
      moved,
      deferred,
      binding,
    },
    sourceBefore: snapshot(source),
    targetBefore: snapshot(target, targetWithheld),
  };
  book[id] = correction;

  // 一对更正腿：不触碰原始 Payment/Refund，也不产生新凭单号。
  const legStamp: Stamp = { at: stamp.at, by: stamp.by };
  source.corrections.push({
    correctionId: id,
    direction: "out",
    receiptId: receipt.id,
    counterpartInvoice: target.id,
    cents: moved,
    reason,
    stamp: legStamp,
  });
  target.corrections.push({
    correctionId: id,
    direction: "in",
    receiptId: receipt.id,
    counterpartInvoice: source.id,
    cents: moved,
    reason,
    stamp: legStamp,
  });
  return correction;
}

// 兼容可能按不同命名直接引用领域函数的调用方。
export const recordCorrection = registerCorrection;
export const transferCorrection = registerCorrection;
export const correctReceipt = registerCorrection;
export const applyCorrection = registerCorrection;
