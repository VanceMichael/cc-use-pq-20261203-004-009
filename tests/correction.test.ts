import test from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { scenario, desk, tech, reviewer, finance, start, slot, hour, day, digest } from "./scenario.js";
import type { Scenario } from "./scenario.js";
import type { Actor } from "../src/domain/shared.js";
import type { EvidenceKind } from "../src/field/evidence.js";
import type { Invoice } from "../src/settlement/invoice.js";
import { invoiceBalance } from "../src/settlement/invoice.js";
import type { Correction } from "../src/settlement/correction.js";
import { correctedOnReceipt } from "../src/settlement/correction.js";
import { withheldTotal } from "../src/aftercare/claims.js";
import { cashStatement, correctionStatement, orderDetail, orderJournal } from "../src/service/queries.js";
import { reconcile } from "../src/operations/reconcile.js";
import { repairServer } from "../src/http/server.js";
import { Ledger } from "../src/persistence/database.js";
import { handlers } from "../src/service/actions.js";

const customerA: Actor = { id: "customer-a", role: "customer" };
const customerB: Actor = { id: "customer-b", role: "customer" };
const customerC: Actor = { id: "customer-c", role: "customer" };
const financeTwo: Actor = { id: "finance-b", role: "finance" };

const D1 = start + 10 * day;
const D2 = D1 + day;
const D3 = D2 + day;

interface BillSpec {
  id: string;
  customer: Actor;
  window?: [number, number];
}

/** 按标准价目（人工 7700 + 阀门 3500 + 上门 500 = 11700）走完报价到出账。 */
function bill(s: Scenario, spec: BillSpec): Invoice {
  const { id, customer } = spec;
  const ws = spec.window?.[0] ?? slot;
  const we = spec.window?.[1] ?? slot + hour;
  s.act("order.open", customer, {
    id, customer: customer.id, asset: "tap", category: "pipe", issue: "水龙头持续渗水",
    location: { area: "north", site: "合成小区一号楼", accessNote: "到门口后联系住户" },
  });
  const quote = s.act("quote.issue", desk, {
    order: id, id: "q-" + id, validUntil: start + 30 * day,
    selections: [
      { code: "fit", scope: "厨房", quantity: 1 },
      { code: "part", scope: "厨房", quantity: 1 },
      { code: "trip", scope: "楼栋入口", quantity: 1 },
    ],
  }).value as { id: string; digest: string };
  s.act("quote.confirm", customer, { order: id, quote: quote.id, digest: quote.digest });
  s.act("visit.schedule", desk, { order: id, id: "v-" + id, shift: "s1", start: ws, end: we });
  s.setTime(ws + 60_000);
  s.act("visit.begin", tech, { visit: "v-" + id });
  const evidence = (lineId: string, kind: EvidenceKind): string => {
    const evidenceId = `${id}-${lineId}-${kind}`;
    s.act("evidence.record", tech, {
      visit: "v-" + id, lineId, kind, id: evidenceId, sha256: digest, note: "现场登记凭证",
    });
    return evidenceId;
  };
  const fitEvidence = [evidence("fit", "before"), evidence("fit", "after")];
  const partEvidence = [
    evidence("part", "before"), evidence("part", "after"), evidence("part", "serial"),
  ];
  s.act("work.log", tech, { visit: "v-" + id, lineId: "fit", quantity: 1, evidenceIds: fitEvidence, outcome: "已止漏" });
  s.act("work.log", tech, { visit: "v-" + id, lineId: "part", quantity: 1, evidenceIds: partEvidence, outcome: "已安装适配阀门" });
  s.act("work.log", tech, { visit: "v-" + id, lineId: "trip", quantity: 1, evidenceIds: [], outcome: "已上门" });
  const sent = s.act("work.send", tech, { visit: "v-" + id }).value as { digest: string };
  return s.act("work.confirm", customer, { visit: "v-" + id, digest: sent.digest }).value as Invoice;
}

