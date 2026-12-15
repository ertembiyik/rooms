import type { SqlRow, SqlValue } from "./home.ts";
import { Home } from "./home.ts";
import type { Blobs } from "./http.ts";
import { ROOM_ID, handleRoom, mayOpen, newRoomId, noSuchRoom } from "./http.ts";

// The few parts of the Workers runtime this file touches, so the rest of the code needs no Workers types.
interface ObjectState {
  storage: {
    sql: { exec(query: string, ...bindings: SqlValue[]): { toArray(): SqlRow[] } };
    transactionSync<T>(work: () => T): T;
  };
}
interface Env {
  /** Secret. When set, only its holders may open rooms on this deployment. */
  ROOMS_KEY?: string;
  ROOMS: { idFromName(name: string): unknown; get(id: unknown): { fetch(request: Request): Promise<Response> } };
  /** An R2 bucket. Without the binding the deployment stores no files. */
  FILES?: {
    put(key: string, value: Uint8Array, options: { httpMetadata: { contentType: string } }): Promise<unknown>;
    get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
  };
}

const r2Blobs = (bucket: NonNullable<Env["FILES"]>): Blobs => ({
  put: async (key, bytes, type) => void (await bucket.put(key, bytes, { httpMetadata: { contentType: type } })),
  get: async (key) => {
    const object = await bucket.get(key);
    return object ? new Uint8Array(await object.arrayBuffer()) : undefined;
  },
});

const OPENING = "x-rooms-opening";

/** One room: its SQLite storage is the home, and requests waiting for news wait inside this object. */
export class RoomObject {
  readonly #sql: ObjectState["storage"]["sql"];
  readonly #state: ObjectState;
  readonly #blobs: Blobs | undefined;
  #home: Home | undefined;

  constructor(state: ObjectState, env: Env) {
    this.#state = state;
    this.#blobs = env.FILES && r2Blobs(env.FILES);
    this.#sql = state.storage.sql;
  }

  fetch(request: Request): Promise<Response> | Response {
    const url = new URL(request.url);
    const id = url.pathname.split("/")[2] ?? "";
    // A room that was never opened is not given storage just because someone asked for its URL.
    const opened = this.#sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'members'").toArray().length > 0;
    if (!opened && !request.headers.has(OPENING)) return noSuchRoom();
    this.#home ??= new Home({
      run: (query, ...params) => void this.#sql.exec(query, ...params),
      all: (query, ...params) => this.#sql.exec(query, ...params).toArray(),
      transaction: (work) => this.#state.storage.transactionSync(work),
    });
    if (!this.#home.exists && !request.headers.has(OPENING)) return noSuchRoom();
    return handleRoom(request, this.#home, `${url.origin}/r/${id}`, { blobs: this.#blobs });
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const opening = request.method === "POST" && url.pathname === "/r";
    const [, prefix, id = opening ? newRoomId() : ""] = url.pathname.split("/");
    // Only this Worker may say a room is being opened.
    if (prefix !== "r" || !ROOM_ID.test(id) || request.headers.has(OPENING)) return noSuchRoom();
    const room = env.ROOMS.get(env.ROOMS.idFromName(id));
    if (opening) {
      const refused = mayOpen(request, env.ROOMS_KEY);
      if (refused) return refused;
      return room.fetch(
        new Request(`${url.origin}/r/${id}`, {
          method: "POST",
          headers: { [OPENING]: "1" },
          body: await request.text(),
        }),
      );
    }
    return room.fetch(request);
  },
};
