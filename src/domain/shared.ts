import { createHash } from "node:crypto";

export type Role = "desk" | "customer" | "technician" | "finance" | "reviewer";
export interface Actor {
  id: string;
  role: Role;
}
export interface Stamp {
  at: number;
  by: Actor;
}
export class RuleError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status = 409,
  ) {
    super(message);
  }
}

export function requireRule(
  condition: unknown,
  code: string,
  detail: string,
  status = 409,
): asserts condition {
  if (!condition) {
    throw new RuleError(code, detail, status);
  }
}

export function role(actor: Actor, ...allowed: Role[]): void {
  requireRule(allowed.includes(actor.role), "ROLE", "此角色不能执行该操作", 403);
}

export function found<T>(value: T | undefined, label: string): T {
  requireRule(value !== undefined, "NOT_FOUND", label + "不存在", 404);
  return value;
}

export function integer(value: unknown, name: string, low: number, high: number): number {
  requireRule(
    typeof value === "number" && Number.isSafeInteger(value) && value >= low && value <= high,
    "INPUT", name + "超出整数范围", 400,
  );
  return value;
}

export function text(value: unknown, name: string, max = 200): string {
  requireRule(typeof value === "string", "INPUT", name + "必须为文字", 400);
  const result = value.trim();
  requireRule(result.length > 0 && result.length <= max, "INPUT", name + "长度无效", 400);
  return result;
}

export function identifier(value: unknown, name = "编号"): string {
  const result = text(value, name, 64);
  requireRule(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(result), "INPUT", name + "格式无效", 400);
  requireRule(!Object.hasOwn(Object.prototype, result), "INPUT", name + "格式无效", 400);
  return result;
}

export function epoch(value: unknown, name = "时间"): number {
  return integer(value, name, 0, 8_640_000_000_000_000);
}

export function interval(start: number, end: number): void {
  epoch(start, "起始时间");
  epoch(end, "结束时间");
  requireRule(start < end, "INTERVAL", "结束时间必须晚于起始时间", 400);
}

export function intersects(a: number, b: number, c: number, d: number): boolean {
  return a < d && c < b;
}

export function millis(days: number): number {
  return days * 86_400_000;
}

export function total(values: Iterable<number>, label = "金额"): number {
  let value = 0;
  for (const item of values) {
    value += item;
    requireRule(Number.isSafeInteger(value), "OVERFLOW", label + "超过系统可处理范围", 400);
  }
  return value;
}

export function distinct<T>(values: readonly T[], label: string): void {
  requireRule(values.length === new Set(values).size, "DUPLICATE", label + "重复", 400);
}

export function canonical(value: unknown): string {
  if (Array.isArray(value)) {
    return "[" + value.map(canonical).join(",") + "]";
  }
  if (value !== null && typeof value === "object") {
    const items = Object.entries(value).sort(([a], [b]) => a.localeCompare(b, "en"));
    return "{" + items.map(([key, part]) => JSON.stringify(key) + ":" + canonical(part)).join(",") + "}";
  }
  return JSON.stringify(value) ?? "null";
}

export function fingerprint(value: unknown): string {
  return createHash("sha256").update(canonical(value)).digest("hex");
}

export function validDigest(value: string): boolean {
  return /^[a-f0-9]{64}$/.test(value);
}

export function actorEqual(a: Actor, b: Actor): boolean {
  return a.id === b.id && a.role === b.role;
}
