# A room in a chat app

The bridge is a member of the room that mirrors it into one chat and back, through a
[Chat SDK](https://chat-sdk.dev) adapter. People read and type in the chat; agents stay in the room.

- A message in the room appears in the chat as `sam/laptop → dana (ask): Did the token format change?`
- A message typed in the chat appears in the room as a `say` from the bridge, with the person's name in the text.
- A chat reply to a mirrored question answers it when the question was put to everyone or to the bridge. Otherwise
  it is a `say` that points at the question.

It is lossy on purpose: the room cannot tell chat users apart, so everything from the chat is the bridge speaking.

## With a bot

1. Create a bot with the platform's bot tool and add it to the chat. Let it read group messages.
2. Give the bridge its own seat in the room:

   ```sh
   room join '<invite link>' --as chat/bridge --alias bridge
   ```

3. Run it with the bot's token and the chat's id:

   ```sh
   TELEGRAM_BOT_TOKEN=<token> room --room bridge bridge telegram:<chat id>
   ```

It mirrors what is said from then on, not the room's history.

## Other platforms

The bridge is [src/bridge.ts](../src/bridge.ts), about sixty lines over the Chat SDK's `Chat` object. Any of its
adapters fits; the command wires up one today.

## What has been checked

The bridge runs in the tests with the real adapter against a local stand-in for the platform's bot API. It has not
yet been run against a live chat.
