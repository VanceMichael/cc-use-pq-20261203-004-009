import { assigned } from "../dispatch/calendar.js";
import type { Visit } from "../dispatch/calendar.js";
import type { Quote } from "../offer/quotes.js";
import { checkLineEvidence } from "./evidence.js";
import type { EvidenceBook, EvidenceKind } from "./evidence.js";
import { distinct, fingerprint, found, identifier, integer, requireRule, text } from "../domain/shared.js";
import type { Stamp } from "../domain/shared.js";
import { authorizeCustomer } from "../intake/orders.js";
import type { Order } from "../intake/orders.js";

export interface WorkInput {
  lineId: string;
  quantity: number;
  evidenceIds: string[];
  outcome: string;
}
export interface ExecutedLine extends WorkInput {
  logged: Stamp;
}
export interface Completion {
  visitId: string;
  quoteId: string;
  lines: ExecutedLine[];
  sent: Stamp;
  digest: string;
  accepted?: Stamp;
  objections: Array<{ stamp: Stamp; reason: string }>;
}
export interface FieldBook {
  actual: Record<string, Record<string, ExecutedLine>>;
  completion: Record<string, Completion[]>;
}

function requiredEvidence(kind: string, quantity: number): EvidenceKind[] {
  if (quantity === 0 || kind === "travel") {
    return [];
  }
  return kind === "part" ? ["before", "after", "serial"] : ["before", "after"];
}

export function logWork(
  book: FieldBook, evidence: EvidenceBook, visit: Visit, quote: Quote, input: WorkInput, stamp: Stamp,
): ExecutedLine {
  assigned(visit, stamp);
  requireRule(visit.status === "onsite", "WORK_STAGE", "到场后才能填写施工记录");
  requireRule(visit.quoteId === quote.id, "WORK_QUOTE", "预约与施工报价不一致");
  const latest = currentCompletion(book, visit.id);
  requireRule(!latest || latest.objections.length > 0, "WORK_CONFIRMATION", "待确认的完工单不能直接修改");
  const lineId = identifier(input.lineId, "施工明细");
  const line = found(quote.lines.find(item => item.id === lineId), "报价明细");
  const quantity = integer(input.quantity, "实际数量", 0, line.quantity);
  const outcome = text(input.outcome, "施工情况", 800);
  requireRule(input.evidenceIds.length <= 30, "EVIDENCE_LIMIT", "施工凭证数量过多", 400);
  checkLineEvidence(evidence, visit, lineId, input.evidenceIds, requiredEvidence(line.price.kind, quantity));
  const executed = { lineId, quantity, evidenceIds: [...input.evidenceIds], outcome, logged: stamp };
  const records = book.actual[visit.id] ?? {};
  records[lineId] = executed;
  book.actual[visit.id] = records;
  return executed;
}

export function sendCompletion(book: FieldBook, visit: Visit, quote: Quote, stamp: Stamp): Completion {
  assigned(visit, stamp);
  requireRule(visit.status === "onsite", "WORK_STAGE", "只有现场施工记录可以提交完工");
  const versions = book.completion[visit.id] ?? [];
  const latest = versions.at(-1);
  requireRule(!latest || latest.objections.length > 0, "WORK_CONFIRMATION", "已有待确认的完工单");
  const executed = book.actual[visit.id] ?? {};
  const lines = quote.lines.map(line => found(executed[line.id], "项目施工记录：" + line.id));
  distinct(lines.flatMap(line => line.evidenceIds), "施工单的凭证号");
  requireRule(lines.some(line => line.quantity > 0 && quote.lines.find(q => q.id === line.lineId)?.price.kind === "labor"),
    "NO_WORK", "至少应完成一项人工服务");
  const snapshot = {
    visitId: visit.id,
    quoteId: quote.id,
    lines: structuredClone(lines),
    sent: stamp,
  };
  const completion: Completion = { ...snapshot, digest: fingerprint(snapshot), objections: [] };
  versions.push(completion);
  book.completion[visit.id] = versions;
  return completion;
}

export function currentCompletion(book: FieldBook, id: string): Completion | undefined {
  return book.completion[id]?.at(-1);
}

export function confirmable(
  book: FieldBook, order: Order, visit: Visit, digest: string, stamp: Stamp,
): Completion {
  authorizeCustomer(order, stamp.by);
  requireRule(visit.orderId === order.id && visit.id === order.liveVisit && visit.status === "onsite",
    "WORK_STAGE", "预约不在待完工确认阶段");
  const completion = found(currentCompletion(book, visit.id), "完工确认单");
  requireRule(completion.digest === digest && !completion.accepted && !completion.objections.length,
    "WORK_DIGEST", "完工确认单已过时或摘要不一致");
  return completion;
}

export function disputeCompletion(
  book: FieldBook, order: Order, visit: Visit, digest: string, why: string, stamp: Stamp,
): Completion {
  const completion = confirmable(book, order, visit, digest, stamp);
  completion.objections.push({ stamp, reason: text(why, "完工异议", 800) });
  return completion;
}

export function acceptCompletion(completion: Completion, stamp: Stamp): void {
  completion.accepted = stamp;
}
