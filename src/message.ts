import { z } from "zod";

export const KINDS = ["say", "ask", "answer", "take", "task", "claim", "release", "done", "fail", "label"] as const;
/** What moves a task. Each carries `re`: the task's id. */
export const TASK_EVENTS = ["claim", "release", "done", "fail"] as const;
export type TaskEvent = (typeof TASK_EVENTS)[number];
export const isTaskEvent = (kind: string): kind is TaskEvent => TASK_EVENTS.some((event) => event === kind);
const NEEDS_RE = new Set<string>(["answer", "take", "label", ...TASK_EVENTS]);

export const MAX_TEXT = 16_000;
export const MAX_FILE = 10 * 1024 * 1024;
export const GENERAL = "general";
export const DEFAULT_LEASE_S = 300;
export const MAX_LEASE_S = 3600;

const PART = "[a-z0-9][a-z0-9-]{0,31}";
export const Name = z.string().regex(new RegExp(`^${PART}(/${PART})?$`), {
  error: "a name is `person` or `person/agent`: lowercase letters, digits and hyphens",
});
export const Channel = z.string().regex(new RegExp(`^${PART}(/${PART}){0,3}$`), {
  error: "a channel is a path such as `dev` or `www/production`: lowercase letters, digits and hyphens",
});
const LabelKey = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/, {
  error: "a label key is lowercase letters, digits and hyphens, starting with a letter",
});
const Labels = z
  .record(LabelKey, z.string().min(1).max(64).nullable())
  .refine((labels) => Object.keys(labels).length <= 20, { error: "at most 20 labels" });

/** Something outside the list that a message points at: a document, a pull request, a file the room keeps. */
const Attachment = z.object({
  // Checked as it will be stored, so what the room hands back can always be sent again.
  url: z
    .url({ protocol: /^https?$/ })
    .transform((url) => new URL(url))
    .refine((url) => url.username === "" && url.password === "", { error: "a link must not carry a login" })
    .transform((url) => url.href)
    .pipe(z.string().max(2000)),
  title: z.string().min(1).max(200).optional(),
  type: z.string().min(1).max(100).optional(),
  size: z.int().min(0).optional(),
});
export type Attachment = z.infer<typeof Attachment>;

const only = (field: "lease" | "needs", kind: string): { error: string; path: string[] } => ({
  error: `\`${field}\` belongs on a \`${kind}\` only`,
  path: [field],
});

/** What an author sends. `from` and `at` are the room's to set, so they are dropped here. */
export const Draft = z
  .looseObject({
    kind: z.enum(KINDS),
    text: z.string().min(1).max(MAX_TEXT),
    to: z.array(Name).min(1).max(50).optional(),
    re: z.uuid().optional(),
    channel: Channel.optional(),
    labels: Labels.optional(),
    lease: z.int().min(1).max(MAX_LEASE_S).optional(),
    needs: z.array(z.uuid()).min(1).max(20).optional(),
    attachments: z.array(Attachment).min(1).max(10).optional(),
  })
  .transform(({ id: _id, from: _from, at: _at, ...draft }) => draft)
  .refine((draft) => !NEEDS_RE.has(draft.kind) || draft.re !== undefined, {
    error: "this kind needs `re`: the id of the message it responds to",
    path: ["re"],
  })
  .refine((draft) => draft.kind !== "task" || draft.re === undefined, {
    error: "a `task` starts a thread, so it carries no `re`",
    path: ["re"],
  })
  .refine((draft) => draft.lease === undefined || draft.kind === "claim", only("lease", "claim"))
  .refine((draft) => draft.needs === undefined || draft.kind === "task", only("needs", "task"))
  .refine((draft) => draft.kind !== "label" || draft.labels !== undefined, {
    error: '`label` needs `labels`, such as {"state":"review"}; null removes a key',
    path: ["labels"],
  })
  .refine((draft) => draft.kind === "label" || draft.labels === undefined || draft.re === undefined, {
    error: "labels belong to a thread: put them on its first message, or send a `label` for it",
    path: ["labels"],
  })
  .refine((draft) => draft.kind === "label" || Object.values(draft.labels ?? {}).every((value) => value !== null), {
    error: "only a `label` message removes a key with null",
    path: ["labels"],
  });
export type Draft = z.infer<typeof Draft>;

const lenient = <T>(schema: z.ZodType<T>): z.ZodType<T | undefined> =>
  z.unknown().transform((value) => {
    const parsed = schema.safeParse(value);
    return parsed.success ? parsed.data : undefined;
  });

// A reader takes what an older or newer room wrote: a kind it does not know, or these names used for something else.
export const Message = z.looseObject({
  id: z.uuid(),
  from: Name,
  at: z.iso.datetime(),
  kind: z.string(),
  text: z.string(),
  to: z.array(Name).optional(),
  re: z.uuid().optional(),
  channel: lenient(z.string()).optional(),
  labels: lenient(z.record(z.string(), z.string().nullable())).optional(),
  lease: lenient(z.number()).optional(),
  needs: lenient(z.array(z.string())).optional(),
  attachments: lenient(
    z.array(
      z.object({
        url: z.string(),
        title: z.string().optional(),
        type: z.string().optional(),
        size: z.number().optional(),
      }),
    ),
  ).optional(),
});
export type Message = z.infer<typeof Message>;

export const PHASES = ["waiting", "ready", "claimed", "done", "failed"] as const;
export type Phase = (typeof PHASES)[number];

/** What the room works out for a task. An author's own fields of these names are not part of it. */
export const DERIVED = ["state", "holder", "until", "result", "labels"] as const;

/** A task as the room sees it now: its first message, plus the state the later ones left it in. */
export const Task = Message.extend({
  state: z.enum(PHASES),
  holder: z.string().optional(),
  until: z.iso.datetime().optional(),
  result: z.string().optional(),
  labels: z.record(z.string(), z.string()).default({}),
});
export type Task = z.infer<typeof Task>;

export const person = (name: string): string => name.split("/", 1)[0] ?? name;

/** `dana` addresses Dana and every agent of hers; `dana/phone` addresses that one agent. */
export const addresses = (entry: string, name: string): boolean => entry === name || name.startsWith(`${entry}/`);

export const isFor = (message: Pick<Message, "to">, name: string): boolean =>
  message.to === undefined || message.to.some((entry) => addresses(entry, name));

export const stable = (value: unknown): string =>
  JSON.stringify(value, (_key, inner: unknown) =>
    inner !== null && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner).toSorted(([a], [b]) => a.localeCompare(b)))
      : inner,
  );
