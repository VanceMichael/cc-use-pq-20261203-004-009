import test from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { repairServer } from "../src/http/server.js";
import { demo } from "../src/demo.js";
import { Ledger } from "../src/persistence/database.js";
import { handlers } from "../src/service/actions.js";
import { scenario, desk, owner, outsider, slot, hour, start } from "./scenario.js";

test("重放恢复原回执，即使版本推进仍安全", t => {
  const s = scenario();
  t.after(() => s.db.close());
  const input = { id: "rep", customer: owner.id, asset: "sink", category: "pipe", issue: "往下滴水",
    location: { area: "north", site: "合成楼", accessNote: "联系住户" } };
  const first = s.act("order.open", owner, input, { token: "initial", expected: 0 });
  s.act("order.cancel", owner, { order: "rep", reason: "住户取消" });
  const replayed = s.act("order.open", owner, input, { token: "initial", expected: 0 });
  assert.equal(replayed.replayed, true);
  assert.equal(replayed.revision, first.revision);
  assert.deepEqual(first.value, replayed.value);
  assert.equal(s.db.read().revision, 2);
  assert.throws(() => s.act("order.open", owner, { ...input, issue: "改成另一个请求" }, { token: "initial" }),
    { code: "TOKEN_REUSED" });
  assert.throws(() => s.act("order.open", owner, { ...input, id: "new" }, { expected: 0 }),
    { code: "REVISION_CONFLICT" });
  assert.deepEqual(s.db.history(0, 10, "rep").map(row => row.kind), ["order.open", "order.cancel"]);
});

test("两条数据库连接竞争最后一件材料，失败连接不能保留工单占用", t => {
  const dir = mkdtempSync(join(tmpdir(), "repair-test-"));
  const file = join(dir, "repair.sqlite");
  const s = scenario(file);
  const peer = new Ledger(file, () => start);
  t.after(() => { peer.close(); s.db.close(); rmSync(dir, { recursive: true, force: true }); });
  s.seed();
  s.accepted();
  s.accepted("second", "offer2");
  s.act("stock.adjust", desk, { area: "north", code: "part", amount: 1, reason: "最后一个阀门" });
  const accepted = s.book();
  const second = { id: "v2", order: "second", shift: "s1", start: slot + hour, end: slot + 2 * hour };
  const action = { actor: desk, token: "peer", kind: "visit.schedule", input: second };
  assert.throws(() => peer.transact(action, (state, at) => handlers["visit.schedule"](state, second, { at, by: desk })),
    { code: "STOCK_SHORT" });
  const state = peer.read();
  assert.equal(state.revision, accepted.revision);
  assert.equal(state.value.orders.second?.liveVisit, undefined);
  assert.equal(state.value.calendar.visits.v2, undefined);
  s.act("visit.cancel", desk, { visit: "v1", reason: "用户取消" });
  const booked = peer.transact(action, (db, at) => handlers["visit.schedule"](db, second, { at, by: desk }));
  assert.equal(booked.replayed, false);
  assert.equal(peer.read().value.warehouse.holds.v2?.state, "held");
});

test("重启读取原始报价和准确审计游标", t => {
  const dir = mkdtempSync(join(tmpdir(), "repair-restart-"));
  const file = join(dir, "repair.sqlite");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const original = scenario(file);
  original.seed();
  original.accepted();
  const { revision, value } = original.db.read();
  original.db.close();
  const restored = new Ledger(file, () => start);
  t.after(() => restored.close());
  const after = restored.read();
  assert.equal(after.revision, revision);
  assert.equal(after.value.quotes.offer?.digest, value.quotes.offer?.digest);
  const first = restored.history(0, 2);
  const next = restored.history(first[1]!.revision, 3);
  assert.equal(first.length, 2);
  assert.equal(next.length, 3);
  assert.equal(next[0]?.kind, "order.open");
  assert.equal(next[2]?.kind, "quote.confirm");
  assert.equal(next[2]?.actor.id, owner.id);
});

test("HTTP 接口拒绝缺失身份、未知字段与跨客户读取", async t => {
  const s = scenario();
  s.seed();
  s.order();
  const server = repairServer(s.db);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    s.db.close();
  });
  const root = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const headers = { "x-repair-actor": desk.id, "x-repair-role": desk.role, "content-type": "application/json" };
  const missing = await fetch(root + "/orders/repair");
  assert.equal(missing.status, 401);
  const foreign = await fetch(root + "/orders/repair", {
    headers: { "x-repair-actor": outsider.id, "x-repair-role": outsider.role },
  });
  assert.equal(foreign.status, 403);
  const price = await fetch(root + "/prices/pipe");
  assert.equal(price.status, 200);
  assert.equal((await price.json()).prices.length, 3);
  const before = s.db.read().revision;
  const bad = await fetch(root + "/actions", { method: "POST", headers, body: JSON.stringify({
    kind: "visit.schedule", token: "validate", input: {
      id: "no", order: "repair", shift: "s1", start: slot, end: slot + hour, unsafe: true,
    },
  }) });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).code, "INPUT");
  assert.equal(s.db.read().revision, before);
  const wrongType = await fetch(root + "/actions", {
    method: "POST", body: "text", headers: { ...headers, "content-type": "text/plain" },
  });
  assert.equal(wrongType.status, 415);
});

test("完整 HTTP 验收经过报价、扣料、结算、退差及现金报表", async () => {
  const result = await demo();
  assert.deepEqual(result, {
    工单: "completed", 材料不足拦截: "STOCK_SHORT",
    报价与原账单金额分: 13700, 售后结算金额分: 12500, 结算净收分: 12500,
  });
});
