import { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Sql, SqlRow, SqlValue } from "./home.ts";
import { Home } from "./home.ts";
import type { Blobs, Login } from "./http.ts";
import { ROOM_ID, handleRoom, mayOpen, newRoomId, noSuchRoom } from "./http.ts";

/** A room as one SQLite file: the home for agents that share a machine, and what the local server stores. */
export const fileHome = (path: string): Home => {
  const db = new Database(path, { create: true });
  db.run("PRAGMA journal_mode = WAL");
  // Another process sharing the file is waited for, not failed on.
  db.run("PRAGMA busy_timeout = 5000");
  const sql: Sql = {
    run: (query, ...params: SqlValue[]) => void db.query(query).run(...params),
    all: (query, ...params: SqlValue[]) => db.query<SqlRow, SqlValue[]>(query).all(...params),
    // Immediate, so two processes sharing the file cannot both check and then both write.
    transaction: (work) => db.transaction(work).immediate(),
  };
  return new Home(sql);
};

/** Files as plain files under `dir`, one folder per room. */
export const diskBlobs = (dir: string): Blobs => ({
  put: async (key, bytes) => {
    mkdirSync(dirname(join(dir, key)), { recursive: true });
    await Bun.write(join(dir, key), bytes);
  },
  get: async (key) => {
    const file = Bun.file(join(dir, key));
    return (await file.exists()) ? file.bytes() : undefined;
  },
});

/** Serves every room under `<origin>/r/<id>`, one SQLite file per room in `dir`. */
export const serve = (options: {
  dir: string;
  port: number;
  /** When set, only holders of this key may open rooms. */
  key?: string | undefined;
  hostname?: string;
  origin?: string;
  /** Who a request is from, when the host has a login of its own. Default: the room's tokens. */
  login?: Login;
  /** Where files go. Default: a `files` folder beside the rooms. */
  blobs?: Blobs;
}): { origin: string; stop: () => Promise<void> } => {
  mkdirSync(options.dir, { recursive: true });
  const homes = new Map<string, Home>();
  const host = { login: options.login, blobs: options.blobs ?? diskBlobs(join(options.dir, "files")) };
  // Only an opened room has a file, so a guessed id costs nothing on disk.
  const home = (id: string, opening = false): Home | undefined => {
    const known = homes.get(id);
    if (known) return known;
    const path = join(options.dir, `${id}.sqlite`);
    if (!opening && !existsSync(path)) return undefined;
    const opened = fileHome(path);
    homes.set(id, opened);
    return opened;
  };

  const server = Bun.serve({
    port: options.port,
    hostname: options.hostname ?? "127.0.0.1",
    idleTimeout: 120,
    fetch: async (request) => {
      const url = new URL(request.url);
      const origin = options.origin ?? url.origin;
      if (request.method === "POST" && url.pathname === "/r") {
        const refused = mayOpen(request, options.key);
        if (refused) return refused;
        const id = newRoomId();
        // A host's own login reads the opener from the request; the host key in `authorization` stays behind.
        const headers = new Headers(request.headers);
        headers.delete("authorization");
        const opening = new Request(`${origin}/r/${id}`, { method: "POST", headers, body: await request.text() });
        const created = home(id, true);
        return created ? handleRoom(opening, created, `${origin}/r/${id}`, host) : noSuchRoom();
      }
      const id = /^\/r\/([^/]+)/.exec(url.pathname)?.[1];
      const room = id !== undefined && ROOM_ID.test(id) ? home(id) : undefined;
      return room?.exists ? handleRoom(request, room, `${origin}/r/${id}`, host) : noSuchRoom();
    },
  });
  return { origin: options.origin ?? `http://${server.hostname}:${server.port}`, stop: () => server.stop(true) };
};
