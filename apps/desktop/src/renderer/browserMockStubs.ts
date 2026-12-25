/**
 * Typed stand-ins for the `window.ade` members the browser preview does not act out.
 *
 * Each table is checked against the preload contract: a member the contract does not have, or an
 * answer of the wrong shape, fails the typecheck.
 *
 * These return plain objects for the names they are given, not a Proxy that answers for any name.
 * The renderer reads `window.ade.x?.y` and `typeof window.ade.x.y` to learn what this build can do,
 * and the preview's own modules spread these namespaces. A catch-all would turn every such check on
 * and disappear in a spread.
 *
 * A stub whose answer does not match today's contract cannot go in a table. It stays in
 * `browserMock.ts` as `resolved(...)` or `resolvedArg(...)`, next to the handlers with real behavior.
 */

/** The preload contract the preview stands in for. */
export type Ade = Window["ade"];

type AnyFunction = (...args: never[]) => unknown;
type AsyncFunction = (...args: never[]) => Promise<unknown>;

/** A reply with fields left out: the preview may say less than the contract, never something else. */
type PartialReply<T> = unknown extends T
  ? T
  : T extends AnyFunction | string | number | boolean | bigint | symbol | null | undefined | void
    ? T
    : T extends readonly (infer Item)[]
      ? readonly PartialReply<Item>[]
      : { [Key in keyof T]?: PartialReply<T[Key]> };

/** The preview's plain "done", for members whose object reply names more than it has to tell. */
type Done<Reply> = Extract<Reply, object> extends readonly unknown[] ? never : { ok: true };

/** The answer each async member may be given; null and undefined mean "nothing to say". */
type StubReplies<Namespace> = {
  [Key in keyof Namespace as NonNullable<Namespace[Key]> extends AsyncFunction ? Key : never]?:
    NonNullable<Namespace[Key]> extends (...args: never[]) => Promise<infer Reply>
      ? PartialReply<Reply> | Done<Reply> | null | undefined
      : never;
};

/** The members of a namespace that subscribe a listener and hand back the unsubscribe. */
type EventName<Namespace> = {
  [Key in keyof Namespace]-?: NonNullable<Namespace[Key]> extends (...args: never[]) => () => void ? Key : never;
}[keyof Namespace] & string;

/** Members that resolve to the same value on every call. */
export function stubReplies<Namespace = never>(replies: StubReplies<NonNullable<Namespace>>): Partial<NonNullable<Namespace>> {
  return Object.fromEntries(
    Object.entries(replies).map(([name, reply]) => [name, async () => reply]),
  ) as Partial<NonNullable<Namespace>>;
}

/** Subscriptions that never fire; each still hands back an unsubscribe. */
export function stubEvents<Namespace = never>(...names: NoInfer<EventName<NonNullable<Namespace>>>[]): Partial<NonNullable<Namespace>> {
  return Object.fromEntries(names.map((name) => [name, () => () => {}])) as Partial<NonNullable<Namespace>>;
}
