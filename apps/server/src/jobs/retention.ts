import type { FastifyInstance } from "fastify";
/** 回收站和未引用附件每天检查一次，其他任务按各自的周期执行。 */
export function registerRetentionScheduler(
  app: FastifyInstance,
  maintain: () => Promise<void>,
  intervalMs = 60_000,
) {
  let timer: ReturnType<typeof setInterval> | undefined;
  let pending: Promise<void> | undefined;
  let closing = false;
  const run = () => {
    if (closing || pending) return pending;
    pending = maintain()
      .catch((err: unknown) => {
        app.log.error({ err }, "Retention maintenance failed");
      })
      .finally(() => {
        pending = undefined;
      });
    return pending;
  };
  app.addHook("onReady", async () => {
    await run();
    timer = setInterval(() => {
      void run();
    }, intervalMs);
    timer.unref();
  });
  // preClose finishes before app.ts closes the database in onClose.
  app.addHook("preClose", async () => {
    closing = true;
    if (timer) clearInterval(timer);
    await pending;
  });
}
