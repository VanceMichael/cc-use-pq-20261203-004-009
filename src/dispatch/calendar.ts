import { distinct, found, identifier, integer, intersects, interval, requireRule, role } from "../domain/shared.js";
import type { Stamp } from "../domain/shared.js";
import { ensureOpen, linkVisit, restoreVisitAvailability } from "../intake/orders.js";
import type { Order } from "../intake/orders.js";
import type { Quote } from "../offer/quotes.js";

export interface Shift {
  id: string;
  employee: string;
  area: string;
  categories: string[];
  start: number;
  end: number;
}
export interface Window {
  start: number;
  end: number;
}
export type VisitStatus = "scheduled" | "onsite" | "finished" | "cancelled";
export interface Visit extends Window {
  id: string;
  orderId: string;
  quoteId: string;
  employee: string;
  shift: string;
  scheduled: Stamp;
  status: VisitStatus;
  started?: Stamp;
  finished?: Stamp;
  cancelled?: { stamp: Stamp; reason: string };
  moves: Array<{ window: Window; shift: string; employee: string; stamp: Stamp }>;
}
export interface Calendar {
  shifts: Record<string, Shift>;
  visits: Record<string, Visit>;
}
const MINUTE = 60_000;

export function registerShift(calendar: Calendar, input: Shift, stamp: Stamp): Shift {
  role(stamp.by, "desk");
  const id = identifier(input.id, "班次");
  const employee = identifier(input.employee, "技师");
  interval(input.start, input.end);
  requireRule(input.start >= stamp.at, "PAST_SHIFT", "班次不能从过去开始");
  integer(input.end - input.start, "班次时长", MINUTE, 24 * 60 * MINUTE);
  requireRule(!calendar.shifts[id], "SHIFT_EXISTS", "班次已存在");
  requireRule(input.categories.length > 0 && input.categories.length <= 30,
    "SKILLS", "班次必须登记服务能力", 400);
  const categories = input.categories.map(x => identifier(x, "服务类别"));
  distinct(categories, "服务能力");
  for (const shift of Object.values(calendar.shifts)) {
    requireRule(shift.employee !== employee || !intersects(shift.start, shift.end, input.start, input.end),
      "SHIFT_OVERLAP", "技师的排班发生重叠");
  }
  const shift = { id, employee, area: identifier(input.area, "服务区域"), categories,
    start: input.start, end: input.end };
  calendar.shifts[id] = shift;
  return shift;
}

function applicable(shift: Shift, order: Order): boolean {
  return shift.area === order.location.area && shift.categories.includes(order.category);
}

function conflicts(calendar: Calendar, employee: string, window: Window, except?: string): Visit[] {
  return Object.values(calendar.visits).filter(visit =>
    visit.id !== except && visit.employee === employee && visit.status !== "cancelled"
    && intersects(visit.start, visit.end, window.start, window.end));
}

function checkWindow(
  calendar: Calendar, order: Order, quote: Quote, shiftId: string, window: Window,
  stamp: Stamp, except?: string,
): Shift {
  const shift = found(calendar.shifts[identifier(shiftId)], "班次");
  interval(window.start, window.end);
  requireRule(applicable(shift, order), "SKILL_AREA", "班次不覆盖该服务或区域");
  requireRule(window.start >= Math.max(shift.start, stamp.at) && window.end <= shift.end,
    "SHIFT_WINDOW", "预约时段必须落在未来的班次内");
  requireRule(window.end - window.start >= quote.durationMinutes * MINUTE,
    "WINDOW_DURATION", "预约时段短于确认报价所需工时");
  requireRule(!conflicts(calendar, shift.employee, window, except).length,
    "WINDOW_OCCUPIED", "该技师已有重叠预约");
  return shift;
}

