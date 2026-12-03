import { distinct, found, identifier, requireRule, text, validDigest } from "../domain/shared.js";
import type { Stamp } from "../domain/shared.js";
import { assigned } from "../dispatch/calendar.js";
import type { Visit } from "../dispatch/calendar.js";
import type { Quote } from "../offer/quotes.js";

export type EvidenceKind = "before" | "after" | "serial" | "worksheet";
export interface EvidenceInput {
  id: string;
  lineId: string;
  kind: EvidenceKind;
  sha256: string;
  note: string;
}
export interface Evidence extends EvidenceInput {
  visitId: string;
  recorded: Stamp;
}
export type EvidenceBook = Record<string, Evidence>;

export function recordEvidence(
  book: EvidenceBook, visit: Visit, quote: Quote, input: EvidenceInput, stamp: Stamp,
): Evidence {
  assigned(visit, stamp);
  requireRule(visit.status === "onsite", "EVIDENCE_STAGE", "现场凭证只能在施工阶段上传");
  requireRule(visit.quoteId === quote.id, "EVIDENCE_QUOTE", "凭证与确认报价不符");
  const id = identifier(input.id, "凭证号");
  const lineId = identifier(input.lineId, "报价明细号");
  const line = found(quote.lines.find(item => item.id === lineId), "报价明细");
  requireRule(line.price.kind !== "travel", "EVIDENCE_LINE", "上门费无需施工凭证", 400);
  requireRule(["before", "after", "serial", "worksheet"].includes(input.kind),
    "EVIDENCE_KIND", "不支持的凭证类型", 400);
  requireRule(input.kind !== "serial" || line.price.kind === "part", "EVIDENCE_KIND", "仅材料可登记序列号", 400);
  requireRule(validDigest(input.sha256), "EVIDENCE_DIGEST", "凭证摘要应为 SHA-256 十六进制", 400);
  requireRule(!book[id], "EVIDENCE_EXISTS", "凭证号已使用");
  const existing = Object.values(book).filter(item => item.visitId === visit.id && item.lineId === lineId);
  requireRule(existing.length < 30, "EVIDENCE_LIMIT", "该项目的凭证数量已达上限");
  if (input.kind === "after") {
    requireRule(existing.some(item => item.kind === "before"),
      "BEFORE_REQUIRED", "提交完工凭证前应先记录施工前凭证");
  }
  const saved = {
    id, lineId, kind: input.kind, sha256: input.sha256,
    note: text(input.note, "凭证说明"), recorded: stamp, visitId: visit.id,
  };
  book[id] = saved;
  return saved;
}

export function checkLineEvidence(
  book: EvidenceBook, visit: Visit, lineId: string, ids: string[], requiredKinds: EvidenceKind[],
): Evidence[] {
  distinct(ids, "凭证编号");
  const evidence = ids.map(id => found(book[identifier(id, "凭证号")], "现场凭证"));
  requireRule(evidence.every(item => item.visitId === visit.id && item.lineId === lineId),
    "EVIDENCE_SCOPE", "凭证来自其他预约或项目");
  for (const kind of requiredKinds) {
    requireRule(evidence.some(item => item.kind === kind), "EVIDENCE_REQUIRED", "缺少必要凭证：" + kind);
  }
  return evidence;
}

export function evidenceForVisit(book: EvidenceBook, visit: string): Evidence[] {
  return Object.values(book)
    .filter(item => item.visitId === visit)
    .sort((a, b) => a.recorded.at - b.recorded.at || a.id.localeCompare(b.id));
}
