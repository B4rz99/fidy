import { Effect } from "effect";
import {
  Maintenance as NativeMaintenance,
  UserStore as NativeUserStore,
} from "~/test-support/settled-worker.test-fixture";
import { OwnerWorkRecovery } from "~/runtime/sqlite/sqlite";
import { ownerCheckUrl } from "./maintenance-contract";

export * from "~/test-support/settled-worker.test-fixture";

export { default } from "~/test-support/settled-worker.test-fixture";

type Environment = ConstructorParameters<typeof NativeMaintenance>[1];

export class Maintenance extends NativeMaintenance {
  private readonly requests;
  constructor(state: DurableObjectState, env: Environment) {
    const requests = { active: 0 };
    const users = env.USER_STORE;

    super(state, {
      ...env,
      USER_STORE: users && {
        getByName: (name): Pick<Fetcher, "fetch"> => ({
          fetch: (input, init): Promise<Response> => {
            requests.active += 1;

            return users
              .getByName(name)
              .fetch(input, init)
              .finally(() => {
                requests.active -= 1;
              });
          },
        }),
      },
    });
    this.requests = requests;
  }
  override fetch(request: Request): Promise<Response> {
    return request.url === "https://fixture.invalid/active-requests"
      ? Promise.resolve(Response.json(this.requests.active))
      : super.fetch(request);
  }
}

const hungUserSuffix = "ffff";

const digestLength = 64;

export class UserStore extends NativeUserStore {
  override fetch(request: Request): Promise<Response> {
    if (request.url === ownerCheckUrl && this.ctx.id.name?.endsWith(hungUserSuffix) === true) {
      return Promise.withResolvers<Response>().promise;
    }

    return request.url === "https://fixture.invalid/commit-then-crash"
      ? this.crashAfterCommit()
      : super.fetch(request);
  }

  private crashAfterCommit(): Promise<Response> {
    const { storage } = this.ctx;

    const commit = (): Promise<Response> => {
      storage.sql.exec(
        "INSERT INTO canonical_request_receipts VALUES (?,?,'transactions.createTransaction',?,0,200,NULL)",
        this.ctx.id.name ?? "",
        "a".repeat(digestLength),
        "b".repeat(digestLength)
      );

      return storage.sync().then(() => {
        this.ctx.abort("fixture crash after commit before alarm");

        return new Response(null, { status: 204 });
      });
    };

    return Effect.runPromise(
      new OwnerWorkRecovery(this.ctx, this.env.MAINTENANCE).run(commit, () => true)
    );
  }
}
