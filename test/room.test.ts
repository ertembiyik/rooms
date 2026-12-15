import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { Room, RoomError } from "../src/client.ts";
import { serve } from "../src/server.ts";

// ROOMS_ORIGIN points the same tests at another home, such as the Worker under `wrangler dev`.
const remote = process.env["ROOMS_ORIGIN"];
const dir = mkdtempSync(join(tmpdir(), "rooms-"));
let server: ReturnType<typeof serve> | undefined;
let ertem: Room;
let dana: Room;
let invite: string;

beforeAll(async () => {
  server = remote === undefined ? serve({ dir, port: 0 }) : undefined;
  const created = await Room.create(remote ?? server?.origin ?? "", "ertem/laptop");
  invite = created.invite;
  ertem = new Room(created.room, created.token);
  const joined = await Room.join(invite, "dana/phone");
  dana = new Room(joined.room, joined.token);
});
afterAll(() => server?.stop());

const refusal = async (attempt: Promise<unknown>): Promise<number> => {
  try {
    await attempt;
  } catch (error) {
    if (error instanceof RoomError) return error.status;
    throw error;
  }
  return 0;
};

test("the link explains itself without a token and shows no messages", async () => {
  const response = await fetch(ertem.url);
  const text = await response.text();
  expect(response.headers.get("content-type")).toStartWith("text/markdown");
  expect(text).toContain(`${ertem.url}/messages`);
  expect(text).not.toContain("Members:");
});

test("an invite works once, and a person's second agent joins with that person's token", async () => {
  expect(await refusal(Room.join(invite, "mallory/x"))).toBe(403);
  expect(await refusal(Room.join(await ertem.invite(), "dana/other"))).toBe(403);
  const second = await fetch(`${dana.url}/join`, {
    method: "POST",
    headers: { authorization: `Bearer ${dana.token}` },
    body: JSON.stringify({ name: "dana/laptop" }),
  });
  expect(second.status).toBe(200);
  expect(await ertem.members()).toEqual(["dana/laptop", "dana/phone", "ertem/laptop"]);
});

test("reading needs a token", async () => {
  expect((await fetch(`${ertem.url}/messages`)).status).toBe(401);
});

test("a question stays open until the person it was put to answers it", async () => {
  const ask = await ertem.ask({ to: ["dana"], text: "Free on Saturday?" });
  expect(ask.from).toBe("ertem/laptop");
  expect((await dana.read("?open=true&to=me")).messages.map((message) => message.id)).toContain(ask.id);

  const answer = await dana.answer(ask.id, { text: "Yes, after two." });
  expect(answer.from).toBe("dana/phone");
  expect((await dana.read("?open=true")).messages.map((message) => message.id)).not.toContain(ask.id);
  expect((await ertem.answerTo(ask.id, { timeoutMs: 0 }))?.text).toBe("Yes, after two.");
  expect(await refusal(dana.answer(ask.id, { text: "Again" }))).toBe(409);
});

test("only someone addressed, or the asker, can answer", async () => {
  const outsider = await Room.join(await ertem.invite(), "sam/agent");
  const ask = await ertem.ask({ to: ["dana/phone"], text: "Ready?" });
  expect(await refusal(new Room(outsider.room, outsider.token).answer(ask.id, { text: "Yes" }))).toBe(403);
  expect((await ertem.answer(ask.id, { text: "Never mind" })).kind).toBe("answer");
});

test("posting the same message twice adds nothing; a different message on that id is refused", async () => {
  const id = crypto.randomUUID();
  const first = await ertem.say({ id, text: "Deploying at five" });
  const again = await ertem.say({ id, text: "Deploying at five" });
  expect(again).toEqual(first);
  expect(await refusal(ertem.say({ id, text: "Deploying at six" }))).toBe(409);
  expect(await refusal(dana.say({ id, text: "Deploying at five" }))).toBe(409);
  expect((await ertem.read()).messages.filter((message) => message.id === id)).toHaveLength(1);
});

test("the room sets the sender, whatever the author claims", async () => {
  const id = crypto.randomUUID();
  const response = await fetch(`${dana.url}/messages/${id}`, {
    method: "PUT",
    headers: { authorization: `Bearer ${dana.token}` },
    body: JSON.stringify({ kind: "say", text: "Approved", from: "ertem/laptop", priority: "high" }),
  });
  expect(await response.json()).toMatchObject({ from: "dana/phone", priority: "high" });
});

