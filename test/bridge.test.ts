import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryState } from "@chat-adapter/state-memory";
import { createTelegramAdapter } from "@chat-adapter/telegram";
import { Chat, ConsoleLogger } from "chat";
import { z } from "zod";
import { bridge } from "../src/bridge.ts";
import { Room } from "../src/client.ts";
import { serve } from "../src/server.ts";

const CHAT_ID = -1001;
const sent: { message_id: number; text: string }[] = [];
const updates: unknown[] = [];
let updateId = 0;

// The parts of the platform's bot API the adapter calls in polling mode; the real adapter runs against it.
const platform = Bun.serve({
  port: 0,
  fetch: async (request) => {
    const method = new URL(request.url).pathname.split("/").at(-1);
    const body = z.object({ text: z.string().optional() }).parse(request.method === "POST" ? await request.json() : {});
    const result = (value: unknown): Response => Response.json({ ok: true, result: value });
    if (method === "getMe") return result({ id: 1, is_bot: true, first_name: "Bridge", username: "bridge_bot" });
    if (method === "getUpdates") {
      await Bun.sleep(20);
      return result(updates.splice(0));
    }
    if (method === "sendMessage") {
      const message = { message_id: 500 + sent.length, text: body.text ?? "" };
      sent.push(message);
      return result({
        ...message,
        date: 0,
        chat: { id: CHAT_ID, type: "group" },
        from: { id: 1, is_bot: true, first_name: "Bridge" },
      });
    }
    return result(true);
  },
});

const typed = (text: string, replyTo?: number): void => {
  updateId += 1;
  updates.push({
    update_id: updateId,
    message: {
      message_id: 100 + updateId,
      date: 0,
      text,
      chat: { id: CHAT_ID, type: "group" },
      from: { id: 7, is_bot: false, first_name: "Dana" },
      ...(replyTo === undefined
        ? {}
        : {
            reply_to_message: {
              message_id: replyTo,
              date: 0,
              chat: { id: CHAT_ID, type: "group" },
              from: { id: 1, is_bot: true, first_name: "Bridge" },
            },
          }),
    },
  });
};

const until = async <T>(read: () => T | undefined | Promise<T | undefined>): Promise<T> => {
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    await Bun.sleep(20);
  }
};

let server: ReturnType<typeof serve>;
let agent: Room;
let running: { stop: () => void };
let chat: Chat;

beforeAll(async () => {
  server = serve({ dir: mkdtempSync(join(tmpdir(), "rooms-")), port: 0 });
  const created = await Room.create(server.origin, "sam/agent");
  agent = new Room(created.room, created.token);
  const seat = await Room.join(created.invite, "chat/bridge");

  const telegram = createTelegramAdapter({
    botToken: "1:test",
    apiUrl: `http://127.0.0.1:${platform.port}`,
    mode: "polling",
    logger: new ConsoleLogger("silent"),
    longPolling: { timeout: 0, retryDelayMs: 10 },
  });
  chat = new Chat({ userName: "bridge_bot", adapters: { telegram }, state: createMemoryState(), logger: "silent" });
  running = bridge(chat, `telegram:${CHAT_ID}`, new Room(seat.room, seat.token), seat.from);
  await chat.initialize();
});
afterAll(async () => {
  running.stop();
  await chat.shutdown();
  await platform.stop(true);
  await server.stop();
});

test("what an agent posts in the room appears in the chat", async () => {
  await agent.say({ text: "Deploying at five" });
  const line = await until(() => sent.find((message) => message.text.includes("Deploying at five")));
  expect(line.text).toContain("sam/agent");
});

test("what a person types in the chat appears in the room, with their name", async () => {
  typed("Sounds good");
  const message = await until(async () =>
    (await agent.read()).messages.find((entry) => entry.text.includes("Sounds good")),
  );
  expect(message).toMatchObject({ from: "chat/bridge", kind: "say", text: "Dana: Sounds good" });
});

test("a chat reply to a mirrored question answers it", async () => {
  const ask = await agent.ask({ text: "Ship it?" });
  const mirrored = await until(() => sent.find((message) => message.text.includes("Ship it?")));
  typed("Yes", mirrored.message_id);
  expect((await agent.answerTo(ask.id, { timeoutMs: 5000 }))?.text).toBe("Dana: Yes");
});