/** 一张来源单 oa（客户 A）与一张目标单 ob（客户 B），均为 11700 分。 */
function twoOrders() {
  const s = scenario();
  s.seed();
  s.act("stock.adjust", desk, { area: "north", code: "part", amount: 6, reason: "库存盘点入库" });
  const source = bill(s, { id: "oa", customer: customerA, window: [slot, slot + hour] });
  const target = bill(s, { id: "ob", customer: customerB, window: [slot + hour, slot + 2 * hour] });
  return { s, source, target };
}

test("全额串单更正：原凭单与已出日报原样保留，双方可见，合计实收不增", t => {
  const { s } = twoOrders();
  t.after(() => s.db.close());

  s.setTime(D1);
  s.act("payment.record", finance, { invoice: "oa", id: "recv-mis-1", cents: 11700, channel: "bank" });
  const oldReport = cashStatement(s.db, D1, D1 + day, finance);
  assert.equal(oldReport.totals.paid, 11700);
  const originalPayment = s.db.read().value.invoices.oa!.payments[0]!;
  const originalSnapshot = { ...originalPayment };
  const revisionBefore = s.db.read().revision;

  s.setTime(D2);
  const receipt = s.act("correction.transfer", finance, {
    id: "corr-1", source: "oa", target: "ob", receipt: "recv-mis-1", cents: 11700,
    reason: "同楼串单：客户B的转账误登记在客户A工单",
  });
  const corr = receipt.value as Correction;
  assert.equal(receipt.replayed, false);
  assert.equal(corr.cents, 11700);
  assert.equal(corr.requestedCents, 11700);
  assert.equal(corr.deferredCents, 0);
  assert.equal(corr.limits.binding, "requested");
  assert.equal(corr.stamp.at, D2);

  const state = s.db.read().value;
  const sourceInvoice = state.invoices.oa!;
  const targetInvoice = state.invoices.ob!;
  // 原始收款凭单逐字段保留，且仍是来源账单上唯一的收款记录。
  assert.deepEqual(sourceInvoice.payments[0], originalSnapshot);
  assert.equal(sourceInvoice.payments.length, 1);
  assert.equal(sourceInvoice.payments[0]!.id, "recv-mis-1");
  assert.equal(sourceInvoice.payments[0]!.stamp.at, D1);
  // 目标账单没有新增收款凭单——更正不是顾客又付一次钱。
  assert.equal(targetInvoice.payments.length, 0);
  assert.equal(sourceInvoice.corrections.length, 1);
  assert.equal(targetInvoice.corrections.length, 1);
  assert.deepEqual(sourceInvoice.corrections[0]!.direction, "out");
  assert.deepEqual(targetInvoice.corrections[0]!.direction, "in");
  assert.equal(targetInvoice.corrections[0]!.receiptId, "recv-mis-1");
  assert.equal(targetInvoice.corrections[0]!.counterpartInvoice, "oa");
  assert.equal(sourceInvoice.corrections[0]!.counterpartInvoice, "ob");

  // 更正后双方余额：来源归属现金清零但账单义务仍在；目标全额归属并结清。
  const sourceBalance = invoiceBalance(sourceInvoice);
  const targetBalance = invoiceBalance(targetInvoice, withheldTotal(state.claims, targetInvoice));
  assert.equal(sourceBalance.cash, 0);
  assert.equal(sourceBalance.due, 11700);
  assert.equal(sourceBalance.collectible, 11700);
  assert.equal(targetBalance.cash, 11700);
  assert.equal(targetBalance.due, 0);
  assert.equal(targetBalance.collectible, 0);
  // 原始收款口径的合计实收没有增加；两张账单校正后的归属现金合计仍等于原收款。
  const totalVoucherPaid = Object.values(state.invoices)
    .reduce((sum, invoice) => sum + invoice.payments.reduce((n, p) => n + p.cents, 0), 0);
  assert.equal(totalVoucherPaid, 11700);
  assert.equal(sourceBalance.cash + targetBalance.cash, 11700);

  // 已发出的 D1 日报可原样回查：金额不变，且不含更正腿。
  const oldAgain = cashStatement(s.db, D1, D1 + day, finance);
  assert.deepEqual(oldAgain.totals, oldReport.totals);
  const oldSourceRow = oldAgain.rows.find(row => row.invoice === "oa")!;
  assert.equal(oldSourceRow.paid, 11700);
  assert.equal(oldSourceRow.correctionOut, 0);
  assert.equal(oldSourceRow.correctionIn, 0);

  // 更正发生的 D2 期间：更正腿双向等额、净额为零，期间没有新的实收凭单。
  const correctionPeriod = cashStatement(s.db, D2, D2 + day, finance);
  assert.equal(correctionPeriod.totals.paid, 0);
  assert.equal(correctionPeriod.totals.correctionIn, 11700);
  assert.equal(correctionPeriod.totals.correctionOut, 11700);
  assert.equal(correctionPeriod.totals.correctionNet, 0);
  assert.ok(correctionPeriod.rows.some(row => row.invoice === "oa" && row.correctionOut === 11700));
  assert.ok(correctionPeriod.rows.some(row => row.invoice === "ob" && row.correctionIn === 11700));

  // 财务按更正期间追到旧凭单、划转金额与目标已出账单。
  const correctionReport = correctionStatement(s.db, D2, D2 + day, finance);
  assert.equal(correctionReport.totals.count, 1);
  assert.equal(correctionReport.totals.movedCents, 11700);
  const row = correctionReport.rows[0]!;
  assert.equal(row.id, "corr-1");
  assert.equal(row.sourceInvoice, "oa");
  assert.equal(row.sourceOrder, "oa");
  assert.equal(row.targetInvoice, "ob");
  assert.equal(row.targetOrder, "ob");
  assert.equal(row.sourceReceipt, "recv-mis-1");
  assert.equal(row.cents, 11700);

  // 两位客户各自的工单视图都能看到凭单与余额变化，且不能互看。
  const viewA = orderDetail(s.db, "oa", customerA);
  const viewB = orderDetail(s.db, "ob", customerB);
  assert.equal((viewA.invoice as Invoice).corrections[0]!.direction, "out");
  assert.equal(viewA.balance?.due, 11700);
  assert.equal((viewB.invoice as Invoice).corrections[0]!.direction, "in");
  assert.equal(viewB.balance?.due, 0);
  assert.throws(() => orderDetail(s.db, "ob", customerA), { code: "OWNER" });
  assert.throws(() => orderDetail(s.db, "oa", customerB), { code: "OWNER" });

  // 来源工单审计流里留有更正动作；对账无异常。
  const journal = orderJournal(s.db, "oa", 0, 50, finance);
  assert.ok(journal.some(item => item.kind === "correction.transfer" && item.revision > revisionBefore));
  // 原凭单号仍全局只许用一次：柜台无法把同一凭单直接重记到目标单。
  assert.throws(() => s.act("payment.record", finance, {
    invoice: "ob", id: "recv-mis-1", cents: 11700, channel: "bank",
  }), { code: "RECEIPT_EXISTS" });
  assert.deepEqual(reconcile(s.db.read().value), []);
});