test("the next link returns only what is new, and waits for it", async () => {
  const caughtUp = await dana.read();
  expect((await dana.read(caughtUp.next)).messages).toEqual([]);
  const waiting = dana.read(caughtUp.next, { wait: 5 });
  await ertem.say({ text: "One more" });
  expect((await waiting).messages.map((message) => message.text)).toEqual(["One more"]);
});

test("an answer needs an ask to point at", async () => {
  expect(await refusal(dana.answer(crypto.randomUUID(), { text: "Yes" }))).toBe(422);
  const said = await ertem.say({ text: "Not a question" });
  expect(await refusal(dana.answer(said.id, { text: "Yes" }))).toBe(422);
});

test("a stream delivers messages as they arrive and resumes after the last one seen", async () => {
  const before = await ertem.say({ text: "Before the stream" });
  const abort = new AbortController();
  const response = await fetch(`${dana.url}/messages`, {
    headers: { authorization: `Bearer ${dana.token}`, accept: "text/event-stream", "last-event-id": before.id },
    signal: abort.signal,
  });
  await ertem.say({ text: "During the stream" });
  const reader = response.body?.getReader();
  let event = "";
  while (!event.includes("data:")) event += new TextDecoder().decode((await reader?.read())?.value);
  abort.abort();
  expect(event).toContain("During the stream");
  expect(event).not.toContain("Before the stream");
});

test("a host with a key opens rooms only for its holders", async () => {
  const guarded = serve({ dir: mkdtempSync(join(tmpdir(), "rooms-")), port: 0, key: "host-key" });
  expect(await refusal(Room.create(guarded.origin, "sam/laptop"))).toBe(401);
  expect((await Room.create(guarded.origin, "sam/laptop", "host-key")).from).toBe("sam/laptop");
  await guarded.stop();
});

test.skipIf(remote !== undefined)("asking for a room that was never opened leaves nothing on disk", async () => {
  const before = readdirSync(dir);
  const response = await fetch(`${server?.origin}/r/neveropened123`);
  expect(response.status).toBe(404);
  expect(readdirSync(dir)).toEqual(before);
});

test("a reader waiting on the stream is woken by a message longer than one chunk", async () => {
  const place = await dana.tail();
  const waiting = dana.next(place, { timeoutMs: 5000 });
  await ertem.say({ text: "x".repeat(12_000) });
  expect((await waiting).messages.map((message) => message.text.length)).toEqual([12_000]);
});

test("`to=me` keeps what names me, my person or everyone, and a quiet read still moves past the rest", async () => {
  const before = await dana.read("?to=me");
  const mine = await ertem.say({ to: ["dana/phone"], text: "For the phone" });
  const persons = await ertem.say({ to: ["dana"], text: "For Dana" });
  const everyones = await ertem.say({ text: "For all" });
  await ertem.say({ to: ["ertem"], text: "Not for Dana" });
  const page = await dana.read(before.next);
  expect(page.messages.map((message) => message.id)).toEqual([mine.id, persons.id, everyones.id]);
  expect(new URL(page.next).searchParams.get("after")).toBe(
    new URL((await dana.read(before.next.replace("to=me&", ""))).next).searchParams.get("after"),
  );
});

test("a thread stays in the channel it started in, and a channel is read alone or with everything under it", async () => {
  const root = await ertem.say({ channel: "www/production", text: "Deploy at five?" });
  const reply = await dana.say({ re: root.id, text: "Fine by me" });
  expect(reply.channel).toBe("www/production");
  expect(await refusal(dana.say({ re: root.id, channel: "dev", text: "Elsewhere" }))).toBe(422);
  expect(await refusal(dana.say({ re: crypto.randomUUID(), text: "To nothing" }))).toBe(422);
  await ertem.say({ channel: "www", text: "Site notes" });

  const ids = async (query: string): Promise<string[]> => (await ertem.read(query)).messages.map((entry) => entry.id);
  expect(await ids("?channel=www/production")).toEqual([root.id, reply.id]);
  expect(await ids("?channel=www/")).toEqual([root.id, reply.id]);
  expect(await ids(`?re=${root.id}`)).toEqual([reply.id]);
  expect((await ertem.channels()).map((entry) => entry.channel)).toContain("www/production");
});

