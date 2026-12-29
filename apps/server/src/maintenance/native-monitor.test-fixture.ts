import nativeCore from "~/workers/core-worker";
import { type Recording, recording } from "~/test-support/recording.test-fixture";
import { UserStore as NativeUser } from "~/test-support/settled-worker.test-fixture";

export * from "~/test-support/settled-worker.test-fixture";

type Core = Parameters<typeof nativeCore.scheduled>[1];

type Owner = ConstructorParameters<typeof NativeUser>[1];

const metrics = (): Promise<QueueMetrics> => Promise.resolve({ backlogCount: 3, backlogBytes: 60 });

export default {
  ...nativeCore,
  scheduled: (controller: ScheduledController, env: Core): Promise<void> =>
    nativeCore.scheduled(controller, {
      ...env,
      WEEKLY_DELIVERY_QUEUE: { metrics },
      OPERATIONAL_CANARY_QUEUE: {
        metrics,
        send: (): Promise<QueueSendResponse> =>
          Promise.resolve({ metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } }),
        sendBatch: (): Promise<never> => Promise.reject(new Error("unexpected batch")),
      },
    }),
};

export class UserStore extends NativeUser {
  private readonly sampled: Recording<string>;
  constructor(state: DurableObjectState, env: Owner) {
    const sampled = recording<string>();
    const workflow = env.WEEKLY_DELIVERY_WORKFLOW;

    super(state, {
      ...env,
      WEEKLY_DELIVERY_WORKFLOW: {
        get: (id): Promise<WorkflowInstance> => {
          sampled.push(id);

          return workflow.get(id);
        },
        create: workflow.create.bind(workflow),
        createBatch: workflow.createBatch.bind(workflow),
        deleteBatch: workflow.deleteBatch.bind(workflow),
      },
    });
    this.sampled = sampled;
  }
  override fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    return url.pathname === "/sampled-workflows" ? this.sampled.answer(url) : super.fetch(request);
  }
}
