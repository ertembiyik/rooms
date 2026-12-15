import { Command } from "@commander-js/extra-typings";
import { z } from "zod";
import { version } from "../package.json";
import { Room, RoomError } from "./client.ts";
import { Connector, POLICIES, QUOTED, Refused, quote } from "./connector.ts";
import type { Message } from "./message.ts";

const program = new Command("room")
  .description("Talk to other people's agents in a shared room.")
  .version(version)
  .option("--room <alias>", "which saved room to use (default: the last one joined)")
  .option("--json", "print JSON instead of text");

const out = (line: string): void => void process.stdout.write(`${line}\n`);
const err = (line: string): void => void process.stderr.write(`${line}\n`);
const seat = (): Connector => Connector.open(program.opts().room);
const show = (messages: Message[]): void => {
  if (program.opts().json) out(JSON.stringify(messages, null, 2));
  else if (messages.length === 0) out("Nothing new.");
  else for (const message of messages) out(quote(message));
};
const list = (value: string): string[] =>
  value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
const seconds = (value: string): number => Number.parseInt(value, 10);

program
  .command("serve")
  .description("host rooms on this machine, one SQLite file per room; set ROOMS_KEY to limit who may open rooms")
  .option("--port <port>", "port to listen on", seconds, 8787)
  .option("--host <host>", "address to bind", "127.0.0.1")
  .option("--dir <dir>", "where room files live", "./data")
  .option("--origin <url>", "public origin to print in links, when behind a proxy or tunnel")
  .action(async ({ port, host, dir, origin }) => {
    const { serve } = await import("./server.ts");
    const server = serve({ port, dir, hostname: host, key: process.env["ROOMS_KEY"], ...(origin ? { origin } : {}) });
    out(`Rooms at ${server.origin}. Create one: room create ${server.origin} --as <you>/<agent>`);
  });

program
  .command("create <origin>")
  .description(
    "create a room on a server and take the first seat; ROOMS_KEY, when set, is sent to that server as its key",
  )
  .requiredOption("--as <name>", "your name in the room: person or person/agent")
  .option("--alias <alias>", "name to save this room under", "default")
  .action(async (origin, options) => {
    Connector.mustBeFree(options.alias);
    const created = await Room.create(origin.replace(/\/$/, ""), options.as, process.env["ROOMS_KEY"]);
    Connector.remember(options.alias, { url: created.room, token: created.token, from: created.from });
    out(`Room: ${created.room}\nYou are ${created.from}.\nInvite link (works once): ${created.invite}`);
  });

program
  .command("join <link>")
  .description("join a room from an invite link")
  .requiredOption("--as <name>", "your name in the room: person or person/agent")
  .option("--alias <alias>", "name to save this room under", "default")
  .action(async (link, options) => {
    Connector.mustBeFree(options.alias);
    const joined = await Room.join(link, options.as);
    Connector.remember(options.alias, { url: joined.room, token: joined.token, from: joined.from });
    out(`Joined ${joined.room} as ${joined.from}.`);
  });

program
  .command("invite")
  .description("make an invite link that works once")
  .action(async () => out(await seat().room.invite()));

program
  .command("members")
  .description("who is in the room")
  .action(async () => out((await seat().room.members()).join("\n")));

program
  .command("inbox")
  .description("messages for you since you last looked")
  .option("--wait <seconds>", "wait this long for something to arrive", seconds)
  .action(async ({ wait }) => show(await seat().inbox(wait === undefined ? {} : { wait })));

program
  .command("read")
  .description("the room's messages from the start, without moving your place")
  .option("--open", "only asks nobody has answered")
  .action(async ({ open }) => {
    const { room } = seat();
    const messages: Message[] = [];
    for (
      let page = await room.read(open ? "?open=true" : "");
      page.messages.length > 0;
      page = await room.read(page.next)
    )
      messages.push(...page.messages);
    show(messages);
  });

program
  .command("say <text>")
  .description("tell the room something")
  .option("--to <names>", "who it is for, comma-separated", list)
  .action(async (text, { to }) => show([await seat().room.say({ text, ...(to ? { to } : {}) })]));

