import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { DERIVED, Draft, GENERAL, Message, Name, PHASES, Task, isFor, isTaskEvent, person, stable } from "./message.ts";
import type { Held } from "./tasks.ts";
import { step } from "./tasks.ts";

export type SqlValue = string | number | null;
export type SqlRow = Record<string, SqlValue>;

/** The whole storage contract: a home is anything that can run these two calls on SQLite. */
export interface Sql {
  run(query: string, ...params: SqlValue[]): void;
  all(query: string, ...params: SqlValue[]): SqlRow[];
  /** Runs `work` on one snapshot; its writes land together or not at all. */
  transaction<T>(work: () => T): T;
}

export interface Problem {
  status: 400 | 401 | 403 | 404 | 409 | 413 | 422 | 429;
  type: string;
  title: string;
  detail: string;
  retryAfter?: number;
}

export type Outcome<T> = { ok: true; value: T } | { ok: false; problem: Problem };

const ok = <T>(value: T): Outcome<T> => ({ ok: true, value });
const fail = (status: Problem["status"], type: string, title: string, detail: string): Outcome<never> => ({
  ok: false,
  problem: { status, type: `urn:rooms:problem:${type}`, title, detail },
});

const ROWS = "SELECT seq, id, json FROM messages";
// `dana/phone` is reached by an entry naming her, naming Dana, or by a message for everyone (`*`).
const FOR = "EXISTS (SELECT 1 FROM recipients WHERE recipients.seq = messages.seq AND name IN (?, ?, ?))";
const NEXT_FOR = "SELECT seq FROM (SELECT seq FROM recipients WHERE name = ? AND seq > ? ORDER BY seq LIMIT ?)";
const LABELLED = "EXISTS (SELECT 1 FROM labels WHERE labels.id = messages.id AND key = ? AND value = ?)";
// A task's phase, in the one place that reads it: finished, else held, else blocked by a need, else free.
// Held comes first, so reopening something a task needed never takes it from whoever is working on it.
const TASKS = `SELECT messages.seq AS seq, messages.json AS json, tasks.holder AS holder, tasks.until AS until,
  tasks.result AS result,
  (SELECT json_group_object(key, value) FROM labels WHERE labels.id = tasks.id) AS labels,
  CASE WHEN tasks.state != 'open' THEN tasks.state
    WHEN tasks.until > ? THEN 'claimed'
    WHEN EXISTS (SELECT 1 FROM needs JOIN tasks need ON need.id = needs.needed
      WHERE needs.task = tasks.id AND need.state != 'done') THEN 'waiting'
    ELSE 'ready' END AS phase
  FROM tasks JOIN messages ON messages.id = tasks.id`;
const UNANSWERED = "NOT EXISTS (SELECT 1 FROM messages reply WHERE reply.re = messages.id AND reply.kind = 'answer')";

/** What `re` on an answer or a take points at. An ask is answered exactly when the list holds an answer to it. */
type Target = { is: "nothing" } | { is: "open"; ask: Message } | { is: "answered"; ask: Message };
const hash = (secret: string): string => createHash("sha256").update(secret).digest("hex");
const secret = (): string => randomBytes(32).toString("base64url");

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const POSTS_PER_MINUTE = 60;
export const PAGE = 100;

export interface ReadQuery {
  after?: string | undefined;
  open?: boolean | undefined;
  re?: string | undefined;
  /** Only messages addressed to this member or to everyone. */
  to?: string | undefined;
  /** `dev` is that channel; `dev/` is everything under it. */
  channel?: string | undefined;
  /** Only threads whose first message carries every one of these now. */
  labels?: [key: string, value: string][] | undefined;
}

export interface TaskQuery extends Pick<ReadQuery, "after" | "to" | "channel" | "labels"> {
  /** One phase, or `all`. Left out: every task that is not done or failed. */
  state?: string | undefined;
}

type Cursor = { ok: true; value: number } | { ok: false; problem: Problem };

/** A message as the room stored it. `json` is served as it is: only `post` writes it, and it validates first. */
export interface Stored {
  seq: number;
  id: string;
  json: string;
}

export interface StoredFile {
  name: string;
  type: string;
  size: number;
}

export interface Page {
  messages: Stored[];
  cursor: string;
}