test("来源账单已发生退款时，更正只能划转退款后仍在的资金", t => {
  const { s } = twoOrders();
  t.after(() => s.db.close());

  s.setTime(D1);
  s.act("payment.record", finance, { invoice: "oa", id: "recv-ref", cents: 11700, channel: "bank" });
  // 原工单按旧余额处理过一笔收费异议冲减与实际退款 1100。
  s.act("claim.open", customerA, {
    order: "oa", id: "claim-a", lineId: "part", kind: "charge",
    issue: "材料议价", sha256: digest,
  });
  s.act("claim.assess", reviewer, { claim: "claim-a", remedy: "refund", cents: 1100, note: "异议部分成立" });
  s.act("claim.resolve", reviewer, { claim: "claim-a", note: "登记冲减" });
  s.act("refund.record", finance, { invoice: "oa", id: "ref-a", cents: 1100 });
  assert.equal(invoiceBalance(s.db.read().value.invoices.oa!).refunded, 1100);
  assert.equal(invoiceBalance(s.db.read().value.invoices.oa!).cash, 10600);

  s.setTime(D2);
  const receipt = s.act("correction.transfer", finance, {
    id: "corr-ref", source: "oa", target: "ob", receipt: "recv-ref", cents: 11700,
    reason: "发现串单，办理更正",
  });
  const corr = receipt.value as Correction;
  // 已实际退掉的 1100 不能搬走：实际只划转 10600，1100 记为留源/受限。
  assert.equal(corr.cents, 10600);
  assert.equal(corr.deferredCents, 1100);
  assert.equal(corr.limits.sourceCash, 10600);
  assert.equal(corr.limits.binding, "source");

  const state = s.db.read().value;
  assert.equal(invoiceBalance(state.invoices.oa!).cash, 0);
  assert.equal(invoiceBalance(state.invoices.ob!).cash, 10600);
  assert.equal(state.invoices.oa!.refunds[0]!.id, "ref-a");
  // 凭单口径虽还剩 1100 可更正额度，但来源已无净现金，后续更正必须被拒。
  assert.throws(() => s.act("correction.transfer", finance, {
    id: "corr-ref-2", source: "oa", target: "ob", receipt: "recv-ref", cents: 1100,
    reason: "试图补转已退部分",
  }), { code: "CORRECTION_SOURCE_EMPTY" });
  assert.deepEqual(reconcile(s.db.read().value), []);

  const report = correctionStatement(s.db, D2, D2 + day, finance);
  assert.equal(report.rows[0]!.cents, 10600);
  assert.equal(report.rows[0]!.deferredCents, 1100);
});

