import { z } from "zod";
import { Message } from "./message.ts";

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
  if (!response.ok) {
    const problem = Problem.safeParse(JSON.parse(text || "{}"));
    throw problem.success
      ? new RoomError(problem.data.status, problem.data.title, problem.data.detail)
      : new RoomError(response.status, response.statusText, text);
  }
  return schema.parse(JSON.parse(text));
};

const Joined = z.object({ from: z.string(), token: z.string() });
const NEXT = /<([^>]+)>;\s*rel="next"/;

export interface Page {
  messages: Message[];
  /** Request this later to get only what is new. */
  next: string;
}

export interface Send {
  text: string;
  to?: string[];
  id?: string;
  /** On `say`: the ask this refers to, without answering it. */
  re?: string;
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
  ): Promise<{ room: string; from: string; token: string; invite: string }> {
    const response = await fetch(`${origin}/r`, {
      method: "POST",
      headers: { "content-type": "application/json" },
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
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ invite, name }),
    });
    return { room, ...(await parse(response, Joined)) };
  }

  async describe(): Promise<string> {
    return (await fetch(this.url, { headers: this.#headers() })).text();
  }

  async members(): Promise<string[]> {
    return (
      await parse(
        await fetch(`${this.url}/members`, { headers: this.#headers() }),
        z.array(z.object({ name: z.string() })),
      )
    ).map((member) => member.name);
  }

  async invite(): Promise<string> {
    return (
      await parse(
        await fetch(`${this.url}/invites`, { method: "POST", headers: this.#headers() }),
        z.object({ url: z.string() }),
      )
    ).url;
  }

  /** `from` is a `next` link from an earlier page, or a query such as `?open=true&to=me`. */
  async read(from = "", options: { wait?: number; signal?: AbortSignal } = {}): Promise<Page> {
    const url = from.startsWith("http") ? from : `${this.url}/messages${from}`;
    const response = await fetch(url, {
      headers: { ...this.#headers(), ...(options.wait ? { prefer: `wait=${options.wait}` } : {}) },
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const messages = await parse(response, z.array(Message));
    const next = NEXT.exec(response.headers.get("link") ?? "")?.[1];
    if (next === undefined) throw new RoomError(502, "No next link", 'The room answered without a `rel="next"` link.');
    return { messages, next };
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

  /** Waits for the answer to an ask. Safe to call again after a restart: it needs only the ask's id. */
  async answerTo(ask: string, options: { timeoutMs: number; signal?: AbortSignal }): Promise<Message | undefined> {
    const deadline = Date.now() + options.timeoutMs;
    let from = `?re=${ask}`;
    for (;;) {
      const left = Math.ceil((deadline - Date.now()) / 1000);
      const page = await this.read(from, {
        wait: Math.max(Math.min(left, 30), 0),
        ...(options.signal ? { signal: options.signal } : {}),
      });
      const answer = page.messages.find((message) => message.kind === "answer");
      if (answer || left <= 0) return answer;
      from = page.next;
    }
  }

  async #put({ id = crypto.randomUUID(), ...draft }: Send & { kind: Message["kind"] }): Promise<Message> {
    const response = await fetch(`${this.url}/messages/${id}`, {
      method: "PUT",
      headers: { ...this.#headers(), "content-type": "application/json" },
      body: JSON.stringify(draft),
    });
    return parse(response, Message);
  }

  #headers(): Record<string, string> {
    return { authorization: `Bearer ${this.token}` };
  }
}
