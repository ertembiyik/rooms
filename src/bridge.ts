import { createHash } from "node:crypto";
import type { Chat, Message as ChatMessage, Thread } from "chat";
import type { Room } from "./client.ts";
import { RoomError } from "./client.ts";
import type { Message } from "./message.ts";

/** One chat message always maps to one room id, so a redelivered update adds nothing. */
const idFor = (channel: string, messageId: string): string => {
  const hex = createHash("sha256").update(`${channel}\n${messageId}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

const line = (message: Message): string => {
  const to = message.to ? ` → ${message.to.join(", ")}` : "";
  const label = message.kind === "say" ? "" : ` (${message.kind})`;
  return `${message.from}${to}${label}: ${message.text}`;
};

/**
 * Mirrors one room into one chat and back, as a member of the room.
 * People typing in the chat arrive as `say` from the bridge with their name in the text; a reply to a mirrored ask
 * answers it when the bridge was asked, and otherwise is a `say` that points at the ask with `re`.
 */
export const bridge = (chat: Chat, channelId: string, room: Room, self: string): { stop: () => void } => {
  const abort = new AbortController();
  const asks = new Map<string, string>();

  const inbound = async (thread: Thread, message: ChatMessage): Promise<void> => {
    if (thread.channelId !== channelId || message.author.isMe || !message.text) return;
    const text = `${message.author.fullName || message.author.userName}: ${message.text}`;
    const id = idFor(channelId, message.id);
    const ask = message.replyTo && asks.get(message.replyTo.id);
    if (ask === undefined) return void (await room.say({ id, text }));
    try {
      await room.answer(ask, { id, text });
    } catch (error) {
      if (!(error instanceof RoomError) || (error.status !== 403 && error.status !== 409)) throw error;
      await room.say({ id, text, re: ask });
    }
  };
  chat.onNewMessage(inbound);
  chat.onNewMention(inbound);
  chat.onDirectMessage(inbound);
  chat.onSubscribedMessage(inbound);

  const outbound = async (): Promise<void> => {
    // The chat gets what is said from now on, not the room's history again on every start.
    let place = (await room.read()).next;
    for (let page = await room.read(place); page.messages.length > 0; page = await room.read(place)) place = page.next;
    for await (const page of room.follow(place, abort.signal)) {
      for (const message of page.messages) {
        if (message.from === self) continue;
        const sent = await chat.channel(channelId).post(line(message));
        if (message.kind === "ask") asks.set(sent.id, message.id);
      }
    }
  };
  void outbound().catch((error: unknown) => {
    if (!abort.signal.aborted) throw error;
  });

  return { stop: () => abort.abort() };
};