test("目标有收费异议时按当前可收范围转入，超出留源；冲减与转入影响可区分并可后续补转", t => {
  const { s } = twoOrders();
  t.after(() => s.db.close());

  s.setTime(D1);
  s.act("payment.record", finance, { invoice: "oa", id: "recv-dispute", cents: 11700, channel: "bank" });
  // 目标账单材料项有未结收费异议，暂缓金额为该明细净额 3500。
  s.act("claim.open", customerB, {
    order: "ob", id: "claim-b", lineId: "part", kind: "charge",
    issue: "材料收费异议", sha256: digest,
  });
  assert.equal(withheldTotal(s.db.read().value.claims, s.db.read().value.invoices.ob!), 3500);

  s.setTime(D2);
  const first = s.act("correction.transfer", finance, {
    id: "corr-d1", source: "oa", target: "ob", receipt: "recv-dispute", cents: 11700,
    reason: "串单更正，目标存在收费异议",
  });
  const c1 = first.value as Correction;
  // 当前可收范围 = 11700 - 异议暂缓 3500 = 8200；只转入 8200，3500 留在来源。
  assert.equal(c1.cents, 8200);
  assert.equal(c1.deferredCents, 3500);
  assert.equal(c1.limits.targetCollectible, 8200);
  assert.equal(c1.limits.binding, "target");
  // 更正前目标没有已认定冲减：3500 的余额缺口完全来自未结异议暂缓。
  assert.equal(c1.targetBefore.credits, 0);
  assert.equal(c1.targetBefore.withheld, 3500);
  assert.equal(c1.targetBefore.collectible, 8200);

  const afterFirst = s.db.read().value;
  const targetAfterFirst = afterFirst.invoices.ob!;
  const targetBalanceFirst = invoiceBalance(targetAfterFirst, withheldTotal(afterFirst.claims, targetAfterFirst));
  assert.equal(targetBalanceFirst.cash, 8200);
  assert.equal(targetBalanceFirst.due, 3500);
  assert.equal(targetBalanceFirst.withheld, 3500);
  assert.equal(targetBalanceFirst.collectible, 0);
  // 本次转入本身没有造成目标超额（refundable 仍为 0）。
  assert.equal(targetBalanceFirst.refundable, 0);
  assert.equal(invoiceBalance(afterFirst.invoices.oa!).cash, 3500);
  assert.equal(correctedOnReceipt(afterFirst.corrections, "oa", "recv-dispute"), 8200);

  // 审核员部分认定：材料冲减 1500 并结案——这是“已有认定的冲减”，不是转入造成的。
  s.setTime(D3);
  s.act("claim.assess", reviewer, { claim: "claim-b", remedy: "refund", cents: 1500, note: "异议部分成立" });
  s.act("claim.resolve", reviewer, { claim: "claim-b", note: "登记 1500 冲减" });
  const afterCredit = s.db.read().value;
  assert.equal(withheldTotal(afterCredit.claims, afterCredit.invoices.ob!), 0);
  const targetBalanceAfterCredit = invoiceBalance(afterCredit.invoices.ob!);
  assert.equal(targetBalanceAfterCredit.credits, 1500);
  assert.equal(targetBalanceAfterCredit.net, 10200);
  assert.equal(targetBalanceAfterCredit.cash, 8200);
  assert.equal(targetBalanceAfterCredit.collectible, 2000);

  // 财务对留源的 3500 发起第二次更正：当前可收只剩 2000，差额 1500 由已认定冲减解释。
  const second = s.act("correction.transfer", finance, {
    id: "corr-d2", source: "oa", target: "ob", receipt: "recv-dispute", cents: 3500,
    reason: "异议部分结案后补转可收部分",
  });
  const c2 = second.value as Correction;
  assert.equal(c2.cents, 2000);
  assert.equal(c2.deferredCents, 1500);
  assert.equal(c2.limits.binding, "target");
  assert.equal(c2.targetBefore.credits, 1500);
  assert.equal(c2.targetBefore.collectible, 2000);

  const finalState = s.db.read().value;
  const targetFinal = invoiceBalance(finalState.invoices.ob!);
  assert.equal(targetFinal.cash, 10200);
  assert.equal(targetFinal.net, 10200);
  assert.equal(targetFinal.due, 0);
  assert.equal(targetFinal.refundable, 0);
  const sourceFinal = invoiceBalance(finalState.invoices.oa!);
  assert.equal(sourceFinal.cash, 1500);
  assert.equal(correctedOnReceipt(finalState.corrections, "oa", "recv-dispute"), 10200);

  // 两期报告各自只含本期更正，对账保持干净。
  assert.deepEqual(correctionStatement(s.db, D2, D2 + day, finance).rows.map(x => x.id), ["corr-d1"]);
  assert.deepEqual(correctionStatement(s.db, D3, D3 + day, finance).rows.map(x => x.id), ["corr-d2"]);
  assert.deepEqual(reconcile(s.db.read().value), []);
});

