import { z } from "zod";

export const KINDS = ["say", "ask", "answer", "take"] as const;
export const MAX_TEXT = 16_000;

const NAME_PART = "[a-z0-9][a-z0-9-]{0,31}";
export const Name = z.string().regex(new RegExp(`^${NAME_PART}(/${NAME_PART})?$`), {
  error: "a name is `person` or `person/agent`: lowercase letters, digits and hyphens",
});

/** What an author sends. `from` and `at` are the room's to set, so they are dropped here. */
export const Draft = z
  .looseObject({
    kind: z.enum(KINDS),
    text: z.string().min(1).max(MAX_TEXT),
    to: z.array(Name).min(1).max(50).optional(),
    re: z.uuid().optional(),
  })
  .transform(({ id: _id, from: _from, at: _at, ...draft }) => draft)
  .refine((draft) => draft.kind === "say" || draft.kind === "ask" || draft.re !== undefined, {
    error: "`answer` and `take` need `re`: the id of the ask they respond to",
    path: ["re"],
  });
export type Draft = z.infer<typeof Draft>;

export const Message = z.looseObject({
  id: z.uuid(),
  from: Name,
  at: z.iso.datetime(),
  kind: z.enum(KINDS),
  text: z.string(),
  to: z.array(Name).optional(),
  re: z.uuid().optional(),
});
export type Message = z.infer<typeof Message>;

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
