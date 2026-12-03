import { found, identifier, requireRule, role, text } from "../domain/shared.js";
import type { Actor, Stamp } from "../domain/shared.js";

export type Outcome = "open" | "completed" | "cancelled";
export interface Location {
  area: string;
  site: string;
  accessNote: string;
}
export interface RequestInput {
  id: string;
  customer: string;
  category: string;
  issue: string;
  location: Location;
  asset: string;
}
export interface Order {
  id: string;
  customer: string;
  category: string;
  issue: string;
  location: Location;
  asset: string;
  opened: Stamp;
  outcome: Outcome;
  acceptedQuote?: string;
  liveVisit?: string;
  invoice?: string;
  resolution?: { stamp: Stamp; reason: string };
}
export type OrderBook = Record<string, Order>;

export function openOrder(book: OrderBook, input: RequestInput, stamp: Stamp): Order {
  role(stamp.by, "desk", "customer");
  const id = identifier(input.id, "工单号");
  requireRule(!book[id], "ORDER_EXISTS", "工单号已使用");
  const customer = identifier(input.customer, "客户");
  requireRule(stamp.by.role === "desk" || stamp.by.id === customer, "OWNER", "不能替其他客户开单", 403);
  const order: Order = {
    id,
    customer,
    category: identifier(input.category, "服务类别"),
    issue: text(input.issue, "报修问题", 800),
    asset: identifier(input.asset, "设备编号"),
    location: {
      area: identifier(input.location.area, "服务区域"),
      site: text(input.location.site, "上门地点"),
      accessNote: text(input.location.accessNote, "进入说明"),
    },
    opened: stamp,
    outcome: "open",
  };
  book[id] = order;
  return order;
}

export function orderAt(book: OrderBook, id: string): Order {
  return found(book[identifier(id)], "工单");
}

export function authorizeCustomer(order: Order, actor: Actor): void {
  role(actor, "customer");
  requireRule(order.customer === actor.id, "OWNER", "仅该工单的客户可以确认", 403);
}

export function ensureOpen(order: Order): void {
  requireRule(order.outcome === "open", "ORDER_CLOSED", "该工单已结束");
}

export function linkQuote(order: Order, quote: string): void {
  ensureOpen(order);
  requireRule(!order.liveVisit, "VISIT_EXISTS", "已预约工单不可更换已确认报价");
  order.acceptedQuote = quote;
}

export function linkVisit(order: Order, visit: string): void {
  ensureOpen(order);
  requireRule(order.acceptedQuote, "QUOTE_REQUIRED", "预约需要已确认报价");
  requireRule(!order.liveVisit, "VISIT_EXISTS", "该工单已有预约");
  order.liveVisit = visit;
}

export function restoreVisitAvailability(order: Order, visit: string): void {
  requireRule(order.liveVisit === visit, "VISIT_STALE", "预约与工单当前记录不一致");
  delete order.liveVisit;
}

export function completeOrder(order: Order, invoice: string, stamp: Stamp): void {
  ensureOpen(order);
  requireRule(order.liveVisit && order.acceptedQuote, "ORDER_INCOMPLETE", "工单缺少履约材料");
  order.outcome = "completed";
  order.invoice = invoice;
  order.resolution = { stamp, reason: "已完成上门服务并出账" };
}

export function cancelOrder(order: Order, reason: string, stamp: Stamp): void {
  role(stamp.by, "desk", "customer");
  if (stamp.by.role === "customer") {
    authorizeCustomer(order, stamp.by);
  }
  ensureOpen(order);
  requireRule(!order.liveVisit, "VISIT_EXISTS", "应先撤销未开始的预约");
  order.outcome = "cancelled";
  order.resolution = { stamp, reason: text(reason, "取消原因") };
}
