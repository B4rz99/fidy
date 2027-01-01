import { Clock, Effect, Schema } from "effect";
import { directoryName } from "~/directory/directory-contract";
import { maintenanceName, registerLifetimeUrl } from "~/maintenance/maintenance-contract";
import { storeReadinessUrl } from "~/runtime/sqlite/sqlite-contract";
import { newId } from "~/secret-material/secret-material";
import { type InboundContent, inboundWith } from "~/test-support/signed-whatsapp.test-fixture";
import { maintenanceOf, native } from "~/test-support/user-store.test-fixture";
import { type Fidy, openFidy } from "./in-process-fidy.test-fixture";

type Inbound = Parameters<typeof inboundWith>[1] & Readonly<{ message: string }>;

type Options = Partial<Omit<Inbound, "content">>;

const betweenMessagesMs = 2000;

const Button = Schema.Struct({ id: Schema.String, title: Schema.String });

const SentMessages = Schema.Struct({
  id: Schema.String,
  body: Schema.Struct({
    recipient: Schema.optionalKey(Schema.String),
    text: Schema.optionalKey(Schema.Struct({ body: Schema.String })),
    interactive: Schema.optionalKey(
      Schema.Struct({
        body: Schema.Struct({ text: Schema.String }),
        action: Schema.Struct({ buttons: Schema.Array(Schema.Struct({ reply: Button })) }),
      })
    ),
  }),
}).pipe(Schema.Array);

export const textOf = (body: string): InboundContent => ({ type: "text", text: { body } });

export const buttonOf = (button: typeof Button.Type): InboundContent => ({
  type: "interactive",
  interactive: { type: "button_reply", button_reply: button },
});

export const acceptance = buttonOf({ id: "fidy-consent-accept", title: "Acepto" });

type Fault = Readonly<{
  owner: "Directory" | "Maintenance" | "UserStore";
  name: string;
  event: string;
}>;

export const directoryFault = (event: string): Fault => ({
  owner: "Directory",
  name: directoryName,
  event,
});

export const maintenanceFault = (event: string): Fault => ({
  owner: "Maintenance",
  name: maintenanceName,
  event,
});

export const userFault = ({ user, event }: Readonly<{ user: string; event: string }>): Fault => ({
  owner: "UserStore",
  name: user,
  event,
});

const messagesOf = Effect.fn(function* (reply: Response) {
  const messages = yield* Schema.decodeUnknownEffect(SentMessages)(
    yield* native(() => reply.json())
  );

  return messages.map(({ id, body }) => ({
    id,
    recipient: body.recipient,
    text: body.interactive?.body.text ?? body.text?.body,
    buttons: body.interactive?.action.buttons.map(({ reply: button }) => button) ?? [],
  }));
});

const openChat = Effect.fn(function* (fidy: Fidy) {
  const control = (path: string, init?: RequestInit): Effect.Effect<Response> =>
    native(() => fidy.provider.fetch(new Request("https://fixture.invalid" + path, init)));

  yield* control("/release");
  const sent = Effect.flatMap(control("/kapso"), messagesOf);

  const compose = Effect.fn(function* (content: InboundContent, options: Options = {}) {
    yield* fidy.advance(betweenMessagesMs);

    return {
      caller: "CO.Alice",
      message: newId(),
      occurredMs: yield* Clock.currentTimeMillis,
      ...options,
      content,
    } satisfies Inbound;
  });

  const deliver = (inbound: Inbound): Effect.Effect<number, Schema.SchemaError> =>
    Effect.map(inboundWith(fidy.runtime, inbound), ({ status }) => status);

  const send = Effect.fn(function* (content: InboundContent, options: Options = {}) {
    return yield* deliver(yield* compose(content, options));
  });

  return { control, sent, compose, deliver, send };
});

export const during = Effect.fn(function* <A, E>(
  { runtime }: Pick<Fidy, "runtime">,
  { owner, name, event }: Fault,
  work: Effect.Effect<A, E>
) {
  const store = yield* native(() => runtime.unsafeGetDurableObjectStorage("core", owner, { name }));

  yield* native(() =>
    store.exec(
      `CREATE TRIGGER unavailable BEFORE ${event} BEGIN SELECT RAISE(ABORT,'unavailable'); END`
    )
  );
  const result = yield* work;
  yield* native(() => store.exec("DROP TRIGGER unavailable"));

  return result;
});

export const overtaken = Effect.fn(function* <A, E>(
  { runtime }: Pick<Fidy, "runtime">,
  overtaking: Effect.Effect<A, E>
) {
  const registry = yield* maintenanceOf(runtime)(maintenanceName);
  const fetch = registry.fetch.bind(registry);
  const run = Effect.runPromiseWith(yield* Effect.context<never>());

  Object.assign(registry, {
    fetch: (url: string, init?: Parameters<typeof fetch>[1]) => {
      if (url !== registerLifetimeUrl) return fetch(url, init);
      Object.assign(registry, { fetch });

      return run(overtaking).then(() => fetch(url, init));
    },
  });
});

const Reserved = Schema.Tuple([Schema.Struct({ user_id: Schema.String })]);

export const openSignup = Effect.fn(function* (overrides: Parameters<typeof openFidy>[0] = {}) {
  const fidy = yield* openFidy(overrides);
  yield* native(() => fidy.directory.fetch(storeReadinessUrl));
  const registry = yield* maintenanceOf(fidy.runtime)(maintenanceName);
  yield* native(() => registry.fetch(storeReadinessUrl));
  const chat = yield* openChat(fidy);

  const invited = Effect.gen(function* () {
    yield* chat.send(textOf("hola"));
    const invitation = (yield* chat.sent).at(-1);

    if (invitation === undefined) return yield* Effect.die("No invitation was sent");

    return {
      id: invitation.id,
      tap: yield* chat.compose(acceptance, { reply: invitation.id }),
    };
  });

  const reservedUser = Effect.suspend(() =>
    Schema.decodeUnknownEffect(Reserved)(fidy.directory.rows("SELECT user_id FROM whatsapp_routes"))
  ).pipe(Effect.map(([{ user_id: user }]) => user));

  const signedUp = Effect.gen(function* () {
    const { id, tap } = yield* invited;
    yield* chat.deliver(tap);

    return { id, user: yield* reservedUser };
  });

  return { ...fidy, ...chat, invited, reservedUser, signedUp };
});
