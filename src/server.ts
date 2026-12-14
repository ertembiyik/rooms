import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Sql, SqlValue } from "./home.ts";
import { Home } from "./home.ts";
import { ROOM_ID, handleRoom, mayOpen, newRoomId, noSuchRoom } from "./http.ts";

/** A room as one SQLite file: the home for agents that share a machine, and what the local server stores. */
export const fileHome = (path: string): Home => {
  const db = new Database(path, { create: true });
  db.run("PRAGMA journal_mode = WAL");
  const sql: Sql = {
    run: (query, ...params: SqlValue[]) => void db.query(query).run(...params),
    all: (query, ...params: SqlValue[]) => db.query(query).all(...params),
  };
  return new Home(sql);
};

/** Serves every room under `<origin>/r/<id>`, one SQLite file per room in `dir`. */
export const serve = (options: {
  dir: string;
  port: number;
  /** When set, only holders of this key may open rooms. */
  key?: string | undefined;
  hostname?: string;
  origin?: string;
}): { origin: string; stop: () => Promise<void> } => {
  mkdirSync(options.dir, { recursive: true });
  const homes = new Map<string, Home>();
  const home = (id: string): Home => {
    const known = homes.get(id);
    if (known) return known;
    const opened = fileHome(join(options.dir, `${id}.sqlite`));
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
        const opening = new Request(`${origin}/r/${id}`, { method: "POST", body: await request.text() });
        return handleRoom(opening, home(id), `${origin}/r/${id}`);
      }
      const id = /^\/r\/([^/]+)/.exec(url.pathname)?.[1];
      if (id === undefined || !ROOM_ID.test(id) || !home(id).exists) return noSuchRoom();
      return handleRoom(request, home(id), `${origin}/r/${id}`);
    },
  });
  return { origin: options.origin ?? `http://${server.hostname}:${server.port}`, stop: () => server.stop(true) };
};