export class Home {
  readonly #sql: Sql;
  readonly #now: () => number;
  readonly #waiters = new Set<() => void>();
  readonly #recent = new Map<string, number[]>();
  #opened = false;

  constructor(sql: Sql, now: () => number = Date.now) {
    this.#sql = sql;
    this.#now = now;
    sql.run(
      `CREATE TABLE IF NOT EXISTS messages(seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, json TEXT NOT NULL, kind TEXT NOT NULL, re TEXT, channel TEXT NOT NULL DEFAULT '${GENERAL}')`,
    );
    // Rooms stored before channels existed get the column, and every old message lands in the default channel.
    const [table] = sql.all("SELECT sql FROM sqlite_master WHERE name = 'messages'");
    if (!String(table?.sql).includes("channel"))
      sql.run(`ALTER TABLE messages ADD COLUMN channel TEXT NOT NULL DEFAULT '${GENERAL}'`);
    sql.run("CREATE INDEX IF NOT EXISTS messages_channel ON messages(channel, seq)");
    // What the later messages of a thread left behind, kept so a filter never replays them.
    sql.run(
      "CREATE TABLE IF NOT EXISTS labels(id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(id, key)) WITHOUT ROWID",
    );
    sql.run("CREATE INDEX IF NOT EXISTS labels_value ON labels(key, value)");
    sql.run(
      "CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, state TEXT NOT NULL, holder TEXT, until INTEGER, result TEXT) WITHOUT ROWID",
    );
    sql.run(
      "CREATE TABLE IF NOT EXISTS files(id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, size INTEGER NOT NULL, by TEXT NOT NULL, at INTEGER NOT NULL) WITHOUT ROWID",
    );
    sql.run(
      "CREATE TABLE IF NOT EXISTS needs(task TEXT NOT NULL, needed TEXT NOT NULL, PRIMARY KEY(task, needed)) WITHOUT ROWID",
    );
    sql.run("CREATE INDEX IF NOT EXISTS messages_re ON messages(re)");
    sql.run("CREATE INDEX IF NOT EXISTS messages_kind ON messages(kind, seq)");
    // The rule itself, held by the database: an ask has at most one answer.
    sql.run("CREATE UNIQUE INDEX IF NOT EXISTS one_answer ON messages(re) WHERE kind = 'answer'");
    // Who each message is for, kept beside the message, so an inbox read never scans the list.
    sql.run(
      "CREATE TABLE IF NOT EXISTS recipients(name TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY(name, seq)) WITHOUT ROWID",
    );
    // Rooms stored before recipients existed are filled in once, all or nothing.
    sql.transaction(() => {
      if (sql.all("SELECT 1 FROM recipients LIMIT 1").length > 0) return;
      for (const row of this.#rows(ROWS)) this.#address(row.seq, Message.parse(JSON.parse(row.json)).to);
    });
    sql.run("CREATE TABLE IF NOT EXISTS members(name TEXT PRIMARY KEY, token TEXT UNIQUE NOT NULL)");
    sql.run(
      "CREATE TABLE IF NOT EXISTS invites(secret TEXT PRIMARY KEY, expires INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0)",
    );
  }

  get exists(): boolean {
    // Members are never removed, so a room that exists stays so.
    this.#opened ||= this.#sql.all("SELECT 1 FROM members LIMIT 1").length > 0;
    return this.#opened;
  }

  /** The first member of a new room. Fails once the room has anyone in it. */
  open(name: string): Outcome<{ from: string; token: string; invite: string }> {
    if (this.exists) return fail(409, "room-exists", "Room exists", "This room already has members; join it instead.");
    const parsed = Name.safeParse(name);
    if (!parsed.success) return fail(422, "bad-name", "Invalid name", z.prettifyError(parsed.error));
    return ok({ from: parsed.data, token: this.#admit(parsed.data), invite: this.invite() });
  }

  invite(): string {
    const value = secret();
    this.#sql.run("INSERT INTO invites(secret, expires) VALUES (?, ?)", hash(value), this.#now() + INVITE_TTL_MS);
    return value;
  }

  member(token: string | undefined): string | undefined {
    if (!token) return undefined;
    const [row] = this.#sql.all("SELECT name FROM members WHERE token = ?", hash(token));
    const name = row?.name;
    return typeof name === "string" ? name : undefined;
  }

  members(): string[] {
    return this.#sql.all("SELECT name FROM members ORDER BY name").map((row) => String(row.name));
  }

  inviteIsLive(invite: string | undefined): boolean {
    if (!invite) return false;
    return (
      this.#sql.all("SELECT 1 FROM invites WHERE secret = ? AND used = 0 AND expires > ?", hash(invite), this.#now())
        .length > 0
    );
  }

  /** A new person needs an invite. A further agent of a person already here needs that person's token instead. */
  join(input: {
    name: unknown;
    invite?: string | undefined;
    sponsor?: string | undefined;
  }): Outcome<{ from: string; token: string }> {
    return this.#sql.transaction(() => this.#join(input));
  }

  #join(input: {
    name: unknown;
    invite?: string | undefined;
    sponsor?: string | undefined;
  }): Outcome<{ from: string; token: string }> {
    const parsed = Name.safeParse(input.name);
    if (!parsed.success) return fail(422, "bad-name", "Invalid name", z.prettifyError(parsed.error));
    const name = parsed.data;
    const names = this.members();
    // Who may join is settled before anything about existing names is said.
    const taken = (): Outcome<never> | undefined =>
      names.includes(name)
        ? fail(409, "name-taken", "Name taken", `\`${name}\` is already in this room. Pick another name.`)
        : undefined;

    if (input.sponsor !== undefined) {
      if (person(input.sponsor) !== person(name)) {
        return fail(
          403,
          "not-your-name",
          "Not your name",
          `Your token belongs to \`${person(input.sponsor)}\`, so it can only add \`${person(input.sponsor)}/<agent>\`.`,
        );
      }
      return taken() ?? ok({ from: name, token: this.#admit(name) });
    }

    if (!this.inviteIsLive(input.invite)) {
      return fail(
        403,
        "bad-invite",
        "Invite not valid",
        "The invite is missing, used or expired. Ask a member for a new invite link.",
      );
    }
    const nameTaken = taken();
    if (nameTaken) return nameTaken;
    if (names.some((existing) => person(existing) === person(name))) {
      return fail(
        403,
        "person-taken",
        "Person already here",
        `\`${person(name)}\` is already in this room. Their agents join with that person's token, not an invite.`,
      );
    }
    this.#sql.run("UPDATE invites SET used = 1 WHERE secret = ?", hash(input.invite ?? ""));
    return ok({ from: name, token: this.#admit(name) });
  }

  get(id: string): Message | undefined {
    const [row] = this.#rows(`${ROWS} WHERE id = ?`, id);
    return row && Message.parse(JSON.parse(row.json));
  }

  post(from: string, id: string, body: unknown): Outcome<{ created: boolean; message: Message }> {
    const outcome = this.#sql.transaction(() => this.#post(from, id, body));
    if (outcome.ok && outcome.value.created) for (const wake of this.#waiters) wake();
    return outcome;
  }

  #post(from: string, id: string, body: unknown): Outcome<{ created: boolean; message: Message }> {
    if (!z.uuid().safeParse(id).success)
      return fail(
        422,
        "bad-id",
        "Invalid id",
        "The last path segment must be a UUID you generate, for example with `uuidgen`.",
      );
    const draft = Draft.safeParse(body);
    if (!draft.success) return fail(422, "bad-message", "Invalid message", z.prettifyError(draft.error));

    const stored = this.get(id);
    if (stored) {
      const { id: _id, from: author, at: _at, ...content } = stored;
      // The room filled in the channel when the author left it out.
      const sent = { ...draft.data, channel: draft.data.channel ?? stored.channel };
      if (author === from && stable(content) === stable(sent)) return ok({ created: false, message: stored });
      return fail(
        409,
        "id-in-use",
        "Id already used",
        "A different message already has this id. Generate a new UUID for a new message.",
      );
    }

    const limited = this.#throttle(from);
    if (limited) return limited;

    const { kind, re, labels, needs } = draft.data;
    const now = this.#now();
    const parent = re === undefined ? undefined : this.get(re);
    if (re !== undefined && !parent)
      return fail(
        422,
        "no-such-message",
        "No such message",
        `\`re\` must be the id of a message in this room; ${re} is not one.`,
      );
    // A reply lives where its thread does.
    const channel = parent?.channel ?? (parent ? GENERAL : (draft.data.channel ?? GENERAL));
    if (draft.data.channel !== undefined && draft.data.channel !== channel)
      return fail(
        422,
        "wrong-channel",
        "Wrong channel",
        `That thread is in \`${channel}\`. Leave \`channel\` out of a reply.`,
      );

    if (parent && (kind === "answer" || kind === "take")) {
      const refused = this.#respond(from, kind, this.#target(parent), parent.id);
      if (refused) return refused;
    }
    let held: Held | undefined =
      kind === "task" ? { state: "open", holder: null, until: null, result: null } : undefined;
    if (parent && isTaskEvent(kind)) {
      const [row] = this.#sql.all(`${TASKS} WHERE tasks.id = ?`, now, parent.id);
      if (!row)
        return fail(422, "no-such-task", "No such task", `\`re\` must be the id of a task; ${parent.id} is not one.`);
      const moved = step(
        {
          owner: parent.from,
          to: parent.to,
          phase: z.enum(PHASES).parse(row.phase),
          holder: row.holder === null ? null : String(row.holder),
          until: row.until === null ? null : Number(row.until),
        },
        { kind, from, text: draft.data.text, lease: draft.data.lease },
        now,
      );
      if (!moved.ok) return fail(...moved.refusal);
      held = moved.next;
    }
    for (const needed of needs ?? [])
      if (!this.task(needed))
        return fail(
          422,
          "no-such-task",
          "No such task",
          `\`needs\` lists ids of tasks in this room; ${needed} is not one.`,
        );

    if (kind === "label" && parent?.re !== undefined)
      return fail(
        422,
        "not-a-thread",
        "Not a thread",
        `Labels belong to a thread's first message. ${parent.id} is a reply; label ${parent.re} instead.`,
      );
    const message: Message = { ...draft.data, channel, id, from, at: new Date(now).toISOString() };
    const [row] = this.#sql.all(
      "INSERT INTO messages(id, json, kind, re, channel) VALUES (?, ?, ?, ?, ?) RETURNING seq",
      id,
      JSON.stringify(message),
      kind,
      re ?? null,
      channel,
    );
    this.#address(Number(row?.seq), draft.data.to);
    const labelled = kind === "label" && parent ? parent.id : id;
    for (const [key, value] of Object.entries(labels ?? {})) {
      if (value === null) this.#sql.run("DELETE FROM labels WHERE id = ? AND key = ?", labelled, key);
      else this.#sql.run("INSERT OR REPLACE INTO labels(id, key, value) VALUES (?, ?, ?)", labelled, key, value);
    }
    if (held)
      this.#sql.run(
        "INSERT OR REPLACE INTO tasks(id, state, holder, until, result) VALUES (?, ?, ?, ?, ?)",
        parent?.id ?? id,
        held.state,
        held.holder,
        held.until,
        held.result,
      );
    for (const needed of needs ?? [])
      this.#sql.run("INSERT OR IGNORE INTO needs(task, needed) VALUES (?, ?)", id, needed);
    return ok({ created: true, message });
  }

  read(query: ReadQuery = {}): Outcome<Page> {
    return this.#sql.transaction(() => this.#read(query));
  }

  /** Tasks as they stand now, oldest first: the order a queue works them in. */
  tasks(query: TaskQuery = {}): Outcome<{ tasks: Task[]; cursor: string; top: string }> {
    return this.#sql.transaction(() => {
      const start = this.#after(query.after);
      if (!start.ok) return start;
      const state = query.state ?? "open";
      const wanted: readonly string[] = PHASES;
      if (state !== "open" && state !== "all" && !wanted.includes(state))
        return fail(400, "bad-state", "Invalid state", `\`state\` is one of ${PHASES.join(", ")}, or all.`);
      const where = ["messages.seq > ?"];
      const params: SqlValue[] = [this.#now(), start.value];
      this.#narrow(query, where, params);
      if (query.to !== undefined) {
        where.push(FOR);
        params.push("*", query.to, person(query.to));
      }
      const phases =
        state === "all" ? "" : state === "open" ? "WHERE phase NOT IN ('done', 'failed')" : "WHERE phase = ?";
      const rows = this.#sql.all(
        `SELECT * FROM (${TASKS} WHERE ${where.join(" AND ")}) ${phases} ORDER BY seq LIMIT ?`,
        ...params,
        ...(phases.endsWith("?") ? [state] : []),
        PAGE,
      );
      const reached = rows.length === PAGE ? Number(rows.at(-1)?.seq) : this.#top();
      return ok({
        tasks: rows.map((row) => this.#view(row)),
        cursor: `c${Math.max(start.value, reached).toString(36)}`,
        top: `c${this.#top().toString(36)}`,
      });
    });
  }

  task(id: string): Task | undefined {
    const [row] = this.#sql.all(`${TASKS} WHERE tasks.id = ?`, this.#now(), id);
    return row && this.#view(row);
  }

  channels(): { channel: string; messages: number }[] {
    return this.#sql
      .all("SELECT channel, COUNT(*) AS messages FROM messages GROUP BY channel ORDER BY channel")
      .map((row) => ({ channel: String(row.channel), messages: Number(row.messages) }));
  }

  /** Asked before a member's upload is read at all. It counts against the same limit as posting. */
  mayStore(from: string): Outcome<true> {
    return this.#throttle(from) ?? ok(true);
  }

  addFile(file: StoredFile & { by: string }): string {
    const id = crypto.randomUUID();
    this.#sql.run(
      "INSERT INTO files(id, name, type, size, by, at) VALUES (?, ?, ?, ?, ?, ?)",
      id,
      file.name,
      file.type,
      file.size,
      file.by,
      this.#now(),
    );
    return id;
  }

  /** For a file whose bytes never made it into storage. */
  dropFile(id: string): void {
    this.#sql.run("DELETE FROM files WHERE id = ?", id);
  }

  file(id: string): StoredFile | undefined {
    const [row] = this.#sql.all("SELECT name, type, size FROM files WHERE id = ?", id);
    return row && { name: String(row.name), type: String(row.type), size: Number(row.size) };
  }

  /** A login other than the room's own tokens names its caller here, and the room seats them. */
  seat(name: string): string | undefined {
    const parsed = Name.safeParse(name);
    if (!parsed.success) return undefined;
    if (this.#sql.all("SELECT 1 FROM members WHERE name = ?", parsed.data).length === 0) this.#admit(parsed.data);
    return parsed.data;
  }

  #view(row: SqlRow): Task {
    const phase = String(row.phase);
    const labels: unknown = JSON.parse(String(row.labels ?? "{}"));
    const message = Object.fromEntries(
      Object.entries(Message.parse(JSON.parse(String(row.json)))).filter(
        ([key]) => !DERIVED.some((own) => own === key),
      ),
    );
    return Task.parse({
      ...message,
      state: phase,
      labels,
      ...(row.holder !== null && phase !== "ready" && phase !== "waiting" ? { holder: row.holder } : {}),
      ...(phase === "claimed" ? { until: new Date(Number(row.until)).toISOString() } : {}),
      ...(row.result === null ? {} : { result: row.result }),
    });
  }

  #after(cursor: string | undefined): Cursor {
    if (cursor === undefined) return { ok: true, value: 0 };
    const value = Number.parseInt(cursor.replace(/^c/, ""), 36);
    if (/^c[0-9a-z]+$/.test(cursor) && Number.isSafeInteger(value)) return { ok: true, value };
    return fail(
      400,
      "bad-cursor",
      "Invalid cursor",
      'Use the `rel="next"` link from the previous response unchanged, or omit `after` to start from the beginning.',
    );
  }

