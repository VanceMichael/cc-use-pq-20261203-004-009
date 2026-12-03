import test from "node:test";
import { strict as assert } from "node:assert";
import { stockBalance } from "../src/dispatch/materials.js";
import { orderDetail, offeredVisits } from "../src/service/queries.js";
import { deskQueue } from "../src/operations/worklist.js";
import { finalDossier } from "../src/operations/dossier.js";
import { reconcile } from "../src/operations/reconcile.js";
import { scenario, desk, digest, start, slot, hour, owner, outsider, tech } from "./scenario.js";

test("价目更新与旧报价确认绑定到各自展示的版本", t => {
  const s = scenario();
  t.after(() => s.db.close());
  s.seed();
  s.order();
  const quote = s.quote();
  s.setTime(start + 40);
  const first = s.db.read().value.catalog.p1!;
  const entries = Object.values(first.prices).map(price => ({ ...price, cents: price.cents + 500 }));
  s.act("price.publish", desk, { id: "p2", effectiveAt: start + 40, entries });
  const updated = s.quote("repair", "new");
  assert.equal(updated.version, 2);
  assert.equal(updated.sheetId, "p2");
  assert.equal(updated.totalCents, quote.totalCents + 1500);
  assert.throws(() => s.act("quote.confirm", owner, {
    order: "repair", quote: quote.id, digest: quote.digest,
  }), { code: "QUOTE_STALE" });
  assert.throws(() => s.act("quote.confirm", owner, {
    order: "repair", quote: updated.id, digest: quote.digest,
  }), { code: "QUOTE_DIGEST" });
  assert.throws(() => s.act("quote.confirm", outsider, {
    order: "repair", quote: updated.id, digest: updated.digest,
  }), { code: "OWNER" });
  s.act("quote.confirm", owner, { order: "repair", quote: updated.id, digest: updated.digest });
  assert.equal(s.db.read().value.orders.repair!.acceptedQuote, updated.id);
  assert.equal(s.db.read().value.quotes.offer!.totalCents, quote.totalCents);
});

test("逾期报价和重复价目都不会分配可施工范围", t => {
  const s = scenario();
  t.after(() => s.db.close());
  s.seed();
  s.order();
  const quote = s.quote("repair", "edge", start + 1);
  s.setTime(start + 1);
  assert.throws(() => s.act("quote.confirm", owner, {
    order: "repair", quote: quote.id, digest: quote.digest,
  }), { code: "QUOTE_EXPIRED" });
  assert.equal(deskQueue(s.db, desk, "prepare-quote", 5).items[0]?.order, "repair");
  assert.throws(() => s.act("quote.issue", desk, {
    order: "repair", id: "dup", validUntil: slot,
    selections: [
      { code: "fit", quantity: 1, scope: "厨房" },
      { code: "fit", quantity: 1, scope: "洗衣区" },
    ],
  }), { code: "DUPLICATE" });
  assert.equal(s.db.read().value.orders.repair!.acceptedQuote, undefined);
});

test("缺货预约原子回滚，取消后释放时段和实际材料", t => {
  const s = scenario();
  t.after(() => s.db.close());
  s.seed();
  s.accepted();
  const before = s.db.read().revision;
  assert.throws(() => s.book(), { code: "STOCK_SHORT" });
  const rolled = s.db.read();
  assert.equal(rolled.revision, before);
  assert.equal(rolled.value.orders.repair!.liveVisit, undefined);
  assert.deepEqual(rolled.value.calendar.visits, {});
  assert.equal(offeredVisits(s.db, "repair", { start: slot, end: slot + hour }, owner).materialReady, false);
  s.act("stock.adjust", desk, { area: "north", code: "part", amount: 1, reason: "入库" });
  s.book();
  assert.throws(() => s.act("stock.adjust", desk, {
    area: "north", code: "part", amount: -1, reason: "盘亏",
  }), { code: "STOCK_RESERVED" });
  assert.equal(stockBalance(s.db.read().value.warehouse, "north", "part").available, 0);
  s.act("visit.cancel", desk, { visit: "v1", reason: "用户改约" });
  const after = s.db.read().value;
  assert.equal(after.warehouse.holds.v1?.state, "released");
  assert.equal(after.orders.repair!.liveVisit, undefined);
  assert.equal(stockBalance(after.warehouse, "north", "part").available, 1);
  assert.equal(offeredVisits(s.db, "repair", { start: slot, end: slot + hour }, owner).windows.length, 1);
  assert.deepEqual(reconcile(after), []);
});

