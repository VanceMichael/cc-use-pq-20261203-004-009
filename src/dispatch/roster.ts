import { identifier, interval, intersects, role } from "../domain/shared.js";
import type { Actor } from "../domain/shared.js";
import type { Ledger } from "../persistence/database.js";
import type { Window } from "./calendar.js";

export function roster(ledger: Ledger, areaInput: string, query: Window, actor: Actor) {
  role(actor, "desk");
  const area = identifier(areaInput, "服务区域");
  interval(query.start, query.end);
  const { revision, value: { calendar } } = ledger.read();
  const visits = Object.values(calendar.visits);
  const shifts = Object.values(calendar.shifts)
    .filter(shift => shift.area === area && intersects(shift.start, shift.end, query.start, query.end))
    .sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));
  const rows = shifts.map(shift => {
    const start = Math.max(shift.start, query.start);
    const end = Math.min(shift.end, query.end);
    const reserved = visits.filter(visit =>
      visit.shift === shift.id && visit.status !== "cancelled" && intersects(visit.start, visit.end, start, end))
      .sort((a, b) => a.start - b.start)
      .map(visit => ({
        id: visit.id, order: visit.orderId, status: visit.status,
        start: Math.max(start, visit.start), end: Math.min(end, visit.end),
      }));
    const busy = reserved.reduce((sum, part) => sum + part.end - part.start, 0);
    return {
      shift: shift.id, employee: shift.employee, categories: shift.categories, start, end,
      reserved, openMillis: end - start - busy,
    };
  });
  return { revision, area, query, rows };
}
