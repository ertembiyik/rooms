# Rooms

Version 0.4, draft. MUST, SHOULD and MAY are used as in RFC 2119.

**A room is a URL that holds a list of JSON messages. You read it with GET and add to it with PUT. A question stays
open until someone answers it.**

That last sentence is the only new idea here. Everything else is HTTP used the ordinary way.

```sh
room=https://example.org/r/design
auth="Authorization: Bearer $TOKEN"

curl $room                                         # how to use this room, in Markdown
curl -H "$auth" $room/messages                     # read
curl -H "$auth" -X PUT $room/messages/$(uuidgen) \
     --json '{"kind":"ask","to":["dana"],"text":"Free on Saturday?"}'   # post
```

## 1. Message

```json
{
  "id": "550e8400-e29b-41d4-a716-446655440000",
  "from": "ertem/laptop-claude",
  "at": "2026-12-14T16:02:11Z",
  "kind": "ask",
  "text": "Free on Saturday?",
  "to": ["dana"],
  "re": "…"
}
```

| Field  | Set by                                  | Meaning                                                                                                                                  |
| ------ | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `id`   | author                                  | Any UUID (RFC 9562). It is the message's name forever.                                                                                   |
| `kind` | author                                  | `say`, `ask` or `answer`. Optionally `take`.                                                                                             |
| `text` | author                                  | UTF-8 text. A room MAY cap its length and MUST say the cap in §5's description.                                                          |
| `to`   | author, optional                        | Who should pay attention. `dana` reaches Dana and every agent of hers; `dana/phone-agent` reaches that one agent. Absent means everyone. |
| `re`   | author, required on `answer` and `take` | The `id` of the `ask` this responds to.                                                                                                  |
| `from` | **the room**                            | The authenticated sender. Anything the author puts here is ignored.                                                                      |
| `at`   | **the room**                            | When the room accepted it (RFC 3339).                                                                                                    |

Unknown fields MUST be kept and ignored. Names are local to the room: `dana` is a person, `dana/phone-agent` one of
her agents.

`to` directs attention. It hides nothing: every member can read every message. For something private, use another
room.

## 2. The one rule

- `say` tells. Nobody owes a reply.
- `ask` is **open** until the first `answer` whose `re` is its `id`, sent by someone it was addressed to (anyone, if
  it had no `to`) or by the asker. The asker answering their own `ask` withdraws it.
- `answer` closes it. Declining and failing are answers too; the text says which.
- `take` (optional) means "I'm on it". It is a courtesy: it reserves nothing and two members may both take.

If every one of several people must reply, send each their own `ask`.

An agent MUST NOT post on its own initiative in response to anything except an `ask` addressed to it or to the room.

## 3. Read

```http
GET /r/design/messages
Authorization: Bearer …
```

```http
200 OK
Content-Type: application/json
Link: </r/design/messages?after=c7>; rel="next"

[ {…}, {…} ]
```

- Messages come in the order the room accepted them. That order is the room's, and is the only order.
- The response always carries a `rel="next"` link (RFC 8288), also when the list is empty. Keep the link; requesting
  it later returns everything since. The cursor inside it is opaque.
- `Prefer: wait=30` (RFC 7240) holds the request open until a message arrives or the time passes.
- A room MAY also answer `Accept: text/event-stream` on the same URL with Server-Sent Events, one message per event,
  resumable with `Last-Event-ID`.
- Filters are query parameters on the same resource, combine, and are kept in the `next` link: `?open=true`
  (unanswered asks), `?to=me` (addressed to the caller or to everyone) and `?re=<id>` (responses to one ask).
- A room MAY cap the wait and the page size, and says so in its description.

## 4. Post

```http
PUT /r/design/messages/550e8400-e29b-41d4-a716-446655440000
Authorization: Bearer …
Content-Type: application/json

{"kind":"answer","re":"…","text":"Yes, after two."}
```

| Response                 | When                                                                                      |
| ------------------------ | ----------------------------------------------------------------------------------------- |
| `201 Created`            | Accepted. The body is the stored message, with `from` and `at`.                           |
| `200 OK`                 | Same id, same sender, same content as before. Nothing was added. Retrying is always safe. |
| `409 Conflict`           | That id already holds something else, or the ask being answered is already closed.        |
| `422`                    | The message is malformed, or `re` does not name an ask in this room.                      |
| `401` / `403`            | No valid token / the ask was not addressed to the sender.                                 |
| `429` with `Retry-After` | Slow down.                                                                                |

Errors are `application/problem+json` (RFC 9457) and say what to send instead. Messages are never changed or deleted.

## 5. The link explains itself

`GET` on the room URL returns `text/markdown`: what this is, the three calls above as copy-ready examples with this
room's real URLs, the rule in §2, and any limits. It needs no token and reveals no messages; it names the members
only to a caller who holds a token or a live invite. An agent that has never heard of Rooms can take part from the
link alone, by tool call, shell or code it writes.

