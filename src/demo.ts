import { request } from "node:http";
import { once } from "node:events";
import { strict as assert } from "node:assert";
import type { AddressInfo } from "node:net";
import { Ledger } from "./persistence/database.js";
import { repairServer } from "./http/server.js";
import type { Actor } from "./domain/shared.js";
import { fingerprint } from "./domain/shared.js";
import type { Quote } from "./offer/quotes.js";
import type { Completion } from "./field/work.js";
import type { Invoice } from "./settlement/invoice.js";
import type { EvidenceInput } from "./field/evidence.js";
import type { ActionInputs } from "./service/actions.js";

type Client = (method: string, path: string, user: Actor, body?: unknown) => Promise<{ status: number; data: any }>;

function demoClient(port: number): Client {
  return (method, path, user, body) => new Promise((resolve, reject) => {
    const raw = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const headers: Record<string, string | number> = { "X-Repair-Actor": user.id, "X-Repair-Role": user.role };
    if (raw) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = raw.length;
    }
    const req = request({ host: "127.0.0.1", port, method, path, headers, timeout: 4000 }, res => {
      const chunks: Buffer[] = [];
      res.on("data", (data: Buffer) => chunks.push(data));
      res.on("error", reject);
      res.on("end", () => {
        try {
          resolve({ status: res.statusCode ?? 0, data: JSON.parse(Buffer.concat(chunks).toString()) });
        } catch (error) {
          reject(error);
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error("演示请求超时")));
    req.on("error", reject);
    req.end(raw);
  });
}

export async function demo(): Promise<object> {
  let now = Date.UTC(2026, 11, 3, 1);
  const db = new Ledger(":memory:", () => now);
  const server = repairServer(db);
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const port = (server.address() as AddressInfo).port;
    const client = demoClient(port);
    const desk: Actor = { id: "front", role: "desk" };
    const owner: Actor = { id: "customer-a", role: "customer" };
    const tech: Actor = { id: "technician-a", role: "technician" };
    const finance: Actor = { id: "finance-a", role: "finance" };
    const reviewer: Actor = { id: "reviewer-a", role: "reviewer" };
    const start = now + 15 * 60_000;
    const end = start + 3_600_000;
    let attempt = 0;
    const act = async <T>(url: keyof ActionInputs, user: Actor, input: ActionInputs[typeof url], expected = 201): Promise<T> => {
      const response = await client("POST", "/actions", user, { kind: url, token: "demo-" + ++attempt, input });
      assert.equal(response.status, expected, JSON.stringify(response.data));
      return (expected === 201 ? response.data.value : response.data) as T;
    };
    await act("price.publish", desk, {
      id: "sheet", effectiveAt: now,
      entries: [
        { code: "fit", label: "更换进水阀", category: "plumbing", kind: "labor",
          cents: 9500, minutes: 40, minQuantity: 1, maxQuantity: 4, warrantyDays: 30 },
        { code: "valve", label: "进水阀", category: "plumbing", kind: "part",
          cents: 4200, minutes: 0, minQuantity: 1, maxQuantity: 4, warrantyDays: 90 },
      ],
    });
    await act("shift.register", desk, { id: "morning", employee: tech.id, area: "north",
      categories: ["plumbing"], start, end });
    await act("order.open", owner, { id: "repair", customer: owner.id, category: "plumbing",
      issue: "浴室进水阀渗漏", location: { area: "north", site: "合成小区一号楼", accessNote: "到门口后联系" }, asset: "tap" });
    const quote = await act<Quote>("quote.issue", desk, { id: "offer", order: "repair",
      validUntil: end, selections: [
        { code: "fit", quantity: 1, scope: "浴室洗手台" },
        { code: "valve", quantity: 1, scope: "浴室洗手台" },
      ] });
    await act("quote.confirm", owner, { order: "repair", quote: quote.id, digest: quote.digest });
    const booking = { id: "visit", order: "repair", shift: "morning", start, end };
    const refused = await act<{ code: string }>("visit.schedule", desk, booking, 409);
    assert.equal(refused.code, "STOCK_SHORT");
    await act("stock.adjust", desk, { area: "north", code: "valve", amount: 3, reason: "到货收验" });
    await act("visit.schedule", desk, booking);
    now = start + 60_000;
    await act("visit.begin", tech, { visit: "visit" });
    const workLines = [
      { lineId: "fit", kinds: ["before", "after"] },
      { lineId: "valve", kinds: ["before", "after", "serial"] },
    ] as const;
    for (const line of workLines) {
      const evidenceIds: string[] = [];
      for (const kind of line.kinds) {
        const id = line.lineId + "-" + kind;
        evidenceIds.push(id);
        await act("evidence.record", tech, { id, visit: "visit", kind: kind as EvidenceInput["kind"],
          lineId: line.lineId, sha256: fingerprint(id), note: "合成凭证 " + id });
      }
      await act("work.log", tech, { visit: "visit", lineId: line.lineId, quantity: 1,
        evidenceIds, outcome: "已更换，关闭后观察无滴漏" });
    }
    const signed = await act<Completion>("work.send", tech, { visit: "visit" });
    const invoice = await act<Invoice>("work.confirm", owner, { visit: "visit", digest: signed.digest });
    assert.equal(invoice.originalCents, 13700);
    await act("payment.record", finance, { invoice: invoice.id, cents: 13700, channel: "counter", id: "payment" });
    await act("claim.open", owner, { order: "repair", id: "dispute", lineId: "valve", kind: "charge",
      issue: "材料优惠承诺需要复核", sha256: fingerprint("receipt-note") });
    await act("claim.assess", reviewer, { claim: "dispute", remedy: "refund", cents: 1200, note: "核对原承诺" });
    await act("claim.resolve", reviewer, { claim: "dispute", note: "已核实并调整材料收费" });
    await act("refund.record", finance, { invoice: invoice.id, id: "refund", cents: 1200 });
    const view = await client("GET", "/orders/repair", owner);
    assert.equal(view.data.balance.net, 12500);
    assert.equal(view.data.balance.refundable, 0);
    const report = await client("GET", "/reports/cash?start=" + (start - 900000) + "&end=" + (end + 1), finance);
    assert.equal(report.data.totals.cash, 12500);
    return {
      工单: view.data.order.outcome,
      材料不足拦截: refused.code,
      报价与原账单金额分: invoice.originalCents,
      售后结算金额分: view.data.balance.net,
      结算净收分: report.data.totals.cash,
    };
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    db.close();
  }
}
