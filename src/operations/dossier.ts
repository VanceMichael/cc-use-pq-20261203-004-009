import { fingerprint, found, requireRule } from "../domain/shared.js";
import type { Actor } from "../domain/shared.js";
import { orderAt } from "../intake/orders.js";
import { acceptedQuote } from "../offer/quotes.js";
import { evidenceForVisit } from "../field/evidence.js";
import { claimsForOrder } from "../aftercare/claims.js";
import type { Ledger } from "../persistence/database.js";

export function finalDossier(ledger: Ledger, id: string, actor: Actor) {
  const { revision, value: state } = ledger.read();
  const order = orderAt(state.orders, id);
  requireRule(
    actor.role === "desk" || actor.role === "reviewer" ||
      (actor.role === "customer" && actor.id === order.customer),
    "ROLE", "当前身份不能读取服务凭据包", 403,
  );
  requireRule(order.outcome === "completed" && order.invoice && order.liveVisit,
    "DOSSIER_OPEN", "完工并出账后才能生成服务凭据包");
  const invoice = found(state.invoices[order.invoice], "完工账单");
  const visit = found(state.calendar.visits[order.liveVisit], "完工预约");
  const quote = acceptedQuote(state.quotes, order);
  const confirmations = state.field.completion[visit.id] ?? [];
  const confirmed = found(confirmations.find(item => item.digest === invoice.completionDigest), "完工确认单");
  requireRule(confirmed.accepted, "DOSSIER_INCOMPLETE", "缺少客户完工确认");
  const termSections = {
    order: {
      id: order.id,
      asset: order.asset,
      category: order.category,
      issue: order.issue,
      opened: order.opened,
    },
    quote: {
      id: quote.id,
      sheet: quote.sheetId,
      version: quote.version,
      digest: quote.digest,
      accepted: quote.accepted,
      lines: quote.lines,
    },
    visit: {
      id: visit.id,
      scheduled: visit.scheduled,
      started: visit.started,
      finished: visit.finished,
      moves: visit.moves,
    },
    completion: {
      digest: confirmed.digest,
      accepted: confirmed.accepted,
      lines: confirmed.lines,
      oldConfirmations: confirmations.filter(item => item.digest !== confirmed.digest),
      evidence: evidenceForVisit(state.evidence, visit.id),
    },
    initialInvoice: {
      id: invoice.id,
      billed: invoice.billed,
      lines: invoice.lines,
      originalCents: invoice.originalCents,
    },
  };
  return {
    revision,
    serviceDigest: fingerprint(termSections),
    ...termSections,
    aftercare: claimsForOrder(state.claims, order.id),
    settlement: {
      payments: invoice.payments,
      refunds: invoice.refunds,
      credits: invoice.credits,
      corrections: invoice.corrections,
    },
  };
}
