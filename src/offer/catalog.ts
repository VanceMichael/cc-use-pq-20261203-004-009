import { distinct, found, identifier, integer, requireRule, role, text } from "../domain/shared.js";
import type { Stamp } from "../domain/shared.js";

export type PriceKind = "labor" | "part" | "travel";
export interface PriceInput {
  code: string;
  label: string;
  category: string;
  kind: PriceKind;
  cents: number;
  minutes: number;
  minQuantity: number;
  maxQuantity: number;
  warrantyDays: number;
}
export interface Price extends PriceInput {
  currency: "CNY";
}
export interface PriceSheet {
  id: string;
  effectiveAt: number;
  published: Stamp;
  prices: Record<string, Price>;
}
export type Catalog = Record<string, PriceSheet>;

function validatePrice(input: PriceInput): Price {
  const code = identifier(input.code, "价目编号");
  requireRule(
    ["labor", "part", "travel"].includes(input.kind),
    "PRICE_KIND", "不支持的价目种类", 400,
  );
  const minQuantity = integer(input.minQuantity, "最小数量", 1, 1000);
  const maxQuantity = integer(input.maxQuantity, "最大数量", minQuantity, 1000);
  const minutes = integer(input.minutes, "预计分钟", 0, 600);
  const warrantyDays = integer(input.warrantyDays, "质保天数", 0, 730);
  if (input.kind === "labor") {
    requireRule(minutes > 0, "LABOR_TIME", "人工服务必须给出预计工时", 400);
  }
  if (input.kind === "travel") {
    requireRule(maxQuantity === 1 && warrantyDays === 0 && minutes === 0,
      "TRAVEL_TERMS", "上门费只能计一次，且没有工时或质保", 400);
  }
  return {
    code,
    label: text(input.label, "价目名称"),
    category: identifier(input.category, "服务类别"),
    kind: input.kind,
    cents: integer(input.cents, "单价分", 0, 10_000_000),
    minQuantity,
    maxQuantity,
    minutes,
    warrantyDays,
    currency: "CNY",
  };
}

export function publishPrices(
  catalog: Catalog,
  idInput: string,
  effectiveAt: number,
  entries: PriceInput[],
  stamp: Stamp,
): PriceSheet {
  role(stamp.by, "desk");
  const id = identifier(idInput, "价目版本");
  integer(effectiveAt, "生效时间", stamp.at, Number.MAX_SAFE_INTEGER);
  requireRule(!catalog[id], "PRICE_EXISTS", "价目版本已存在");
  requireRule(Object.keys(catalog).length < 500, "CATALOG_LIMIT", "价目版本数量超过上限");
  requireRule(
    !Object.values(catalog).some(sheet => sheet.effectiveAt === effectiveAt),
    "PRICE_TIME", "已有价目在该时刻生效",
  );
  requireRule(entries.length > 0 && entries.length <= 1000, "PRICE_COUNT", "价目项目数量不正确", 400);
  const validated = entries.map(validatePrice);
  distinct(validated.map(item => item.code), "价目编号");
  const sheet: PriceSheet = {
    id,
    effectiveAt,
    published: stamp,
    prices: Object.fromEntries(validated.map(entry => [entry.code, entry])),
  };
  catalog[id] = sheet;
  return sheet;
}

export function currentPrices(catalog: Catalog, at: number): PriceSheet {
  const candidates = Object.values(catalog).filter(sheet => sheet.effectiveAt <= at);
  candidates.sort((a, b) => b.effectiveAt - a.effectiveAt);
  return found(candidates[0], "当前生效价目");
}

export function categoryPrices(sheet: PriceSheet, category: string): Price[] {
  return Object.values(sheet.prices)
    .filter(price => price.category === category)
    .sort((a, b) => a.code.localeCompare(b.code));
}