test("同一凭单被两人重复登记时按实际剩余可更正资金拦截，不同凭单互不牵连", t => {
  const s = scenario();
  t.after(() => s.db.close());
  s.seed();
  s.act("stock.adjust", desk, { area: "north", code: "part", amount: 6, reason: "入库" });
  bill(s, { id: "oa", customer: customerA, window: [slot, slot + hour] });
  bill(s, { id: "ob", customer: customerB, window: [slot + hour, slot + 2 * hour] });
  bill(s, { id: "oc", customer: customerC, window: [slot + 2 * hour, slot + 3 * hour] });

  s.setTime(D1);
  // 来源账单上登了两笔不同凭单（同楼两笔串款），合计恰好等于来源账单 11700。
  s.act("payment.record", finance, { invoice: "oa", id: "recv-one", cents: 6000, channel: "bank" });
  s.act("payment.record", finance, { invoice: "oa", id: "recv-two", cents: 5700, channel: "counter" });

  s.setTime(D2);
  const first = s.act("correction.transfer", finance, {
    id: "corr-one", source: "oa", target: "ob", receipt: "recv-one", cents: 6000, reason: "更正第一笔",
  }, { token: "tok-c1" });
  assert.equal((first.value as Correction).cents, 6000);

  // 另一位财务用不同操作者、不同请求编号对同一凭单再登记全额。
  assert.throws(() => s.act("correction.transfer", financeTwo, {
    id: "corr-dup", source: "oa", target: "ob", receipt: "recv-one", cents: 6000, reason: "重复登记同一凭单",
  }, { token: "tok-cdup" }), { code: "CORRECTION_EXHAUSTED" });

  // 同一来源账单上的另一凭单仍可更正——判断依据是凭单级剩余，而非总账余额。
  const second = s.act("correction.transfer", financeTwo, {
    id: "corr-two", source: "oa", target: "oc", receipt: "recv-two", cents: 5700, reason: "更正第二笔",
  }, { token: "tok-c2" });
  assert.equal((second.value as Correction).cents, 5700);

  const state = s.db.read().value;
  assert.equal(Object.keys(state.corrections).length, 2);
  assert.equal(correctedOnReceipt(state.corrections, "oa", "recv-one"), 6000);
  assert.equal(correctedOnReceipt(state.corrections, "oa", "recv-two"), 5700);
  assert.equal(state.invoices.oa!.corrections.length, 2);
  assert.deepEqual(reconcile(state), []);

  // 同一操作者同一 token 与输入重试：读回原回执，不产生第二条腿。
  const replay = s.act("correction.transfer", finance, {
    id: "corr-one", source: "oa", target: "ob", receipt: "recv-one", cents: 6000, reason: "更正第一笔",
  }, { token: "tok-c1" });
  assert.equal(replay.replayed, true);
  assert.equal(replay.revision, first.revision);
  assert.equal(s.db.read().value.invoices.oa!.corrections.length, 2);
  assert.throws(() => s.act("correction.transfer", finance, {
    id: "corr-one", source: "oa", target: "ob", receipt: "recv-one", cents: 6001, reason: "改了输入",
  }, { token: "tok-c1" }), { code: "TOKEN_REUSED" });
});

