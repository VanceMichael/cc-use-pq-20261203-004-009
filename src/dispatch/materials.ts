import { found, identifier, integer, requireRule, role, text, total } from "../domain/shared.js";
import type { Stamp } from "../domain/shared.js";
import type { Quote } from "../offer/quotes.js";
import type { Visit } from "./calendar.js";

export interface InventoryItem {
  area: string;
  code: string;
  onHand: number;
}
export interface StockHold {
  visitId: string;
  quoteId: string;
  area: string;
  items: Array<{ code: string; quantity: number; used?: number }>;
  state: "held" | "released" | "consumed";
  opened: Stamp;
  closed?: Stamp;
}
export interface Movement {
  area: string;
  code: string;
  amount: number;
  after: number;
  reason: string;
  stamp: Stamp;
}
export interface Warehouse {
  counts: Record<string, InventoryItem>;
  holds: Record<string, StockHold>;
  movements: Movement[];
}
function key(area: string, code: string): string {
  return area + ":" + code;
}

export function stockBalance(stock: Warehouse, area: string, code: string) {
  const onHand = stock.counts[key(area, code)]?.onHand ?? 0;
  const held = total(Object.values(stock.holds)
    .filter(hold => hold.area === area && hold.state === "held")
    .flatMap(hold => hold.items.filter(item => item.code === code).map(item => item.quantity)), "已预留库存");
  return { area, code, onHand, held, available: onHand - held };
}

export function postMovement(
  stock: Warehouse, areaValue: string, codeValue: string, amount: number, why: string, stamp: Stamp,
): Movement {
  role(stamp.by, "desk");
  const area = identifier(areaValue, "仓库区域");
  const code = identifier(codeValue, "材料编号");
  integer(amount, "库存变化数量", -1_000_000, 1_000_000);
  requireRule(amount !== 0, "STOCK_ZERO", "库存变化不能为零", 400);
  const reason = text(why, "库存调整原因");
  const balance = stockBalance(stock, area, code);
  const after = balance.onHand + amount;
  requireRule(after >= balance.held, "STOCK_RESERVED", "库存调整会侵占已预约用料");
  const movement = { area, code, amount, after, reason, stamp };
  stock.counts[key(area, code)] = { area, code, onHand: after };
  stock.movements.push(movement);
  return movement;
}

export function holdParts(stock: Warehouse, area: string, visit: Visit, quote: Quote, stamp: Stamp): StockHold {
  requireRule(!stock.holds[visit.id], "HOLD_EXISTS", "预约已有库存预留");
  requireRule(quote.id === visit.quoteId, "HOLD_QUOTE", "库存计划与预约报价不符");
  const items = quote.lines
    .filter(line => line.price.kind === "part")
    .map(line => ({ code: line.price.code, quantity: line.quantity }));
  for (const item of items) {
    const balance = stockBalance(stock, area, item.code);
    requireRule(balance.available >= item.quantity, "STOCK_SHORT", "区域库存不足：" + item.code);
  }
  const hold: StockHold = {
    visitId: visit.id, quoteId: quote.id, area, items, state: "held", opened: stamp,
  };
  stock.holds[visit.id] = hold;
  return hold;
}

export function releaseParts(stock: Warehouse, visit: Visit, stamp: Stamp): StockHold {
  const hold = found(stock.holds[visit.id], "预约库存预留");
  requireRule(hold.state === "held", "HOLD_STATE", "预留库存已关闭");
  hold.state = "released";
  hold.closed = stamp;
  return hold;
}

export function consumeParts(
  stock: Warehouse, visit: Visit, quantities: ReadonlyMap<string, number>, stamp: Stamp,
): StockHold {
  const hold = found(stock.holds[visit.id], "预约库存预留");
  requireRule(hold.state === "held", "HOLD_STATE", "预留库存已关闭");
  for (const code of quantities.keys()) {
    requireRule(hold.items.some(item => item.code === code), "HOLD_LINE", "记录使用了报价外材料");
  }
  for (const item of hold.items) {
    const used = integer(quantities.get(item.code) ?? 0, "实用数量", 0, item.quantity);
    item.used = used;
    if (!used) {
      continue;
    }
    const entry = found(stock.counts[key(hold.area, item.code)], "材料库存");
    requireRule(entry.onHand >= used, "STOCK_RECONCILE", "库存账与预留不一致");
    entry.onHand -= used;
    stock.movements.push({
      area: hold.area, code: item.code, amount: -used, after: entry.onHand, reason: visit.id, stamp,
    });
  }
  hold.state = "consumed";
  hold.closed = stamp;
  return hold;
}