export function offerWindows(calendar: Calendar, order: Order, quote: Quote, horizon: Window, at: number) {
  interval(horizon.start, horizon.end);
  const duration = quote.durationMinutes * MINUTE;
  const output: Array<Window & { shift: string; employee: string }> = [];
  for (const shift of Object.values(calendar.shifts)) {
    if (!applicable(shift, order)) {
      continue;
    }
    let head = Math.max(shift.start, horizon.start, at);
    const end = Math.min(shift.end, horizon.end);
    if (end - head < duration) {
      continue;
    }
    const busy = conflicts(calendar, shift.employee, { start: head, end })
      .sort((a, b) => a.start - b.start);
    for (const visit of busy) {
      if (visit.start - head >= duration) {
        output.push({ shift: shift.id, employee: shift.employee, start: head, end: visit.start });
      }
      head = Math.max(head, visit.end);
    }
    if (end - head >= duration) {
      output.push({ shift: shift.id, employee: shift.employee, start: head, end });
    }
  }
  return output.sort((a, b) => a.start - b.start || a.shift.localeCompare(b.shift));
}

export function scheduleVisit(
  calendar: Calendar, order: Order, quote: Quote, idInput: string,
  shiftId: string, window: Window, stamp: Stamp,
): Visit {
  role(stamp.by, "desk");
  const id = identifier(idInput, "预约号");
  requireRule(!calendar.visits[id], "VISIT_DUPLICATE", "预约号已使用");
  requireRule(order.acceptedQuote === quote.id && quote.accepted, "QUOTE_REQUIRED", "报价尚未确认");
  const shift = checkWindow(calendar, order, quote, shiftId, window, stamp);
  linkVisit(order, id);
  const visit: Visit = {
    id, orderId: order.id, quoteId: quote.id, employee: shift.employee,
    shift: shift.id, start: window.start, end: window.end,
    status: "scheduled", scheduled: stamp, moves: [],
  };
  calendar.visits[id] = visit;
  return visit;
}

export function moveVisit(
  calendar: Calendar, order: Order, quote: Quote, visit: Visit,
  shiftId: string, window: Window, stamp: Stamp,
): Visit {
  role(stamp.by, "desk");
  ensureOpen(order);
  requireRule(visit.status === "scheduled" && visit.orderId === order.id,
    "VISIT_STAGE", "只有尚未开始的预约可以改约");
  const shift = checkWindow(calendar, order, quote, shiftId, window, stamp, visit.id);
  visit.moves.push({
    window: { start: visit.start, end: visit.end }, shift: visit.shift,
    employee: visit.employee, stamp,
  });
  visit.start = window.start;
  visit.end = window.end;
  visit.shift = shift.id;
  visit.employee = shift.employee;
  return visit;
}

export function cancelVisit(order: Order, visit: Visit, reason: string, stamp: Stamp): Visit {
  role(stamp.by, "desk");
  requireRule(visit.status === "scheduled", "VISIT_STAGE", "只有尚未开始的预约可以取消");
  restoreVisitAvailability(order, visit.id);
  visit.status = "cancelled";
  visit.cancelled = { stamp, reason };
  return visit;
}

export function assigned(visit: Visit, stamp: Stamp): void {
  role(stamp.by, "technician");
  requireRule(visit.employee === stamp.by.id, "ASSIGNMENT", "该预约没有指派给当前技师", 403);
}

export function beginVisit(visit: Visit, stamp: Stamp): Visit {
  assigned(visit, stamp);
  requireRule(visit.status === "scheduled", "VISIT_STAGE", "预约未处于待到场状态");
  requireRule(stamp.at >= visit.start && stamp.at < visit.end,
    "VISIT_TIME", "到场记录必须在预约时段内");
  visit.started = stamp;
  visit.status = "onsite";
  return visit;
}

export function finishVisit(visit: Visit, stamp: Stamp): void {
  role(stamp.by, "customer");
  requireRule(visit.status === "onsite" && visit.started && stamp.at >= visit.started.at,
    "VISIT_STAGE", "预约尚未到场");
  visit.finished = stamp;
  visit.status = "finished";
}