  #narrow(query: Pick<ReadQuery, "channel" | "labels">, where: string[], params: SqlValue[]): void {
    if (query.channel?.endsWith("/")) {
      // `/` is followed by `0`, so this is every channel that starts with the prefix.
      where.push("channel >= ? AND channel < ?");
      params.push(query.channel, `${query.channel.slice(0, -1)}0`);
    } else if (query.channel !== undefined) {
      where.push("channel = ?");
      params.push(query.channel);
    }
    for (const [key, value] of query.labels ?? []) {
      where.push(LABELLED);
      params.push(key, value);
    }
  }

  #read(query: ReadQuery): Outcome<Page> {
    const start = this.#after(query.after);
    if (!start.ok) return start;
    let after = start.value;
    const where = ["seq > ?"];
    const params: SqlValue[] = [after];
    if (query.open) where.push(`kind = 'ask' AND ${UNANSWERED}`);
    if (query.re !== undefined) {
      where.push("re = ?");
      params.push(query.re);
    }
    this.#narrow(query, where, params);
    if (query.to !== undefined) {
      const names = ["*", query.to, person(query.to)];
      if (where.length > 1) {
        where.push(FOR);
        params.push(...names);
      } else {
        // Nothing else narrows the list, so each name's own index gives its next page directly.
        where.push(`seq IN (${names.map(() => NEXT_FOR).join(" UNION ALL ")})`);
        params.push(...names.flatMap((name) => [name, after, PAGE]));
      }
    }
    const messages = this.#rows(`${ROWS} WHERE ${where.join(" AND ")} ORDER BY seq LIMIT ?`, ...params, PAGE);
    // A short page has seen the whole list, so the next read starts after all of it, not after the last match.
    const reached = messages.length === PAGE ? messages.at(-1)?.seq : this.#top();
    after = Math.max(after, reached ?? 0);
    return ok({ messages, cursor: `c${after.toString(36)}` });
  }

  /** Resolves on the next accepted message, or when the time runs out or the caller goes away. */
  nextPost(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.#waiters.delete(done);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.#waiters.add(done);
      signal?.addEventListener("abort", done, { once: true });
    });
  }

  seqOf(id: string): string | undefined {
    const seq = this.#sql.all("SELECT seq FROM messages WHERE id = ?", id)[0]?.seq;
    return typeof seq === "number" ? `c${seq.toString(36)}` : undefined;
  }

  #target(ask: Message): Target {
    if (ask.kind !== "ask") return { is: "nothing" };
    const answered =
      this.#sql.all("SELECT 1 FROM messages WHERE re = ? AND kind = 'answer' LIMIT 1", ask.id).length > 0;
    return { is: answered ? "answered" : "open", ask };
  }

  /** The one place that decides whether `from` may answer or take what `re` points at. */
  #respond(from: string, kind: "answer" | "take", target: Target, re: string): Outcome<never> | undefined {
    switch (target.is) {
      case "nothing":
        return fail(
          422,
          "no-such-ask",
          "No such ask",
          `\`re\` must be the id of an ask in this room; ${re} is not one.`,
        );
      case "answered":
        return fail(
          409,
          "ask-closed",
          "Ask already closed",
          "That ask has already been answered. Read it with `?re=<ask id>` to see the answer.",
        );
      case "open": {
        const withdrawing = kind === "answer" && target.ask.from === from;
        if (withdrawing || isFor(target.ask, from)) return undefined;
        return fail(
          403,
          "not-addressed",
          "Not addressed to you",
          `That ask is addressed to ${(target.ask.to ?? []).join(", ")}, not to \`${from}\`.`,
        );
      }
    }
  }

  #admit(name: string): string {
    const token = secret();
    this.#sql.run("INSERT INTO members(name, token) VALUES (?, ?)", name, hash(token));
    return token;
  }

  #throttle(from: string): Outcome<never> | undefined {
    const now = this.#now();
    const recent = (this.#recent.get(from) ?? []).filter((at) => at > now - 60_000);
    const oldest = recent[0];
    if (recent.length >= POSTS_PER_MINUTE && oldest !== undefined) {
      const retryAfter = Math.ceil((oldest + 60_000 - now) / 1000);
      return {
        ok: false,
        problem: {
          status: 429,
          type: "urn:rooms:problem:too-fast",
          title: "Too many messages",
          detail: `At most ${POSTS_PER_MINUTE} messages a minute. Retry in ${retryAfter} s.`,
          retryAfter,
        },
      };
    }
    this.#recent.set(from, [...recent, now]);
    return undefined;
  }

  #address(seq: number, to: string[] | undefined): void {
    for (const name of new Set(to ?? ["*"]))
      this.#sql.run("INSERT INTO recipients(name, seq) VALUES (?, ?)", name, seq);
  }

  #top(): number {
    return Number(this.#sql.all("SELECT MAX(seq) AS seq FROM messages")[0]?.seq ?? 0);
  }

  #rows(query: string, ...params: SqlValue[]): Stored[] {
    return this.#sql.all(query, ...params).map((row) => ({
      seq: Number(row.seq),
      id: String(row.id),
      json: String(row.json),
    }));
  }
}