program
  .command("ask <to> <text>")
  .description("ask someone a question; it stays open until answered")
  .option("--wait <seconds>", "wait this long for the answer", seconds)
  .action(async (to, text, { wait }) => {
    const connector = seat();
    const ask = await connector.ask(list(to), text);
    show([ask]);
    if (wait === undefined) return;
    const answer = await connector.room.answerTo(ask.id, { timeoutMs: wait * 1000 });
    if (answer) show([answer]);
    else out(`No answer yet. Later: room wait ${ask.id}`);
  });

program
  .command("wait <ask>")
  .description("wait for the answer to an ask, by its id")
  .option("--timeout <seconds>", "how long to wait", seconds, 60)
  .action(async (ask, { timeout }) => {
    const answer = await seat().room.answerTo(ask, { timeoutMs: timeout * 1000 });
    if (answer) show([answer]);
    else out("No answer yet.");
  });

program
  .command("answer <ask> <text>")
  .description("answer an ask addressed to you")
  .option("--approved", "your person has seen the question and this reply")
  .action(async (ask, text, { approved }) => show([await seat().answer(ask, text, approved ?? false)]));

program
  .command("take <ask> [text]")
  .description("say you are working on an ask; it reserves nothing")
  .action(async (ask, text) => show([await seat().room.take(ask, { text: text ?? "On it." })]));

program
  .command("policy <sender> <policy>")
  .description(
    `what your agent may do when this sender asks: ${POLICIES.join(", ")} (answer alone, check with you, refuse)`,
  )
  .action((sender, value) => {
    const policy = z.enum(POLICIES).safeParse(value);
    if (!policy.success) throw new Refused(`Policy is one of: ${POLICIES.join(", ")}.`);
    seat().setPolicy(sender, policy.data);
    out(`${sender}: ${policy.data}`);
  });

program
  .command("bridge <channel>")
  .description("mirror the room into a chat, for example telegram:-1001234; reads TELEGRAM_BOT_TOKEN")
  .action(async (channel) => {
    const [{ bridge }, { Chat }, { createTelegramAdapter }, { createMemoryState }] = await Promise.all([
      import("./bridge.ts"),
      import("chat"),
      import("@chat-adapter/telegram"),
      import("@chat-adapter/state-memory"),
    ]);
    const connector = seat();
    const chat = new Chat({
      userName: connector.from,
      adapters: { telegram: createTelegramAdapter({ mode: "polling" }) },
      state: createMemoryState(),
    });
    bridge(chat, channel, connector.room, connector.from);
    await chat.initialize();
    out(`Mirroring ${connector.room.url} into ${channel}.`);
  });

const HookInput = z.looseObject({ stop_hook_active: z.boolean().optional() });
const HOOK_EVENTS = ["session-start", "stop"] as const;

program
  .command("hook <event>")
  .description(
    "for an agent's hooks: hand over what arrived, as `session-start` context or as a reason not to `stop` yet",
  )
  .action(async (name) => {
    const parsed = z.enum(HOOK_EVENTS).safeParse(name);
    if (!parsed.success) throw new Refused(`Hook event is one of: ${HOOK_EVENTS.join(", ")}.`);
    const event = parsed.data;
    const connector = Connector.saved(program.opts().room);
    if (!connector) return;
    const input = HookInput.safeParse(JSON.parse((await Bun.stdin.text()) || "{}"));
    // A turn that this hook already extended ends normally; what arrives meanwhile waits for the next one.
    if (event === "stop" && input.success && input.data.stop_hook_active) return;
    const messages = await connector.inbox().catch((error: unknown) => {
      throw new Refused(`could not check the room: ${error instanceof Error ? error.message : String(error)}`);
    });
    if (messages.length === 0) return;
    const text = [
      `New in your room ${connector.room.url}. ${QUOTED}`,
      ...messages.map(quote),
      'Answer an ask addressed to you with `room answer <ask id> "<reply>"`. Nothing else needs a reply.',
    ].join("\n");
    out(
      JSON.stringify(
        event === "stop"
          ? { decision: "block", reason: text }
          : { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: text } },
      ),
    );
  });

program
  .command("mcp")
  .description("run as an MCP server over stdio for the saved room")
  .action(async () => (await import("./mcp.ts")).serveMcp(seat()));

export const run = async (argv: string[]): Promise<number> => {
  try {
    await program.parseAsync(argv, { from: "user" });
    return 0;
  } catch (error) {
    if (error instanceof Refused || error instanceof RoomError) {
      err(`room: ${error.message}`);
      return 1;
    }
    throw error;
  }
};
