import { z } from "zod";
import type { Attachment, KINDS } from "./message.ts";
import { Message, Task } from "./message.ts";

const Problem = z.looseObject({ status: z.number(), title: z.string(), detail: z.string() });

export class RoomError extends Error {
  constructor(
    readonly status: number,
    readonly title: string,
    detail: string,
  ) {
    super(detail);
  }
}

const parse = async <T>(response: Response, schema: z.ZodType<T>): Promise<T> => {
  const text = await response.text();
  // A proxy in front of a room may answer with something that is not JSON at all.
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new RoomError(response.status, response.statusText, text.slice(0, 500) || "The room sent an empty reply.");
  }
  if (!response.ok) {
    const problem = Problem.safeParse(body);
    throw problem.success
      ? new RoomError(problem.data.status, problem.data.title, problem.data.detail)
      : new RoomError(response.status, response.statusText, text.slice(0, 500));
  }
  return schema.parse(body);
};

const Joined = z.object({ from: z.string(), token: z.string() });
const NEXT = /<([^>]+)>;\s*rel="next"/;
const MONITOR = /<([^>]+)>;\s*rel="monitor"/;

export interface Page {
  messages: Message[];
  /** Request this later to get only what is new. */
  next: string;
}

export interface Send {
  text: string;
  to?: string[];
  id?: string;
  /** The message this replies to. On `say` it answers nothing; it only joins the thread. */
  re?: string;
  /** Where a new thread goes. A reply is always in its thread's channel. */
  channel?: string;
  labels?: Record<string, string>;
  /** Links to things outside the list; `upload` makes one for a file. */
  attachments?: Attachment[];
}

/** The whole protocol from the caller's side: two reads and one write, plus joining. */
export class Room {
  constructor(
    readonly url: string,
    readonly token: string,
  ) {}