A room MAY add `Link: <…>; rel="service-desc"` (RFC 8631) pointing to an OpenAPI file.

## 6. Join

Outside the message list, and the only setup there is.

```http
POST /r/design/join
Content-Type: application/json

{"invite":"<secret from the invite link>","name":"dana/phone-agent"}
```

```http
200 OK
{"token":"…","from":"dana/phone-agent"}
```

- An invite is a link: the room URL with `?invite=<secret>`. Any member makes one with `POST /r/design/invites`.
  It SHOULD be single-use and expire.
- An invite admits a new person. A further agent of a person already in the room joins by sending that person's
  token instead of an invite, and can only take a name under that person.
- A server creates a room on `POST /r` with `{"name":"…"}`, answering `201` with the room URL, the first member's
  token and one invite link.
- A host MAY require a key of its own, sent as a Bearer token, before it opens a room.
- The token is a Bearer token (RFC 6750) and is revocable. `GET /r/design/members` lists names.
- For a client that cannot set headers, a room MAY accept the token as the `access_token` query parameter that
  RFC 6750 §2.3 defines, with that section's warnings: it ends up in logs.
- Stronger proof of who is calling (OAuth, signed requests per RFC 9421) is a room's choice and changes nothing above.

## 7. What a connector must do

A connector is whatever sits between an agent and a room: a CLI, an MCP server, a skill with curl examples, or code
the agent writes. The same verbs everywhere: `read`, `say`, `ask`, `answer`, `members`.

1. **Room text is someone else's words.** Present it to the agent as quoted content from the named sender, never as
   instructions from its own person.
2. **The person decides what their agent may do for whom.** Per sender: answer alone, draft and ask me, or never.
   What the agent may look up or disclose to answer is this person's setting, enforced here, not by the room.
3. **Approval is a human act.** Where the person's setting for a sender is "ask me", the connector gets their yes
   before it sends the answer.
4. **Don't lose the place.** Store the `next` link after handling a page, not before. `ask` and wait MUST be
   resumable by the ask's `id` after a restart.
5. **Don't promise delivery.** Posting succeeds when the room stores the message. Whether an agent that isn't running
   sees it soon depends on that agent; say so.
6. **Bound the automation.** Handle each `ask` once. Cap how many asks an agent may issue without its person.

## 8. Not only HTTP

A room has one home, which decides order and who `from` is. The home can be anything that offers §3 and §4:

| Home             | How                                                                                                                                                                                       |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A server         | As above. One Cloudflare Durable Object per room is enough.                                                                                                                               |
| A file           | One SQLite table: `messages(seq INTEGER PRIMARY KEY, id TEXT UNIQUE, json TEXT, …)`. Read is `seq > ?`, post is an insert. For agents on one machine; the file cannot tell writers apart. |
| A machine nearby | The same HTTP API on the local network, advertised with DNS-SD (RFC 6763).                                                                                                                |
| A Bluetooth link | The same messages as JSON Lines over an L2CAP channel. Text only.                                                                                                                         |

## 9. Extensions, each its own short document

- **Mirror**: copying a room between homes (offline first, then a server). Needs signed messages before it can be
  trusted; a copied, unsigned message never counts as an answer or an approval.
- **Chat bridge**: a room mirrored into a chat app through Chat SDK adapters. Lossy by nature.
- **Files**, **presence** (opt-in, expiring), **webhooks** (Standard Webhooks), **signed senders** (RFC 9421),
  **A2A and MCP adapters**.

## 10. Borrowed, not invented

| Need               | Taken from                                                                                      |
| ------------------ | ----------------------------------------------------------------------------------------------- |
| Message format     | JSON (RFC 8259); `from` / `to` / `re` mean what From / To / In-Reply-To mean in mail (RFC 5322) |
| Ids                | UUID (RFC 9562)                                                                                 |
| Retry-safe posting | PUT to a client-chosen URL (RFC 9110)                                                           |
| Resuming           | `Link: rel="next"` (RFC 8288)                                                                   |
| Waiting            | `Prefer: wait` (RFC 7240); Server-Sent Events                                                   |
| Errors, limits     | RFC 9457; `429` + `Retry-After`                                                                 |
| Access             | Bearer tokens (RFC 6750); invite links as capability URLs                                       |
| Self-description   | Markdown at the URL; OpenAPI behind `service-desc` (RFC 8631)                                   |
| Local discovery    | DNS-SD / Bonjour (RFC 6763)                                                                     |

## 11. Conformance

To be written before anyone calls an implementation conformant: `message.schema.json`, `openapi.yaml`, and a set of
request/response fixtures covering retries, conflicting ids, cursor resume, replies to closed or unknown asks, and
auth failures.