test("两个数据库连接对同一凭单竞争更正时，后提交方按剩余资金失败且不留痕迹", t => {
  const dir = mkdtempSync(join(tmpdir(), "repair-correction-"));
  const file = join(dir, "repair.sqlite");
  const s = scenario(file);
  s.seed();
  s.act("stock.adjust", desk, { area: "north", code: "part", amount: 4, reason: "入库" });
  bill(s, { id: "oa", customer: customerA });
  bill(s, { id: "ob", customer: customerB, window: [slot + hour, slot + 2 * hour] });
  s.setTime(D1);
  s.act("payment.record", finance, { invoice: "oa", id: "recv-race", cents: 11700, channel: "bank" });
  s.setTime(D2);

  const peer = new Ledger(file, () => s.db.now());
  t.after(() => {
    peer.close();
    s.db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const inputA = { id: "corr-race-a", source: "oa", target: "ob", receipt: "recv-race", cents: 11700, reason: "财务甲登记" };
  const actionA = { actor: finance, token: "race-a", kind: "correction.transfer", input: inputA };
  const resultA = s.db.transact(actionA, (state, at) =>
    handlers["correction.transfer"](state, inputA, { at, by: finance }));
  assert.equal(resultA.replayed, false);
  assert.equal((resultA.value as Correction).cents, 11700);

  const inputB = { id: "corr-race-b", source: "oa", target: "ob", receipt: "recv-race", cents: 11700, reason: "财务乙同时登记" };
  const actionB = { actor: financeTwo, token: "race-b", kind: "correction.transfer", input: inputB };
  assert.throws(() => peer.transact(actionB, (state, at) =>
    handlers["correction.transfer"](state, inputB, { at, by: financeTwo })),
  { code: "CORRECTION_EXHAUSTED" });

  const state = s.db.read().value;
  assert.deepEqual(Object.keys(state.corrections), ["corr-race-a"]);
  assert.equal(state.corrections["corr-race-a"]!.cents, 11700);
  assert.deepEqual(reconcile(state), []);
});

test("更正动作的角色、单号与账单校验", t => {
  const { s } = twoOrders();
  t.after(() => s.db.close());
  s.setTime(D1);
  s.act("payment.record", finance, { invoice: "oa", id: "r1", cents: 11700, channel: "counter" });

  assert.throws(() => s.act("correction.transfer", desk, {
    id: "c-role", source: "oa", target: "ob", receipt: "r1", cents: 100, reason: "网点不能办财务更正",
  }), { code: "ROLE" });
  assert.throws(() => s.act("correction.transfer", customerA, {
    id: "c-cust", source: "oa", target: "ob", receipt: "r1", cents: 100, reason: "客户不能办理",
  }), { code: "ROLE" });
  assert.throws(() => s.act("correction.transfer", finance, {
    id: "c-same", source: "oa", target: "oa", receipt: "r1", cents: 100, reason: "同单划转",
  }), { code: "CORRECTION_SAME" });
  assert.throws(() => s.act("correction.transfer", finance, {
    id: "c-missing", source: "oa", target: "ox", receipt: "r1", cents: 100, reason: "目标不存在",
  }), { code: "NOT_FOUND" });
  assert.throws(() => s.act("correction.transfer", finance, {
    id: "c-receipt", source: "oa", target: "ob", receipt: "not-a-voucher", cents: 100, reason: "凭单不存在",
  }), { code: "CORRECTION_RECEIPT" });

  s.act("correction.transfer", finance, {
    id: "c1", source: "oa", target: "ob", receipt: "r1", cents: 100, reason: "部分更正",
  });
  assert.throws(() => s.act("correction.transfer", finance, {
    id: "c1", source: "oa", target: "ob", receipt: "r1", cents: 1, reason: "更正单号重复",
  }), { code: "CORRECTION_EXISTS" });
  // 小额部分更正后，凭单剩余资金仍可继续办理。
  const next = s.act("correction.record", financeTwo, {
    id: "c2", source: "oa", target: "ob", receipt: "r1", cents: 100, reason: "再次部分更正",
  });
  assert.equal((next.value as Correction).cents, 100);
  // 其他动作名与全套别名字段也归一到同一办理。
  const aliased = s.act("receipt.transfer", financeTwo, {
    correctionNo: "c3", fromInvoice: "oa", toInvoice: "ob", paymentId: "r1",
    sum: 50, memo: "使用别名字段办理",
  });
  const aliasedCorrection = aliased.value as Correction;
  assert.equal(aliasedCorrection.id, "c3");
  assert.equal(aliasedCorrection.cents, 50);
  assert.equal(aliasedCorrection.sourceReceipt, "r1");
  assert.deepEqual(reconcile(s.db.read().value), []);
});

test("HTTP 端到端：更正动作、别名入参、期间报告与客户隔离", async t => {
  const s = scenario();
  s.seed();
  s.act("stock.adjust", desk, { area: "north", code: "part", amount: 4, reason: "入库" });
  bill(s, { id: "oa", customer: customerA });
  bill(s, { id: "ob", customer: customerB, window: [slot + hour, slot + 2 * hour] });
  s.setTime(D1);
  s.act("payment.record", finance, { invoice: "oa", id: "recv-http", cents: 11700, channel: "bank" });
  s.setTime(D2);

  const server = repairServer(s.db);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    s.db.close();
  });
  const root = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const headers = (actor: Actor) => ({
    "x-repair-actor": actor.id, "x-repair-role": actor.role, "content-type": "application/json",
  });
  const postAction = async (body: unknown, actor: Actor) => {
    const response = await fetch(root + "/actions", {
      method: "POST", headers: headers(actor), body: JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() as { code?: string; value?: Correction } };
  };

  // 客户身份办理被拒（403），且不产生更正。
  const forbidden = await postAction({
    kind: "correction.transfer", token: "http-c1",
    input: { id: "corr-http", source: "oa", target: "ob", receipt: "recv-http", cents: 11700, reason: "x" },
  }, customerA);
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.data.code, "ROLE");

  // 兼容动作名 correction.record 与别名字段（sourceInvoice/receiptId/amount/note）。
  const ok = await postAction({
    kind: "correction.record", token: "http-c2",
    input: {
      id: "corr-http", sourceInvoice: "oa", targetInvoice: "ob",
      receiptId: "recv-http", amount: 11700, note: "HTTP 串单更正",
    },
  }, finance);
  assert.equal(ok.status, 201, JSON.stringify(ok.data));
  assert.equal(ok.data.value?.cents, 11700);
  assert.equal(ok.data.value?.sourceReceipt, "recv-http");

  // 严格输入形状仍拒绝未知字段。
  const bad = await postAction({
    kind: "correction.transfer", token: "http-c3",
    input: { id: "corr-bad", source: "oa", target: "ob", receipt: "recv-http", cents: 1, reason: "x", rogue: true },
  }, finance);
  assert.equal(bad.status, 400);
  assert.equal(bad.data.code, "INPUT");

  // 财务按新一期查询更正台账。
  const reportResponse = await fetch(root + `/reports/corrections?start=${D2}&end=${D2 + day}`, {
    headers: { "x-repair-actor": finance.id, "x-repair-role": finance.role },
  });
  assert.equal(reportResponse.status, 200);
  const report = await reportResponse.json() as { rows: Correction[] };
  assert.equal(report.rows.length, 1);
  assert.equal(report.rows[0]!.id, "corr-http");
  assert.equal(report.rows[0]!.targetInvoice, "ob");

  // 客户无权访问财务更正报告。
  const reportForbidden = await fetch(root + `/reports/corrections?start=${D2}&end=${D2 + day}`, {
    headers: { "x-repair-actor": customerB.id, "x-repair-role": customerB.role },
  });
  assert.equal(reportForbidden.status, 403);

  // 目标客户工单视图看到转入腿与结清余额；来源客户看到转出腿。
  const targetView = await (await fetch(root + "/orders/ob", {
    headers: { "x-repair-actor": customerB.id, "x-repair-role": customerB.role },
  })).json() as { invoice: Invoice; balance: { due: number } };
  assert.equal(targetView.invoice.corrections[0]!.direction, "in");
  assert.equal(targetView.balance.due, 0);
  const sourceView = await (await fetch(root + "/orders/oa/corrections", {
    headers: { "x-repair-actor": customerA.id, "x-repair-role": customerA.role },
  })).json() as { corrections: Invoice["corrections"] };
  assert.equal(sourceView.corrections[0]!.direction, "out");

  // 跨客户读取被拒。
  const cross = await fetch(root + "/orders/ob", {
    headers: { "x-repair-actor": customerA.id, "x-repair-role": customerA.role },
  });
  assert.equal(cross.status, 403);

  // 旧日结报表经 HTTP 回查仍与银行口径一致。
  const oldCash = await (await fetch(root + `/reports/cash?start=${D1}&end=${D1 + day}`, {
    headers: { "x-repair-actor": finance.id, "x-repair-role": finance.role },
  })).json() as { totals: { paid: number; correctionOut: number } };
  assert.equal(oldCash.totals.paid, 11700);
  assert.equal(oldCash.totals.correctionOut, 0);
});

