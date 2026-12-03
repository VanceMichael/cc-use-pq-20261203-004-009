import test from "node:test";
import { strict as assert } from "node:assert";
import { roster } from "../src/dispatch/roster.js";
import { deskQueue } from "../src/operations/worklist.js";
import { orderJournal } from "../src/service/queries.js";
import { scenario, desk, owner, tech, slot, hour } from "./scenario.js";

test("区域排班看板裁切窗口，并随取消还回同一段容量", t => {
  const s = scenario();
  t.after(() => s.db.close());
  s.seed();
  s.accepted();
  const query = { start: slot + hour / 2, end: slot + 2 * hour };
  const empty = roster(s.db, "north", query, desk);
  assert.equal(empty.rows[0]?.openMillis, 1.5 * hour);
  assert.equal(roster(s.db, "south", query, desk).rows.length, 0);
  s.act("stock.adjust", desk, { area: "north", code: "part", amount: 1, reason: "实物清点" });
  s.book();
  const busy = roster(s.db, "north", query, desk).rows[0]!;
  assert.equal(busy.openMillis, hour);
  assert.equal(busy.reserved[0]?.start, query.start);
  assert.equal(busy.reserved[0]?.order, "repair");
  assert.throws(() => roster(s.db, "north", query, tech), { code: "ROLE" });
  s.act("visit.cancel", desk, { visit: "v1", reason: "客户端请求取消" });
  assert.equal(roster(s.db, "north", query, desk).rows[0]?.openMillis, empty.rows[0]?.openMillis);
  assert.equal(deskQueue(s.db, desk, "await-booking", 2).items[0]?.order, "repair");
  const journal = orderJournal(s.db, "repair", 0, 20, owner);
  assert.deepEqual(journal.slice(-2).map(x => x.kind), ["visit.schedule", "visit.cancel"]);
  assert.ok(journal.every(x => x.subject === "repair"));
});

test("工作台展示不同阶段，过期报价与现场待确认不会混做一项", t => {
  const s = scenario();
  t.after(() => s.db.close());
  s.seed();
  s.arrival();
  const pending = s.performed();
  s.order("later");
  const rows = deskQueue(s.db, desk, null, 10);
  assert.equal(rows.total, 2);
  assert.deepEqual(new Set(rows.items.map(x => x.stage)), new Set(["prepare-quote", "await-signoff"]));
  s.act("work.object", owner, { visit: "v1", digest: pending.digest, reason: "需要核对现场凭证" });
  const item = deskQueue(s.db, desk, "signoff-objected", 10).items[0];
  assert.equal(item?.order, "repair");
  assert.equal(item?.detail[0], "需要核对现场凭证");
  assert.equal(deskQueue(s.db, desk, "await-signoff", 10).total, 0);
});
