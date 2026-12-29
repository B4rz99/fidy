import { Option } from "effect";
import { InProcessStorage, asDurableObjectStorage } from "./in-process-storage.test-fixture";

type Instance = {
  readonly fetch: (request: Request) => Response | Promise<Response>;
  readonly alarm: () => void | Promise<void>;
};

type ObjectClass<Environment> = new (
  state: DurableObjectState,
  environment: Environment
) => Pick<Instance, "fetch"> & Partial<Instance>;

class InProcessId {
  readonly name: string;
  constructor(name: string) {
    this.name = name;
  }
  equals(other: DurableObjectId): boolean {
    return other.name === this.name;
  }
  toString(): string {
    return this.name;
  }
}

class InProcessState {
  readonly id: InProcessId;
  readonly storage: InProcessStorage;
  ready: Promise<unknown> = Promise.resolve();
  readonly background: Array<Promise<unknown>> = [];
  private readonly aborted: () => void;
  constructor(id: InProcessId, storage: InProcessStorage, aborted: () => void) {
    this.id = id;
    this.storage = storage;
    this.aborted = aborted;
  }
  waitUntil(work: Promise<unknown>): void {
    this.background.push(work.catch(() => undefined));
  }
  blockConcurrencyWhile<Result>(work: () => Promise<Result>): Promise<Result> {
    const result = work();
    this.ready = result;

    return result;
  }
  abort(): void {
    this.aborted();
  }
}

const isDurableObjectState = (
  state: InProcessState
): state is InProcessState & DurableObjectState => state.storage.sql.databaseSize >= 0;

type Activation<Environment> = {
  readonly state: InProcessState;
  readonly instance: InstanceType<ObjectClass<Environment>>;
};

const schemas = new WeakMap<ObjectClass<never>, Uint8Array>();

export class InProcessObject<Environment> {
  readonly id: InProcessId;
  readonly storage: ReturnType<typeof asDurableObjectStorage>;
  private readonly copied: Option.Option<ObjectClass<never>>;
  private readonly create: (state: DurableObjectState) => Activation<Environment>["instance"];
  private live = Option.none<Activation<Environment>>();
  constructor(
    id: InProcessId,
    create: InProcessObject<Environment>["create"],
    copied: InProcessObject<Environment>["copied"] = Option.none()
  ) {
    this.id = id;
    this.copied = copied;
    this.storage = asDurableObjectStorage(
      new InProcessStorage(
        Option.flatMap(copied, (Class) => Option.fromUndefinedOr(schemas.get(Class)))
      )
    );
    this.create = create;
  }
  evict(): void {
    this.live = Option.none();
  }
  settled(): Promise<void> {
    return Promise.all(
      Option.match(this.live, { onNone: () => [], onSome: ({ state }) => state.background })
    ).then(() => undefined);
  }
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    return this.activate().then((instance) => instance.fetch(new Request(input, init)));
  }
  runAlarm(): Promise<void> {
    return this.storage
      .deleteAlarm()
      .then(() => this.activate())
      .then((instance) => instance.alarm?.());
  }
  private activate(): Promise<Activation<Environment>["instance"]> {
    const empty = this.storage.sql.databaseSize === 0;
    const active = Option.getOrElse(this.live, () => this.construct());
    this.live = Option.some(active);

    return active.state.ready.then(
      () => {
        if (empty && Option.isSome(this.copied)) {
          schemas.set(this.copied.value, this.storage.database.serialize());
        }

        return active.instance;
      },
      (cause: unknown) => {
        this.evict();
        throw cause;
      }
    );
  }
  private construct(): Activation<Environment> {
    const state = new InProcessState(this.id, this.storage, () => {
      this.evict();
    });

    if (!isDurableObjectState(state)) throw new Error("In-process storage did not open");

    return { state, instance: this.create(state) };
  }
}

export class InProcessNamespace<Environment> {
  private readonly objects = new Map<string, InProcessObject<Environment>>();
  private readonly Class: ObjectClass<Environment>;
  private readonly environment: () => Environment;
  private readonly schema: "migrated" | "copied";
  constructor(
    Class: ObjectClass<Environment>,
    environment: () => Environment,
    schema: "migrated" | "copied" = "migrated"
  ) {
    this.Class = Class;
    this.environment = environment;
    this.schema = schema;
  }
  idFromName(name: string): InProcessId {
    return new InProcessId(name);
  }
  get(id: InProcessId): InProcessObject<Environment> {
    return this.getByName(id.name);
  }
  getByName(name: string): InProcessObject<Environment> {
    const object =
      this.objects.get(name) ??
      new InProcessObject<Environment>(
        this.idFromName(name),
        (state) => new this.Class(state, this.environment()),
        this.schema === "copied" ? Option.some(this.Class) : Option.none()
      );

    this.objects.set(name, object);

    return object;
  }
}

export const isDurableObjectNamespace = <Environment>(
  namespace: InProcessNamespace<Environment>
): namespace is InProcessNamespace<Environment> & DurableObjectNamespace =>
  namespace.idFromName("probe").name === "probe";
