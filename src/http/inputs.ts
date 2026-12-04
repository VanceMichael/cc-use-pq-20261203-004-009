import { requireRule, identifier, integer } from "../domain/shared.js";
import type { Actor, Role } from "../domain/shared.js";
import { handlers } from "../service/actions.js";
import type { ActionInputs } from "../service/actions.js";
import type { Action } from "../persistence/database.js";

type Shape = "string" | "number" | readonly [Shape] | { readonly [field: string]: Shape };
const S = "string";
const N = "number";
const order = { order: S } as const;
const visit = { visit: S } as const;
const claim = { claim: S } as const;
const digest = { digest: S } as const;
const why = { reason: S } as const;
const note = { note: S } as const;
const id = { id: S } as const;
const window = { start: N, end: N } as const;
const receipt = { invoice: S, id: S, cents: N } as const;
const material = { area: S, code: S } as const;
// 更正动作接受规范字段与常见别名字段；必填与金额范围由领域层 normalize 统一校验。
const correctionShape = {
  "id?": S,
  "correctionId?": S,
  "correctionNo?": S,
  "source?": S,
  "sourceInvoice?": S,
  "sourceId?": S,
  "from?": S,
  "fromInvoice?": S,
  "target?": S,
  "targetInvoice?": S,
  "targetId?": S,
  "to?": S,
  "toInvoice?": S,
  "receipt?": S,
  "receiptId?": S,
  "receiptNo?": S,
  "voucher?": S,
  "voucherId?": S,
  "voucherNo?": S,
  "paymentId?": S,
  "cents?": N,
  "amount?": N,
  "sum?": N,
  "money?": N,
  "reason?": S,
  "note?": S,
  "memo?": S,
  "remark?": S,
  "description?": S,
} as const;
const shapes = {
  "price.publish": {
    ...id, effectiveAt: N,
    entries: [{ code: S, label: S, category: S, kind: S, cents: N, minutes: N,
      minQuantity: N, maxQuantity: N, warrantyDays: N }],
  },
  "order.open": {
    ...id, customer: S, category: S, issue: S, asset: S,
    location: { area: S, site: S, accessNote: S },
  },
  "order.cancel": { ...order, ...why },
  "quote.issue": { ...order, ...id, validUntil: N, selections: [{ code: S, quantity: N, scope: S }] },
  "quote.confirm": { ...order, ...digest, quote: S },
  "quote.decline": { ...order, ...why, quote: S },
  "shift.register": { ...id, ...window, employee: S, area: S, categories: [S] },
  "stock.adjust": { ...material, ...why, amount: N },
  "visit.schedule": { ...order, ...window, ...id, shift: S },
  "visit.move": { ...visit, ...window, shift: S },
  "visit.cancel": { ...visit, ...why },
  "visit.begin": { ...visit },
  "evidence.record": { ...visit, ...id, ...note, lineId: S, kind: S, sha256: S },
  "work.log": { ...visit, lineId: S, quantity: N, evidenceIds: [S], outcome: S },
  "work.send": { ...visit },
  "work.object": { ...visit, ...digest, ...why },
  "work.confirm": { ...visit, ...digest },
  "payment.record": { ...receipt, channel: S },
  "refund.record": { ...receipt },
  "correction.transfer": correctionShape,
  "correction.record": correctionShape,
  "correction.register": correctionShape,
  "correction.create": correctionShape,
  "correction.correct": correctionShape,
  "correction.adjust": correctionShape,
  "payment.correct": correctionShape,
  "payment.transfer": correctionShape,
  "receipt.correct": correctionShape,
  "receipt.transfer": correctionShape,
  "claim.open": { ...order, ...id, lineId: S, kind: S, issue: S, sha256: S },
  "claim.note": { ...claim, ...note, "sha256?": S },
  "claim.assess": { ...claim, ...note, remedy: S, cents: N },
  "claim.resolve": { ...claim, ...note },
} as const satisfies Record<keyof ActionInputs, Shape>;

export function object(value: unknown, name: string): Record<string, unknown> {
  requireRule(value !== null && typeof value === "object" && !Array.isArray(value),
    "INPUT", name + "必须为 JSON 对象", 400);
  return value as Record<string, unknown>;
}

function validate(value: unknown, shape: Shape, location: string): void {
  if (typeof shape === "string") {
    requireRule(typeof value === shape, "INPUT", location + "类型错误", 400);
    return;
  }
  if (Array.isArray(shape)) {
    requireRule(Array.isArray(value) && value.length <= 1000, "INPUT", location + "数组无效", 400);
    for (const entry of value) {
      validate(entry, shape[0] as Shape, location + "的元素");
    }
    return;
  }
  const data = object(value, location);
  const definitions = Object.entries(shape as Record<string, Shape>);
  const allowed = new Set<string>();
  for (const [field, format] of definitions) {
    const optional = field.endsWith("?");
    const key = optional ? field.slice(0, -1) : field;
    allowed.add(key);
    if (optional && !Object.hasOwn(data, key)) {
      continue;
    }
    validate(data[key], format, location + "." + key);
  }
  for (const key of Object.keys(data)) {
    requireRule(allowed.has(key), "INPUT", location + "含未知字段：" + key, 400);
  }
}

export function actorFrom(id: unknown, kind: unknown): Actor {
  const roles: Role[] = ["desk", "customer", "technician", "finance", "reviewer"];
  requireRule(typeof kind === "string" && roles.includes(kind as Role),
    "ACTOR", "缺少有效的上游服务角色", 401);
  return { id: identifier(id, "操作者编号"), role: kind as Role };
}

export type Incoming = Action<ActionInputs[keyof ActionInputs]> & { kind: keyof ActionInputs };

export function parseAction(raw: unknown, actor: Actor): Incoming {
  const x = object(raw, "请求");
  requireRule(typeof x.kind === "string" && Object.hasOwn(handlers, x.kind),
    "ACTION", "未知业务操作", 400);
  const kind = x.kind as keyof ActionInputs;
  const token = identifier(x.token, "请求编号");
  const expected = x.expected === undefined ? undefined
    : integer(x.expected, "期望版本", 0, Number.MAX_SAFE_INTEGER);
  validate(x.input, shapes[kind], "input");
  return { actor, kind, token, expected, input: x.input as Incoming["input"] };
}