test("目标余额超出已由认定冲减造成、当前可收为零时，更正不得强行转入", t => {
  const { s } = twoOrders();
  t.after(() => s.db.close());

  s.setTime(D1);
  // 目标客户原本已全额付款，之后审核认定材料冲减 2000 并结案——超额由冲减造成。
  s.act("payment.record", finance, { invoice: "ob", id: "ob-own-paid", cents: 11700, channel: "bank" });
  s.act("claim.open", customerB, {
    order: "ob", id: "claim-b-credit", lineId: "part", kind: "charge",
    issue: "材料应减收", sha256: digest,
  });
  s.act("claim.assess", reviewer, { claim: "claim-b-credit", remedy: "refund", cents: 2000, note: "认定冲减" });
  s.act("claim.resolve", reviewer, { claim: "claim-b-credit", note: "结案" });
  const targetBefore = invoiceBalance(s.db.read().value.invoices.ob!);
  assert.equal(targetBefore.credits, 2000);
  assert.equal(targetBefore.net, 9700);
  assert.equal(targetBefore.cash, 11700);
  assert.equal(targetBefore.refundable, 2000);
  assert.equal(targetBefore.collectible, 0);

  // 来源单上的串款旧收款。
  s.act("payment.record", finance, { invoice: "oa", id: "recv-to-overpaid", cents: 11700, channel: "bank" });

  s.setTime(D2);
  assert.throws(() => s.act("correction.transfer", finance, {
    id: "corr-blocked", source: "oa", target: "ob", receipt: "recv-to-overpaid", cents: 11700,
    reason: "试图转入已因冲减超额的目标",
  }), { code: "CORRECTION_TARGET_RANGE" });

  const state = s.db.read().value;
  assert.equal(Object.keys(state.corrections).length, 0);
  assert.equal(state.invoices.oa!.corrections.length, 0);
  assert.equal(state.invoices.ob!.corrections.length, 0);
  // 旧收款与目标原有收款都原样保留，对账无异常。
  assert.equal(state.invoices.oa!.payments[0]!.id, "recv-to-overpaid");
  assert.equal(state.invoices.ob!.payments[0]!.id, "ob-own-paid");
  assert.deepEqual(reconcile(state), []);
});
