import { found, identifier, integer, millis, requireRule, role, text, total, validDigest } from "../domain/shared.js";
import type { Stamp } from "../domain/shared.js";
import { authorizeCustomer } from "../intake/orders.js";
import type { Order } from "../intake/orders.js";
import { applyCredit, lineNet } from "../settlement/invoice.js";
import type { Invoice } from "../settlement/invoice.js";

export interface ClaimInput {
  id: string;
  lineId: string;
  kind: "warranty" | "charge";
  issue: string;
  sha256: string;
}
export interface Claim extends ClaimInput {
  orderId: string;
  invoiceId: string;
  opened: Stamp;
  coveredUntil?: number;
  heldCents: number;
  messages: Array<{ note: string; sha256?: string; stamp: Stamp }>;
  assessment?: { note: string; remedy: "none" | "refund" | "revisit"; cents: number; stamp: Stamp };
  resolved?: { note: string; stamp: Stamp };
}
export type ClaimBook = Record<string, Claim>;

export function openClaim(
  book: ClaimBook, order: Order, invoice: Invoice, input: ClaimInput, stamp: Stamp,
): Claim {
  authorizeCustomer(order, stamp.by);
  requireRule(order.outcome === "completed" && order.invoice === invoice.id,
    "CLAIM_ORDER", "只有已结算的本人工单可发起售后");
  const id = identifier(input.id, "售后单号");
  const lineId = identifier(input.lineId, "账单明细");
  const line = found(invoice.lines.find(item => item.id === lineId), "账单明细");
  requireRule(!book[id], "CLAIM_EXISTS", "售后单号已使用");
  requireRule(input.kind === "warranty" || input.kind === "charge", "CLAIM_KIND", "售后类型不正确", 400);
  requireRule(validDigest(input.sha256), "CLAIM_DIGEST", "凭证摘要应为 SHA-256 十六进制", 400);
  requireRule(!Object.values(book).some(claim =>
    claim.orderId === order.id && claim.lineId === lineId && !claim.resolved),
    "CLAIM_ACTIVE", "该项目仍有未办结的售后");
  const heldCents = input.kind === "charge" ? lineNet(invoice, lineId) : 0;
  const claim: Claim = {
    id, lineId, kind: input.kind, orderId: order.id, invoiceId: invoice.id, heldCents,
    issue: text(input.issue, "售后问题", 800), sha256: input.sha256, opened: stamp, messages: [],
  };
  if (input.kind === "warranty") {
    const until = invoice.billed.at + millis(line.warrantyDays);
    requireRule(line.warrantyDays > 0 && stamp.at < until, "WARRANTY_ENDED", "该项目没有适用的在保期限");
    claim.coveredUntil = until;
  }
  book[id] = claim;
  return claim;
}

export function claimsForOrder(book: ClaimBook, orderId: string): Claim[] {
  return Object.values(book).filter(item => item.orderId === orderId)
    .sort((a, b) => a.opened.at - b.opened.at || a.id.localeCompare(b.id));
}

export function withheldTotal(book: ClaimBook, invoice: Invoice): number {
  const pending = claimsForOrder(book, invoice.orderId).filter(claim => !claim.resolved);
  return total(pending.map(item => item.heldCents), "暂缓收款");
}

export function addClaimNote(
  claim: Claim, order: Order, note: string, sha256: string | undefined, stamp: Stamp,
): Claim {
  role(stamp.by, "customer", "reviewer");
  if (stamp.by.role === "customer") {
    authorizeCustomer(order, stamp.by);
  }
  requireRule(!claim.resolved, "CLAIM_CLOSED", "售后已结案");
  requireRule(claim.orderId === order.id, "CLAIM_ORDER", "售后不属于此工单", 400);
  requireRule(claim.messages.length < 60, "CLAIM_LIMIT", "售后补充记录过多");
  requireRule(sha256 === undefined || validDigest(sha256), "CLAIM_DIGEST", "凭证摘要应为 SHA-256 十六进制", 400);
  claim.messages.push({ note: text(note, "补充说明", 800), sha256, stamp });
  return claim;
}

export function assessClaim(
  claim: Claim, invoice: Invoice, remedy: "none" | "refund" | "revisit",
  cents: number, note: string, stamp: Stamp,
): Claim {
  role(stamp.by, "reviewer");
  requireRule(!claim.resolved && !claim.assessment, "CLAIM_STAGE", "只能对待认定售后作出处理决定");
  requireRule(claim.invoiceId === invoice.id, "CLAIM_INVOICE", "售后与账单不一致");
  requireRule(["none", "refund", "revisit"].includes(remedy), "CLAIM_REMEDY", "处理方式无效", 400);
  requireRule(remedy !== "revisit" || claim.kind === "warranty",
    "CLAIM_REVISIT", "收费异议不能直接签发返修");
  integer(cents, "处理金额", 0, lineNet(invoice, claim.lineId));
  requireRule(remedy === "refund" ? cents > 0 : cents === 0, "CLAIM_CREDIT", "处理方式与金额不匹配");
  claim.assessment = { remedy, cents, note: text(note, "认定说明", 800), stamp };
  return claim;
}

export function resolveClaim(claim: Claim, invoice: Invoice, noteValue: string, stamp: Stamp): Claim {
  role(stamp.by, "reviewer");
  requireRule(!claim.resolved && claim.assessment, "CLAIM_STAGE", "售后尚未认定或已结案");
  requireRule(claim.invoiceId === invoice.id, "CLAIM_INVOICE", "售后与账单不一致");
  const note = text(noteValue, "结案说明", 800);
  if (claim.assessment.remedy === "refund") {
    applyCredit(invoice, claim.id, claim.lineId, claim.assessment.cents, note, stamp);
  }
  claim.resolved = { note, stamp };
  return claim;
}
