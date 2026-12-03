import test from "node:test";
import { strict as assert } from "node:assert";
import { invoiceBalance } from "../src/settlement/invoice.js";
import { cashStatement } from "../src/service/queries.js";
import { reconcile } from "../src/operations/reconcile.js";
import { scenario, owner, reviewer, finance, desk, start, slot, day, digest } from "./scenario.js";

test("部分争议暂缓收款，结案后只释放真实余额", t => {
  const s = scenario();
  t.after(() => s.db.close());
  const invoice = s.billed();
  assert.equal(invoice.originalCents, 11700);
  s.act("claim.open", owner, { order: "repair", id: "c1", lineId: "part",
    kind: "charge", issue: "复核材料价", sha256: digest });
  assert.throws(() => s.act("payment.record", finance, {
    invoice: invoice.id, cents: 8201, channel: "counter", id: "p1",
  }), { code: "PAYMENT_LIMIT" });
  s.act("payment.record", finance, { invoice: invoice.id, cents: 8200, channel: "counter", id: "p1" });
  s.act("claim.assess", reviewer, { claim: "c1", cents: 1500, remedy: "refund", note: "异议部分成立" });
  assert.throws(() => s.act("payment.record", finance, {
    invoice: invoice.id, cents: 1, channel: "counter", id: "p2",
  }), { code: "PAYMENT_LIMIT" });
  s.act("claim.resolve", reviewer, { claim: "c1", note: "材料应减收" });
  s.act("payment.record", finance, { invoice: invoice.id, cents: 2000, channel: "bank", id: "p2" });
  assert.deepEqual(invoiceBalance(s.db.read().value.invoices.repair!), {
    net: 10200, paid: 10200,
    refunded: 0, cash: 10200, due: 0, credits: 1500, refundable: 0, collectible: 0, withheld: 0,
  });
});

test("已全额付款产生的冲减才转为应退，重复凭单拒绝", t => {
  const s = scenario();
  t.after(() => s.db.close());
  const invoice = s.billed();
  s.act("payment.record", finance, { invoice: invoice.id, cents: 11700, channel: "bank", id: "paid" });
  s.act("claim.open", owner, { order: "repair", id: "review1", lineId: "part",
    kind: "charge", issue: "材料议价", sha256: digest });
  assert.throws(() => s.act("claim.assess", reviewer, {
    claim: "review1", cents: 3501, remedy: "refund", note: "超过材料金额",
  }), { code: "INPUT" });
  s.act("claim.assess", reviewer, { claim: "review1", cents: 1100, remedy: "refund", note: "退回差额" });
  assert.throws(() => s.act("refund.record", finance, { invoice: invoice.id, cents: 1, id: "early" }),
    { code: "REFUND_LIMIT" });
  s.act("claim.resolve", reviewer, { claim: "review1", note: "已核实价格承诺" });
  assert.throws(() => s.act("refund.record", finance, { invoice: invoice.id, cents: 1, id: "paid" }),
    { code: "RECEIPT_EXISTS" });
  s.act("refund.record", finance, { invoice: invoice.id, cents: 600, id: "back" });
  assert.throws(() => s.act("refund.record", finance, { invoice: invoice.id, cents: 501, id: "other" }),
    { code: "REFUND_LIMIT" });
  const state = s.db.read().value;
  const current = state.invoices.repair!;
  assert.equal(invoiceBalance(current).refundable, 500);
  assert.deepEqual(reconcile(state), []);
  current.credits[0]!.disputeId = "missing";
  const findings = reconcile(state);
  assert.ok(findings.some(finding => finding.code === "CREDIT_CAUSE"));
  assert.equal(s.db.read().value.invoices.repair!.credits[0]?.disputeId, "review1");
});

test("保证期以完工后原账单条目为准，边界时刻不可登记", t => {
  const s = scenario();
  t.after(() => s.db.close());
  const invoice = s.billed();
  const billedAt = invoice.billed.at;
  s.setTime(billedAt + 30 * day);
  assert.throws(() => s.act("claim.open", owner, { order: "repair", id: "labor",
    lineId: "fit", kind: "warranty", issue: "复发", sha256: digest }), { code: "WARRANTY_ENDED" });
  const entry = s.act("claim.open", owner, { order: "repair", id: "valve",
    lineId: "part", kind: "warranty", issue: "阀体裂缝", sha256: digest }).value as { coveredUntil: number };
  assert.equal(entry.coveredUntil, billedAt + 90 * day);
  assert.throws(() => s.act("claim.open", owner, { order: "repair", id: "overlap",
    lineId: "part", kind: "charge", issue: "同一明细另发申请", sha256: digest }), { code: "CLAIM_ACTIVE" });
  s.act("claim.note", owner, { claim: "valve", note: "位置靠近软管接口", sha256: digest });
  assert.throws(() => s.act("claim.resolve", reviewer, { claim: "valve", note: "提前结案" }),
    { code: "CLAIM_STAGE" });
  s.act("claim.assess", reviewer, { claim: "valve", cents: 0, remedy: "revisit", note: "建议上门复查" });
  s.act("claim.resolve", reviewer, { claim: "valve", note: "已将复查建议告知住户" });
  assert.equal(s.db.read().value.claims.valve?.messages.length, 1);
});

test("跨日冲减与现金退回按各自发生期汇总", t => {
  const s = scenario();
  t.after(() => s.db.close());
  const invoice = s.billed();
  s.act("payment.record", finance, { invoice: invoice.id, cents: 11700, channel: "bank", id: "income" });
  s.setTime(start + day);
  s.act("claim.open", owner, { order: "repair", id: "case", lineId: "part",
    kind: "charge", issue: "已付材料另有折扣", sha256: digest });
  s.act("claim.assess", reviewer, { claim: "case", cents: 1000, remedy: "refund", note: "同意差价" });
  s.act("claim.resolve", reviewer, { claim: "case", note: "登记冲减" });
  s.setTime(start + 2 * day);
  s.act("refund.record", finance, { invoice: invoice.id, cents: 1000, id: "ref" });
  const windows = [0, 1, 2].map(n => cashStatement(s.db, start + n * day, start + (n + 1) * day, finance));
  assert.deepEqual(windows.map(x => x.totals.cash), [11700, 0, -1000]);
  assert.deepEqual(windows.map(x => x.totals.credits), [0, 1000, 0]);
  assert.deepEqual(windows.map(x => x.totals.billed), [11700, 0, 0]);
  assert.throws(() => cashStatement(s.db, slot, slot + day, desk), { code: "ROLE" });
});
