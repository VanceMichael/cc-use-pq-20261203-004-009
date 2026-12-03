import { DatabaseSync } from "node:sqlite";
import type { SQLOutputValue } from "node:sqlite";
import { epoch, fingerprint, identifier, integer, requireRule } from "../domain/shared.js";
import type { Actor } from "../domain/shared.js";
import { emptyState } from "./state.js";
import type { State } from "./state.js";

type Row = Record<string, SQLOutputValue>;
export interface Action<T> {
  actor: Actor;
  token: string;
  kind: string;
  expected?: number;
  input: T;
}
export interface Receipt<T> {
  value: T;
  revision: number;
  replayed: boolean;
}
export interface JournalItem {
  revision: number;
  actor: Actor;
  kind: string;
  at: number;
  subject: string;
}
export interface Mutation<T> {
  value: T;
  subject: string;
}

export class Ledger {
  readonly #db: DatabaseSync;
  readonly #clock: () => number;

  constructor(filename: string, clock: () => number = Date.now) {
    this.#clock = clock;
    this.#db = new DatabaseSync(filename);
    this.#db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS state (
        id INTEGER PRIMARY KEY CHECK (id=1),
        version INTEGER NOT NULL,
        last_at INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS action_keys (
        actor TEXT NOT NULL,
        token TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        revision INTEGER NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY (actor,token)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS journal (
        revision INTEGER PRIMARY KEY,
        actor TEXT NOT NULL,
        kind TEXT NOT NULL,
        subject TEXT NOT NULL,
        at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS journal_subject ON journal(subject,revision);
    `);
    this.#db.prepare("INSERT OR IGNORE INTO state VALUES(1,0,0,?)").run(JSON.stringify(emptyState()));
  }

  close(): void {
    this.#db.close();
  }

  #head(): Row {
    const row = this.#db.prepare("SELECT version,last_at,data FROM state WHERE id=1").get();
    requireRule(row, "STORE", "状态存储未初始化", 500);
    return row;
  }

  now(): number {
    return epoch(this.#clock());
  }

  read(): { revision: number; at: number; value: State } {
    const row = this.#head();
    return {
      revision: Number(row.version),
      at: Number(row.last_at),
      value: JSON.parse(String(row.data)) as State,
    };
  }

  transact<T, R>(action: Action<T>, mutate: (state: State, at: number) => Mutation<R>): Receipt<R> {
    const token = identifier(action.token, "请求编号");
    const owner = action.actor.role + ":" + identifier(action.actor.id, "操作者");
    if (action.expected !== undefined) {
      integer(action.expected, "期望版本", 0, Number.MAX_SAFE_INTEGER);
    }
    const digest = fingerprint({ kind: action.kind, input: action.input });
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const prior = this.#db.prepare("SELECT fingerprint,revision,value FROM action_keys WHERE actor=? AND token=?")
        .get(owner, token);
      if (prior) {
        requireRule(prior.fingerprint === digest, "TOKEN_REUSED", "同一个请求编号不能用于不同操作");
        this.#db.exec("COMMIT");
        return { value: JSON.parse(String(prior.value)) as R, revision: Number(prior.revision), replayed: true };
      }
      const head = this.#head();
      const current = Number(head.version);
      requireRule(action.expected === undefined || action.expected === current,
        "REVISION_CONFLICT", "工单数据已有变化，请重新读取后操作");
      const state = JSON.parse(String(head.data)) as State;
      const at = Math.max(this.now(), Number(head.last_at));
      const next = current + 1;
      const result = mutate(state, at);
      this.#db.prepare("UPDATE state SET version=?,last_at=?,data=? WHERE id=1")
        .run(next, at, JSON.stringify(state));
      this.#db.prepare("INSERT INTO action_keys VALUES(?,?,?,?,?)")
        .run(owner, token, digest, next, JSON.stringify(result.value));
      this.#db.prepare("INSERT INTO journal VALUES(?,?,?,?,?)")
        .run(next, JSON.stringify(action.actor), action.kind, result.subject, at);
      this.#db.exec("COMMIT");
      return { value: result.value, revision: next, replayed: false };
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  history(after: number, limit: number, subject?: string): JournalItem[] {
    integer(after, "审计游标", 0, Number.MAX_SAFE_INTEGER);
    integer(limit, "审计页大小", 1, 500);
    const rows = subject
      ? this.#db.prepare("SELECT * FROM journal WHERE subject=? AND revision>? ORDER BY revision LIMIT ?")
        .all(identifier(subject), after, limit)
      : this.#db.prepare("SELECT * FROM journal WHERE revision>? ORDER BY revision LIMIT ?").all(after, limit);
    return rows.map(row => ({
      revision: Number(row.revision),
      actor: JSON.parse(String(row.actor)) as Actor,
      kind: String(row.kind),
      subject: String(row.subject),
      at: Number(row.at),
    }));
  }
}
