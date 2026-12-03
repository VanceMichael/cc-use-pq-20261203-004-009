import { Ledger } from "../src/persistence/database.js";
import type { Actor } from "../src/domain/shared.js";
import { fingerprint } from "../src/domain/shared.js";
import { handlers } from "../src/service/actions.js";
import type { ActionInputs } from "../src/service/actions.js";
import type { Quote } from "../src/offer/quotes.js";
import type { Completion } from "../src/field/work.js";
import type { Invoice } from "../src/settlement/invoice.js";
import type { EvidenceKind } from "../src/field/evidence.js";

export const desk: Actor = { id: "front", role: "desk" };
export const owner: Actor = { id: "client", role: "customer" };
export const outsider: Actor = { id: "other", role: "customer" };
export const tech: Actor = { id: "worker", role: "technician" };
export const reviewer: Actor = { id: "review", role: "reviewer" };
export const finance: Actor = { id: "cashier", role: "finance" };
export const start = 1_800_000_000_000;
export const slot = start + 600_000;
export const hour = 3_600_000;
export const day = 24 * hour;
export const digest = fingerprint("现场材料");

export function scenario(file = ":memory:") {
  let at = start;
  let serial = 0;
  const db = new Ledger(file, () => at);
  const setTime = (next: number) => { at = next; };
  function act<K extends keyof ActionInputs>(kind: K, actor: Actor, input: ActionInputs[K], opts: {
    expected?: number;
    token?: string;
  } = {}) {
    const action = { kind, actor, input, token: opts.token ?? "req-" + ++serial, expected: opts.expected };
    return db.transact(action, (s, now) => handlers[kind](s, input, { at: now, by: actor }));
  }
  function seed() {
    act("price.publish", desk, { id: "p1", effectiveAt: start, entries: [
      { code: "fit", label: "人工更换", kind: "labor", category: "pipe", cents: 7700,
        minutes: 35, minQuantity: 1, maxQuantity: 3, warrantyDays: 30 },
      { code: "part", label: "适配阀门", kind: "part", category: "pipe", cents: 3500,
        minutes: 0, minQuantity: 1, maxQuantity: 3, warrantyDays: 90 },
      { code: "trip", label: "上门费", kind: "travel", category: "pipe", cents: 500,
        minutes: 0, minQuantity: 1, maxQuantity: 1, warrantyDays: 0 },
    ] });
    act("shift.register", desk, { id: "s1", employee: tech.id, area: "north",
      start: slot, end: slot + 3 * hour, categories: ["pipe"] });
  }
  function order(id = "repair", actor = owner) {
    return act("order.open", actor, { id, customer: actor.id, asset: "sink", category: "pipe",
      issue: "水龙头持续渗水", location: { area: "north", site: "示例社区", accessNote: "联系住户" } });
  }
  function quote(order = "repair", id = "offer", validUntil = start + hour): Quote {
    return act("quote.issue", desk, { order, id, validUntil, selections: [
      { code: "fit", scope: "厨房", quantity: 1 },
      { code: "part", scope: "厨房", quantity: 1 },
      { code: "trip", scope: "地址入口", quantity: 1 },
    ] }).value as Quote;
  }
  function accepted(orderId = "repair", quoteId = "offer", actor = owner) {
    order(orderId, actor);
    const q = quote(orderId, quoteId);
    act("quote.confirm", actor, { order: orderId, quote: q.id, digest: q.digest });
    return q;
  }
  function book(id = "v1", orderId = "repair", from = slot, to = slot + hour) {
    return act("visit.schedule", desk, { order: orderId, id, shift: "s1", start: from, end: to });
  }
  function arrival() {
    accepted();
    act("stock.adjust", desk, { area: "north", code: "part", amount: 2, reason: "库存盘点" });
    book();
    setTime(slot + 1);
    act("visit.begin", tech, { visit: "v1" });
  }
  function proof(lineId: string, kinds: readonly EvidenceKind[], prefix = "") {
    return kinds.map(kind => {
      const id = prefix + lineId + "-" + kind;
      act("evidence.record", tech, { visit: "v1", lineId, kind, id, sha256: digest, note: "现场登记" });
      return id;
    });
  }
  function performed(partUnits = 1) {
    const fit = proof("fit", ["before", "after"]);
    act("work.log", tech, { visit: "v1", lineId: "fit", quantity: 1, evidenceIds: fit, outcome: "止漏" });
    const part = partUnits ? proof("part", ["before", "after", "serial"]) : [];
    act("work.log", tech, { visit: "v1", lineId: "part", quantity: partUnits, evidenceIds: part,
      outcome: partUnits ? "已安装" : "现场原件仍可正常使用" });
    act("work.log", tech, { visit: "v1", lineId: "trip", quantity: 1, evidenceIds: [], outcome: "已上门" });
    return act("work.send", tech, { visit: "v1" }).value as Completion;
  }
  function billed(partUnits = 1) {
    seed();
    arrival();
    const done = performed(partUnits);
    return act("work.confirm", owner, { visit: "v1", digest: done.digest }).value as Invoice;
  }
  return { db, act, seed, order, quote, accepted, book, arrival, proof, performed, billed, setTime };
}
export type Scenario = ReturnType<typeof scenario>;
