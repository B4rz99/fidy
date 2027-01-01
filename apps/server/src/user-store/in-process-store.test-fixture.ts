import { Effect, type Option } from "effect";
import { sqliteStoreLayer } from "~/runtime/sqlite/sqlite";
import {
  InProcessStorage,
  asDurableObjectStorage,
} from "~/test-support/in-process-storage.test-fixture";
import { userStoreHistory } from "./user-store";

const ceilingBytes = "1000000000";

type Binding = string | number;

export const inProcessStore = Effect.sync(() => {
  const storage = asDurableObjectStorage(new InProcessStorage());

  storage.transactionSync(() => {
    for (const statement of userStoreHistory.baseline.statements) storage.sql.exec(statement);
  });

  return {
    exec: (sql: string, ...params: ReadonlyArray<Binding>): ReadonlyArray<object> =>
      storage.sql.exec(sql, ...params).toArray(),
    layer: sqliteStoreLayer({ storage, owner: "user", ceilingBytes }),
    alarm: { storage, scheduled: (): Option.Option<number> => storage.alarm },
  };
});