test("改约原时段释放，失败改约保持原占用且不重复预留", t => {
  const s = scenario();
  t.after(() => s.db.close());
  s.seed();
  s.accepted();
  s.accepted("second", "second-quote");
  s.act("stock.adjust", desk, { area: "north", code: "part", amount: 2, reason: "入库" });
  s.book();
  s.book("v2", "second", slot + hour, slot + 2 * hour);
  assert.throws(() => s.act("visit.move", desk, {
    visit: "v1", shift: "s1", start: slot + hour, end: slot + 2 * hour,
  }), { code: "WINDOW_OCCUPIED" });
  assert.equal(s.db.read().value.calendar.visits.v1!.start, slot);
  s.act("visit.move", desk, { visit: "v1", shift: "s1", start: slot + 2 * hour, end: slot + 3 * hour });
  const { value } = s.db.read();
  assert.equal(value.calendar.visits.v1!.moves[0]?.window.start, slot);
  assert.equal(value.calendar.visits.v1!.start, slot + 2 * hour);
  assert.equal(Object.keys(value.warehouse.holds).length, 2);
  const gaps = s.act("visit.cancel", desk, { visit: "v1", reason: "重新选择" });
  assert.equal(gaps.replayed, false);
  assert.equal(offeredVisits(s.db, "repair", { start: slot, end: slot + 3 * hour }, owner).windows.length, 2);
});

test("到场窗口是半开的，错过结束时间后工作台显示迟到", t => {
  const s = scenario();
  t.after(() => s.db.close());
  s.seed();
  s.accepted();
  s.act("stock.adjust", desk, { area: "north", code: "part", amount: 1, reason: "入库" });
  s.book();
  s.setTime(slot + hour);
  assert.throws(() => s.act("visit.begin", tech, { visit: "v1" }), { code: "VISIT_TIME" });
  const row = deskQueue(s.db, desk, "visit-late", 1).items[0];
  assert.equal(row?.since, slot + hour);
  assert.equal(row?.detail[0], "v1");
});

test("施工需证据，完工被驳回后的旧确认不能生效", t => {
  const s = scenario();
  t.after(() => s.db.close());
  s.seed();
  s.arrival();
  assert.throws(() => s.act("evidence.record", tech, {
    visit: "v1", id: "early", lineId: "fit", kind: "after", sha256: digest, note: "尚无施工前照片",
  }), { code: "BEFORE_REQUIRED" });
  assert.throws(() => s.act("work.log", tech, {
    visit: "v1", lineId: "fit", quantity: 2, evidenceIds: [], outcome: "超报价项目",
  }), { code: "INPUT" });
  assert.throws(() => s.act("work.send", tech, { visit: "v1" }), { code: "NOT_FOUND" });
  const first = s.performed();
  s.act("work.object", owner, { visit: "v1", digest: first.digest, reason: "核对材料实际数量" });
  assert.throws(() => s.act("work.confirm", owner, { visit: "v1", digest: first.digest }), { code: "WORK_DIGEST" });
  s.act("work.log", tech, {
    visit: "v1", lineId: "part", quantity: 0, evidenceIds: [], outcome: "确认保留原阀",
  });
  const second = s.act("work.send", tech, { visit: "v1" }).value as { digest: string };
  assert.notEqual(first.digest, second.digest);
  const invoice = s.act("work.confirm", owner, { visit: "v1", digest: second.digest }).value as { originalCents: number };
  assert.equal(invoice.originalCents, 8200);
  const state = s.db.read().value;
  assert.equal(state.warehouse.holds.v1?.state, "consumed");
  assert.equal(state.warehouse.holds.v1?.items[0]?.used, 0);
  assert.equal(state.calendar.visits.v1?.finished?.by.id, owner.id);
  assert.equal(state.field.completion.v1?.length, 2);
  assert.deepEqual(reconcile(state), []);
});

test("售后或询价不会抹去完工时的原始凭据", t => {
  const s = scenario();
  t.after(() => s.db.close());
  s.billed();
  const dossier = finalDossier(s.db, "repair", owner);
  assert.equal(dossier.initialInvoice.originalCents, 11700);
  assert.equal(dossier.completion.evidence.length, 5);
  assert.equal(dossier.completion.accepted?.by.id, owner.id);
  assert.throws(() => orderDetail(s.db, "repair", outsider), { code: "OWNER" });
  assert.throws(() => finalDossier(s.db, "repair", tech), { code: "ROLE" });
  const view = orderDetail(s.db, "repair", tech);
  assert.equal(view.invoice, undefined);
  assert.equal(view.visits.length, 1);
  s.act("claim.open", owner, { id: "check", order: "repair", lineId: "part",
    kind: "charge", issue: "确认单价", sha256: digest });
  const updated = finalDossier(s.db, "repair", owner);
  assert.equal(updated.serviceDigest, dossier.serviceDigest);
  assert.equal(updated.aftercare[0]?.id, "check");
});