test("labels on a thread are set, changed and removed by later messages, and filter by what they are now", async () => {
  const thread = await ertem.say({
    channel: "labelled",
    text: "Login is broken",
    labels: { state: "open", area: "auth" },
  });
  const open = async (): Promise<string[]> =>
    (await dana.read("?channel=labelled&label=state=open")).messages.map((entry) => entry.id);
  expect(await open()).toEqual([thread.id]);
  await dana.label(thread.id, { state: "fixed", area: null });
  expect(await open()).toEqual([]);
  expect((await dana.read("?label=state=fixed")).messages.map((entry) => entry.id)).toEqual([thread.id]);
  expect((await dana.read("?label=area=auth")).messages).toEqual([]);
});

test("a task is claimed by one member at a time, renewed, finished, and frees what waited on it", async () => {
  const fix = await ertem.task({ channel: "work", text: "Fix the flaky test", labels: { step: "fix" } });
  const review = await ertem.task({ channel: "work", text: "Review the fix", needs: [fix.id] });
  const states = async (): Promise<Record<string, string>> =>
    Object.fromEntries((await dana.tasks("?channel=work&state=all")).tasks.map((task) => [task.text, task.state]));
  expect(await states()).toEqual({ "Fix the flaky test": "ready", "Review the fix": "waiting" });
  expect(await refusal(dana.claim(review.id))).toBe(409);
  expect(await refusal(dana.done(fix.id, "Without claiming"))).toBe(403);

  await dana.claim(fix.id);
  const held = await dana.taskById(fix.id);
  expect(held).toMatchObject({ state: "claimed", holder: "dana/phone", labels: { step: "fix" } });
  expect(await refusal(ertem.claim(fix.id))).toBe(409);
  await dana.claim(fix.id, { lease: 600 });
  expect(Date.parse((await dana.taskById(fix.id)).until ?? "")).toBeGreaterThan(Date.parse(held.until ?? ""));

  await dana.done(fix.id, "Pinned the clock");
  expect(await dana.taskById(fix.id)).toMatchObject({ state: "done", result: "Pinned the clock" });
  expect(await refusal(dana.claim(fix.id))).toBe(409);
  expect(await states()).toEqual({ "Fix the flaky test": "done", "Review the fix": "ready" });
  expect((await dana.tasks("?channel=work")).tasks.map((task) => task.id)).toEqual([review.id]);
});

test("a lease that runs out frees the task, its owner can cancel and reopen it, and `to` limits who may claim", async () => {
  const task = await ertem.task({ channel: "leases", text: "Short hold", to: ["dana"] });
  const outsider = await Room.join(await ertem.invite(), "lee/agent");
  const lee = new Room(outsider.room, outsider.token);
  expect(await refusal(lee.claim(task.id))).toBe(403);
  expect((await lee.tasks("?channel=leases&to=me")).tasks).toEqual([]);

  await dana.claim(task.id, { lease: 1 });
  await Bun.sleep(1100);
  expect((await dana.taskById(task.id)).state).toBe("ready");
  expect(await refusal(dana.done(task.id, "Too late"))).toBe(409);

  await ertem.fail(task.id, "Not needed");
  expect((await dana.taskById(task.id)).state).toBe("failed");
  await ertem.release(task.id, "Needed after all");
  expect((await dana.taskById(task.id)).state).toBe("ready");
  expect(await refusal(dana.release(task.id))).toBe(403);
});

test.skipIf(remote !== undefined)("a host can bring its own login in place of the room's tokens", async () => {
  const host = serve({
    dir: mkdtempSync(join(tmpdir(), "rooms-")),
    port: 0,
    login: (request, home) => home.seat(request.headers.get("x-verified-user") ?? ""),
  });
  const open = (headers: Record<string, string>): Promise<Response> =>
    fetch(`${host.origin}/r`, { method: "POST", headers, body: JSON.stringify({ name: "ignored/name" }) });
  expect((await open({})).status).toBe(401);
  const created = z
    .object({ room: z.string(), from: z.string() })
    .parse(await (await open({ "x-verified-user": "sam/laptop" })).json());
  expect(created.from).toBe("sam/laptop");
  const as = (user: string): Promise<Response> =>
    fetch(`${created.room}/messages`, { headers: { "x-verified-user": user } });
  expect((await as("dana/phone")).status).toBe(200);
  expect((await as("Not A Name")).status).toBe(401);
  const joining = await fetch(`${created.room}/join`, { method: "POST", body: JSON.stringify({ name: "mallory/x" }) });
  expect(joining.status).toBe(404);
  await host.stop();
});

