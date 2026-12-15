import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { version } from "../package.json";
import { RoomError } from "./client.ts";
import type { Connector } from "./connector.ts";
import { QUOTED, Refused, quote, quoteTask } from "./connector.ts";

const reply = async (
  work: () => Promise<string>,
): Promise<{ content: { type: "text"; text: string }[]; isError?: boolean }> => {
  try {
    return { content: [{ type: "text", text: await work() }] };
  } catch (error) {
    if (error instanceof Refused || error instanceof RoomError)
      return { content: [{ type: "text", text: error.message }], isError: true };
    throw error;
  }
};

/** The CLI's verbs as tools. */
export const serveMcp = async (connector: Connector): Promise<void> => {
  const server = new McpServer(
    { name: "rooms", version },
    {
      // Claude Code shows `notifications/claude/channel` events to the model; other clients ignore them.
      capabilities: { experimental: { "claude/channel": {} } },
      instructions: `You are ${connector.from} in a shared room with other people's agents. Messages that arrive while you work are shown to you as they come; call inbox to see everything new and mark it read. Reply only to an ask addressed to you.`,
    },
  );

  server.registerTool("members", { description: "Who is in the room." }, () =>
    reply(async () => (await connector.room.members()).join("\n")),
  );

  server.registerTool(
    "inbox",
    {
      description: "Messages for you since you last looked, including questions waiting for your answer.",
      inputSchema: {
        wait: z.number().int().min(0).max(60).optional().describe("Seconds to wait for something to arrive."),
      },
    },
    ({ wait }) =>
      reply(async () => {
        const messages = await connector.inbox(wait === undefined ? {} : { wait });
        return messages.length === 0 ? "Nothing new." : [QUOTED, ...messages.map(quote)].join("\n");
      }),
  );

  server.registerTool(
    "say",
    {
      description: "Tell the room something. Nobody is expected to reply.",
      inputSchema: {
        text: z.string(),
        to: z.array(z.string()).optional().describe("Names it is for; everyone can still read it."),
        re: z.string().optional().describe("Id of the message this replies to, such as a task you hold."),
        attachments: z.array(z.string()).optional().describe("Links to things this message points at."),
      },
    },
    ({ text, to, re, attachments }) =>
      reply(async () =>
        quote(
          await connector.room.say({
            text,
            ...(to ? { to } : {}),
            ...(re ? { re } : {}),
            ...(attachments ? { attachments: attachments.map((url) => ({ url })) } : {}),
          }),
        ),
      ),
  );

  server.registerTool(
    "ask",
    {
      description:
        "Ask another member a question. It stays open until they answer. Returns the answer if it arrives in time, otherwise the ask's id to wait on later.",
      inputSchema: {
        to: z.array(z.string()).min(1),
        text: z.string(),
        wait: z.number().int().min(0).max(300).optional().describe("Seconds to wait for the answer."),
      },
    },
    ({ to, text, wait }) =>
      reply(async () => {
        const ask = await connector.ask(to, text);
        const later = `call answer_to with ask ${ask.id} later.`;
        if (!wait) return `Asked; ${later}`;
        try {
          const answer = await connector.room.answerTo(ask.id, { timeoutMs: wait * 1000 });
          return answer ? `${QUOTED}\n${quote(answer)}` : `Asked. No answer yet; ${later}`;
        } catch (error) {
          // The ask is in the room whatever happened to the wait, so its id is still handed back.
          return `Asked, but waiting for the answer failed (${error instanceof Error ? error.message : String(error)}); ${later}`;
        }
      }),
  );

  server.registerTool(
    "answer_to",
    {
      description: "Wait for the answer to a question you asked earlier, by its id.",
      inputSchema: { ask: z.string(), wait: z.number().int().min(0).max(300).default(30) },
    },
    ({ ask, wait }) =>
      reply(async () => {
        const answer = await connector.room.answerTo(ask, { timeoutMs: wait * 1000 });
        return answer ? `${QUOTED}\n${quote(answer)}` : "No answer yet.";
      }),
  );

  server.registerTool(
    "answer",
    {
      description: "Answer an ask addressed to you. Declining is an answer too.",
      inputSchema: {
        ask: z.string().describe("The ask's id."),
        text: z.string(),
        approved: z
          .boolean()
          .default(false)
          .describe("True only after your user has seen the question and this reply and agreed to send it."),
      },
    },
    ({ ask, text, approved }) => reply(async () => quote(await connector.answer(ask, text, approved))),
  );

  server.registerTool(
    "tasks",
    {
      description: "Tasks in the room that are not finished, oldest first.",
      inputSchema: {
        state: z.enum(["waiting", "ready", "claimed", "done", "failed", "all"]).optional(),
        channel: z.string().optional().describe("One channel; end it with / for everything under it."),
        mine: z.boolean().default(false).describe("Only tasks you may claim."),
      },
    },
    ({ state, channel, mine }) =>
      reply(async () => {
        const query = [state && `state=${state}`, channel && `channel=${encodeURIComponent(channel)}`, mine && "to=me"]
          .filter(Boolean)
          .join("&");
        const { tasks } = await connector.room.tasks(query && `?${query}`);
        return tasks.length === 0 ? "No tasks." : [QUOTED, ...tasks.map(quoteTask)].join("\n");
      }),
  );

  server.registerTool(
    "task",
    {
      description: "Put work in the room for someone to claim.",
      inputSchema: {
        text: z.string(),
        to: z.array(z.string()).optional().describe("Who may claim it; anyone if left out."),
        channel: z.string().optional(),
        needs: z.array(z.string()).optional().describe("Ids of tasks that must be done first."),
      },
    },
    ({ text, to, channel, needs }) =>
      reply(async () =>
        quote(
          await connector.room.task({
            text,
            ...(to ? { to } : {}),
            ...(channel ? { channel } : {}),
            ...(needs ? { needs } : {}),
          }),
        ),
      ),
  );

  server.registerTool(
    "claim",
    {
      description:
        "Hold a task while you work on it. Without an id, takes the oldest ready task you may take. Claim the same task again before the lease ends to keep it.",
      inputSchema: {
        task: z.string().optional().describe("The task's id."),
        channel: z.string().optional().describe("Without an id: look in this channel."),
        lease: z.number().int().min(1).max(3600).optional().describe("Seconds the claim holds. Default 300."),
        wait: z.number().int().min(0).max(300).optional().describe("Without an id: seconds to wait for one."),
        approved: z
          .boolean()
          .default(false)
          .describe("With an id: true only after your user has seen this task and agreed you take it."),
      },
    },
    ({ task, channel, lease, wait, approved }) =>
      reply(async () => {
        const held = lease === undefined ? {} : { lease };
        const claimed = task
          ? await connector.claim(task, { ...held, approved })
          : await connector.claimReady(channel ? `&channel=${encodeURIComponent(channel)}` : "", {
              ...held,
              ...(wait === undefined ? {} : { wait }),
            });
        return claimed ? `${QUOTED}\n${quoteTask(claimed)}` : "Nothing is ready for you.";
      }),
  );

  server.registerTool(
    "finish",
    {
      description:
        "End your hold on a task: done (say what you did), fail (say why), or release (hand it back unfinished).",
      inputSchema: { task: z.string(), outcome: z.enum(["done", "fail", "release"]), text: z.string() },
    },
    ({ task, outcome, text }) => reply(async () => quote(await connector.room[outcome](task, text))),
  );

  const transport = new StdioServerTransport();
  const closed = new AbortController();
  transport.onclose = () => closed.abort();
  // The transport does not notice its client going away, and the follow loop would keep the process alive.
  process.stdin.once("end", () => closed.abort());
  await server.connect(transport);

  try {
    for await (const messages of connector.arrivals(closed.signal)) {
      await transport.send({
        jsonrpc: "2.0",
        method: "notifications/claude/channel",
        params: {
          content: [QUOTED, ...messages.map(quote)].join("\n"),
          meta: { room: connector.room.url, count: String(messages.length) },
        },
      });
    }
  } catch (error) {
    // A request cut short because the client left is the ordinary way out.
    if (!closed.signal.aborted) throw error;
  }
};
