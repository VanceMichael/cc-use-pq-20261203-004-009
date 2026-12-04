import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { integer, requireRule, RuleError } from "../domain/shared.js";
import type { Ledger } from "../persistence/database.js";
import { handlers } from "../service/actions.js";
import { cashStatement, correctionLegsForOrder, correctionStatement, offeredVisits, orderDetail, orderJournal, publicPrices, warehouseView } from "../service/queries.js";
import { roster } from "../dispatch/roster.js";
import { finalDossier } from "../operations/dossier.js";
import { deskQueue } from "../operations/worklist.js";
import { reconcile } from "../operations/reconcile.js";
import { role } from "../domain/shared.js";
import { actorFrom, parseAction } from "./inputs.js";

const BODY_LIMIT = 128 * 1024;

function send(res: ServerResponse, status: number, body: unknown): void {
  const raw = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": raw.length,
    "Cache-Control": "no-store",
  });
  res.end(raw);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  requireRule(String(req.headers["content-type"] || "").split(";")[0] === "application/json",
    "CONTENT_TYPE", "请求正文应为 JSON", 415);
  let len = 0;
  const chunks: Buffer[] = [];
  for await (const part of req) {
    const bytes = Buffer.isBuffer(part) ? part : Buffer.from(String(part));
    len += bytes.length;
    if (len <= BODY_LIMIT) {
      chunks.push(bytes);
    }
  }
  requireRule(len <= BODY_LIMIT, "BODY_LIMIT", "请求正文过大", 413);
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new RuleError("JSON", "请求正文不是合法 JSON", 400);
  }
}

function numberParam(url: URL, field: string, fallback?: number): number {
  const value = url.searchParams.get(field);
  if (value === null && fallback !== undefined) {
    return fallback;
  }
  requireRule(value !== null && /^\d+$/.test(value), "QUERY", field + "必须为整数", 400);
  return integer(Number(value), field, 0, Number.MAX_SAFE_INTEGER);
}

function authorize(req: IncomingMessage) {
  return actorFrom(req.headers["x-repair-actor"], req.headers["x-repair-role"]);
}

async function route(req: IncomingMessage, res: ServerResponse, db: Ledger): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (req.method === "GET" && url.pathname === "/health") {
    send(res, 200, { ok: true });
    return;
  }
  if (req.method === "POST" && url.pathname === "/actions") {
    const actor = authorize(req);
    const action = parseAction(await readJson(req), actor);
    const receipt = db.transact(action, (state, at) => handlers[action.kind](state, action.input as never, { at, by: actor }));
    send(res, receipt.replayed ? 200 : 201, receipt);
    return;
  }
  const [, resource, id, suffix, extra] = url.pathname.split("/");
  requireRule(req.method === "GET" && !extra, "ROUTE", "接口不存在", 404);
  if (resource === "prices" && id && !suffix) {
    send(res, 200, publicPrices(db, id));
    return;
  }
  const actor = authorize(req);
  if (resource === "orders" && id) {
    if (!suffix) {
      send(res, 200, orderDetail(db, id, actor));
      return;
    }
    if (suffix === "windows") {
      send(res, 200, offeredVisits(db, id, { start: numberParam(url, "start"), end: numberParam(url, "end") }, actor));
      return;
    }
    if (suffix === "dossier") {
      send(res, 200, finalDossier(db, id, actor));
      return;
    }
    if (suffix === "history") {
      send(res, 200, orderJournal(db, id, numberParam(url, "after", 0), numberParam(url, "limit", 100), actor));
      return;
    }
    if (suffix === "corrections") {
      send(res, 200, correctionLegsForOrder(db, id, actor));
      return;
    }
  }
  if (resource === "roster" && id && !suffix) {
    send(res, 200, roster(db, id, { start: numberParam(url, "start"), end: numberParam(url, "end") }, actor));
    return;
  }
  if (resource === "stock" && id && suffix) {
    send(res, 200, warehouseView(db, id, suffix, actor));
    return;
  }
  if (resource === "desk" && id === "queue" && !suffix) {
    send(res, 200, deskQueue(db, actor, url.searchParams.get("stage"), numberParam(url, "limit", 100)));
    return;
  }
  if (resource === "reports" && id === "reconcile" && !suffix) {
    role(actor, "desk", "reviewer", "finance");
    const head = db.read();
    send(res, 200, { revision: head.revision, findings: reconcile(head.value) });
    return;
  }
  if (resource === "reports" && id === "cash" && !suffix) {
    send(res, 200, cashStatement(db, numberParam(url, "start"), numberParam(url, "end"), actor));
    return;
  }
  if (resource === "reports" && (id === "corrections" || id === "correction") && !suffix) {
    send(res, 200, correctionStatement(db, numberParam(url, "start"), numberParam(url, "end"), actor));
    return;
  }
  throw new RuleError("ROUTE", "接口不存在", 404);
}

export function repairServer(db: Ledger): Server {
  const server = createServer({ requestTimeout: 15_000, maxHeaderSize: 8192 }, (req, res) => {
    route(req, res, db).catch((error: unknown) => {
      if (res.headersSent || res.destroyed) {
        res.destroy();
        return;
      }
      if (error instanceof RuleError) {
        send(res, error.status, { code: error.code, message: error.message });
        return;
      }
      console.error(error);
      send(res, 500, { code: "INTERNAL", message: "服务暂时无法处理请求" });
    });
  });
  server.headersTimeout = 10_000;
  server.maxRequestsPerSocket = 100;
  return server;
}