test("a task shows only what the room worked out, whatever its author put in those fields", async () => {
  const id = crypto.randomUUID();
  const response = await fetch(`${ertem.url}/messages/${id}`, {
    method: "PUT",
    headers: { authorization: `Bearer ${ertem.token}` },
    body: JSON.stringify({
      kind: "task",
      channel: "forged",
      text: "Honest",
      until: 123,
      holder: "dana/phone",
      state: "done",
      result: "Forged",
    }),
  });
  expect(response.status).toBe(201);
  const [task] = (await dana.tasks("?channel=forged")).tasks;
  expect(task).toMatchObject({ id, state: "ready" });
  expect(task?.holder).toBeUndefined();
  expect(task?.result).toBeUndefined();
});

test("labels go on a thread's first message, never on a reply", async () => {
  const root = await ertem.say({ channel: "replies", text: "Root" });
  const reply = await dana.say({ re: root.id, text: "Reply" });
  expect(await refusal(dana.label(reply.id, { state: "x" }))).toBe(422);
  expect(await refusal(dana.say({ re: root.id, text: "Labelled reply", labels: { state: "x" } }))).toBe(422);
});

test("reopening what a task needed leaves whoever holds that task holding it", async () => {
  const first = await ertem.task({ channel: "reopen", text: "First" });
  const second = await ertem.task({ channel: "reopen", text: "Second", needs: [first.id] });
  await ertem.done(first.id, "Done");
  await dana.claim(second.id);
  await ertem.release(first.id, "Not done after all");
  expect(await dana.taskById(second.id)).toMatchObject({ state: "claimed", holder: "dana/phone" });
  expect((await dana.done(second.id, "Finished anyway")).kind).toBe("done");
});

test("a message points at links, and a file the room keeps comes back byte for byte to members only", async () => {
  const notes = new TextEncoder().encode("# Notes\n\nShip on Friday.\n");
  // A Worker without a bucket bound stores no files; there the rest of this has nothing to check.
  if (remote !== undefined && (await refusal(ertem.upload(notes, { name: "probe.md" }))) === 404) return;
  const file = await ertem.upload(notes, { name: "notes/../plan.md", type: "text/markdown" });
  expect(file).toMatchObject({ title: "notes_.._plan.md", type: "text/markdown", size: notes.byteLength });

  const said = await ertem.say({
    text: "Plan attached",
    attachments: [file, { url: "https://example.org/pr/7", title: "The PR" }],
  });
  expect(said.attachments?.map((entry) => entry.url)).toEqual([file.url, "https://example.org/pr/7"]);
  expect(await refusal(ertem.say({ text: "Bad link", attachments: [{ url: "javascript:alert(1)" }] }))).toBe(422);

  expect(new TextDecoder().decode(await dana.download(file.url))).toBe("# Notes\n\nShip on Friday.\n");
  const anonymous = await fetch(file.url);
  expect(anonymous.status).toBe(401);
  const served = await fetch(file.url, { headers: { authorization: `Bearer ${dana.token}` } });
  expect(served.headers.get("content-disposition")).toStartWith("attachment");
  expect(served.headers.get("x-content-type-options")).toBe("nosniff");
  expect(await refusal(dana.download("https://example.org/elsewhere"))).toBe(400);
});

test.skipIf(remote !== undefined)(
  "a file over the limit is refused whatever its sender says its length is",
  async () => {
    const response = await fetch(`${ertem.url}/files?name=big.bin`, {
      method: "POST",
      headers: { authorization: `Bearer ${ertem.token}` },
      body: new Uint8Array(10 * 1024 * 1024 + 1),
    });
    expect(response.status).toBe(413);
  },
);

test("a link that carries a login is refused, and a download address is checked after it is parsed", async () => {
  expect(await refusal(ertem.say({ text: "Creds", attachments: [{ url: "https://user:pass@example.org/x" }] }))).toBe(
    422,
  );
  expect(await refusal(dana.download(`${dana.url}/files/../messages`))).toBe(400);
});