  static async create(
    origin: string,
    name: string,
    key?: string,
  ): Promise<{ room: string; from: string; token: string; invite: string }> {
    const response = await fetch(`${origin}/r`, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify({ name }),
    });
    return parse(response, Joined.extend({ room: z.string(), invite: z.string() }));
  }

  /** `link` is an invite link: the room URL with `?invite=…`. */
  static async join(link: string, name: string): Promise<{ room: string; from: string; token: string }> {
    const url = new URL(link);
    const invite = url.searchParams.get("invite");
    const room = `${url.origin}${url.pathname.replace(/\/$/, "")}`;
    const response = await fetch(`${room}/join`, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ invite, name }),
    });
    return { room, ...(await parse(response, Joined)) };
  }

  async members(): Promise<string[]> {
    return (await parse(await fetch(`${this.url}/members`, this.#with()), z.array(z.object({ name: z.string() })))).map(
      (member) => member.name,
    );
  }

  async invite(): Promise<string> {
    return (
      await parse(await fetch(`${this.url}/invites`, this.#with({ method: "POST" })), z.object({ url: z.string() }))
    ).url;
  }

  /** One message by id. */
  async get(id: string): Promise<Message> {
    return parse(await fetch(`${this.url}/messages/${id}`, this.#with()), Message);
  }

  /** `from` is a `next` link from an earlier page, or a query such as `?open=true&to=me`. */
  async read(from = "", options: { wait?: number; signal?: AbortSignal } = {}): Promise<Page> {
    const url = from.startsWith("?") || from === "" ? `${this.url}/messages${from}` : this.#mine(from);
    const response = await fetch(
      url,
      this.#with({
        headers: options.wait ? { prefer: `wait=${options.wait}` } : {},
        ...(options.signal ? { signal: options.signal } : {}),
      }),
    );
    const messages = await parse(response, z.array(Message));
    const next = NEXT.exec(response.headers.get("link") ?? "")?.[1];
    if (next === undefined) throw new RoomError(502, "No next link", 'The room answered without a `rel="next"` link.');
    return { messages, next: this.#mine(new URL(next, url).href) };
  }

  say(input: Send): Promise<Message> {
    return this.#put({ kind: "say", ...input });
  }

  ask(input: Send): Promise<Message> {
    return this.#put({ kind: "ask", ...input });
  }

  answer(re: string, input: Send): Promise<Message> {
    return this.#put({ kind: "answer", ...input, re });
  }

  take(re: string, input: Send): Promise<Message> {
    return this.#put({ kind: "take", ...input, re });
  }

  /** Work for someone to claim. `needs` holds it back until those tasks are done. */
  task(input: Send & { needs?: string[] }): Promise<Message> {
    return this.#put({ kind: "task", ...input });
  }

  /** Holds a task for `lease` seconds; the holder claims again to keep it. */
  claim(re: string, input: { text?: string; lease?: number } = {}): Promise<Message> {
    return this.#put({ kind: "claim", text: "On it.", ...input, re });
  }

  release(re: string, text = "Released."): Promise<Message> {
    return this.#put({ kind: "release", text, re });
  }

  done(re: string, text: string, attachments?: Attachment[]): Promise<Message> {
    return this.#put({ kind: "done", text, re, ...(attachments ? { attachments } : {}) });
  }

  fail(re: string, text: string): Promise<Message> {
    return this.#put({ kind: "fail", text, re });
  }

  /** Sets labels on a thread's first message; null removes one. */
  label(re: string, labels: Record<string, string | null>): Promise<Message> {
    const text = Object.entries(labels)
      .map(([key, value]) => (value === null ? `-${key}` : `${key}=${value}`))
      .join(" ");
    return this.#put({ kind: "label", text, labels, re });
  }

  /**
   * Tasks as they stand now. `from` is a query such as `?state=ready`, or `next` from an earlier page.
   * `watch` returns when anything in the room changes after this answer.
   */
  async tasks(from = ""): Promise<{ tasks: Task[]; next: string; watch: string }> {
    const url = from.startsWith(this.url) ? this.#mine(from, "tasks") : `${this.url}/tasks${from}`;
    const response = await fetch(url, this.#with());
    const tasks = await parse(response, z.array(Task));
    const links = response.headers.get("link") ?? "";
    const next = NEXT.exec(links)?.[1];
    const watch = MONITOR.exec(links)?.[1];
    if (next === undefined) throw new RoomError(502, "No next link", 'The room answered without a `rel="next"` link.');
    if (watch === undefined)
      throw new RoomError(502, "No monitor link", 'The room answered without a `rel="monitor"` link.');
    return { tasks, next: this.#mine(next, "tasks"), watch: this.#mine(watch) };
  }

  async taskById(id: string): Promise<Task> {
    return parse(await fetch(`${this.url}/tasks/${id}`, this.#with()), Task);
  }

  /** Stores a file in the room and returns what to put in a message's `attachments`. */
  async upload(bytes: Uint8Array, file: { name: string; type?: string }): Promise<Attachment> {
    const response = await fetch(
      `${this.url}/files?name=${encodeURIComponent(file.name)}`,
      this.#with({ method: "POST", headers: { "content-type": file.type ?? "application/octet-stream" }, body: bytes }),
    );
    return parse(response, z.object({ url: z.string(), title: z.string(), type: z.string(), size: z.number() }));
  }

  /** The bytes of a file this room keeps. Any other URL is refused: the token goes nowhere else. */
  async download(url: string): Promise<Uint8Array> {
    // Compared after parsing, so `..` or an odd spelling cannot make another address look like this room's.
    const parsed = URL.canParse(url) ? new URL(url) : undefined;
    const id = parsed?.href.startsWith(`${this.url}/files/`) ? parsed.href.slice(`${this.url}/files/`.length) : "";
    if (!z.uuid().safeParse(id).success)
      throw new RoomError(400, "Not this room's file", `${url} is not a file kept by this room. Open it another way.`);
    const response = await fetch(`${this.url}/files/${id}`, this.#with());
    if (!response.ok) await parse(response, z.never());
    return new Uint8Array(await response.arrayBuffer());
  }

  async channels(): Promise<{ channel: string; messages: number }[]> {
    return parse(
      await fetch(`${this.url}/channels`, this.#with()),
      z.array(z.object({ channel: z.string(), messages: z.number() })),
    );
  }

  /**
   * The page at `from`, waiting up to `timeoutMs` for it to have something in it.
   * The room's event stream is only the signal that there is news; the list is always read with GET.
   */
  async next(from: string, options: { timeoutMs: number; signal?: AbortSignal }): Promise<Page> {
    const signal = options.signal ? { signal: options.signal } : {};
    let page = await this.read(from, signal);
    if (page.messages.length > 0 || options.timeoutMs <= 0) return page;
    const until = AbortSignal.any([
      AbortSignal.timeout(options.timeoutMs),
      ...(options.signal ? [options.signal] : []),
    ]);
    while (page.messages.length === 0 && !until.aborted) {
      await this.#news(page.next, until);
      if (!until.aborted) page = await this.read(page.next, signal);
    }
    return page;
  }

  /** The place after everything the room holds now. */
  async tail(from = "", signal?: AbortSignal): Promise<string> {
    const options = signal ? { signal } : {};
    let page = await this.read(from, options);
    while (page.messages.length > 0) page = await this.read(page.next, options);
    return page.next;
  }

  /** Every page from `from` onward, as it arrives, until the signal aborts. */
  async *follow(from: string, signal: AbortSignal): AsyncGenerator<Page> {
    let place = from;
    while (!signal.aborted) {
      const page = await this.next(place, { timeoutMs: 24 * 60 * 60 * 1000, signal });
      place = page.next;
      if (page.messages.length > 0) yield page;
    }
  }

  /** Waits for the answer to an ask. Safe to call again after a restart: it needs only the ask's id. */
  async answerTo(ask: string, options: { timeoutMs: number; signal?: AbortSignal }): Promise<Message | undefined> {
    const deadline = Date.now() + options.timeoutMs;
    let from = `?re=${ask}`;
    for (;;) {
      const page = await this.next(from, { ...options, timeoutMs: deadline - Date.now() });
      const answer = page.messages.find((message) => message.kind === "answer");
      if (answer || page.messages.length === 0) return answer;
      from = page.next;
    }
  }

  /** Resolves when the stream at `place` carries a message, or `until` aborts. */
  async #news(place: string, until: AbortSignal): Promise<void> {
    const connection = new AbortController();
    const hangUp = (): void => connection.abort();
    until.addEventListener("abort", hangUp, { once: true });
    try {
      const response = await fetch(
        place,
        this.#with({ headers: { accept: "text/event-stream" }, signal: connection.signal }),
      );
      if (!response.ok || !response.body) throw new RoomError(response.status, "No stream", await response.text());
      const decoder = new TextDecoder();
      // Enough of the previous chunk to see a `data:` that was split across two.
      let carry = "";
      const reader = response.body.getReader();
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
        const seen = carry + decoder.decode(z.instanceof(Uint8Array).parse(chunk.value), { stream: true });
        if (/^data:/m.test(seen)) return;
        carry = seen.slice(-5);
      }
    } catch (error) {
      if (until.aborted) return;
      // A dropped or refused stream is retried by the caller's next read; pause so a dead server is not hammered.
      if (error instanceof RoomError && error.status < 500) throw error;
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 1000);
      });
    } finally {
      until.removeEventListener("abort", hangUp);
      connection.abort();
    }
  }

  async #put({
    id = crypto.randomUUID(),
    ...draft
  }: Omit<Send, "labels"> & {
    kind: (typeof KINDS)[number];
    labels?: Record<string, string | null>;
    lease?: number;
    needs?: string[];
  }): Promise<Message> {
    const response = await fetch(
      `${this.url}/messages/${id}`,
      this.#with({ method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(draft) }),
    );
    return parse(response, Message);
  }

  /** The token goes only to this room's own list, whatever link a response carries. */
  #mine(link: string, list: "messages" | "tasks" = "messages"): string {
    if (link === `${this.url}/${list}` || link.startsWith(`${this.url}/${list}?`)) return link;
    throw new RoomError(502, "Foreign link", `The room pointed at ${link}, which is not its own ${list} list.`);
  }

  /** A request that carries the token. It follows no redirect, which could take the token somewhere else. */
  #with(init: Omit<RequestInit, "headers"> & { headers?: Record<string, string> } = {}): RequestInit {
    return { ...init, redirect: "error", headers: { ...init.headers, authorization: `Bearer ${this.token}` } };
  }
}
