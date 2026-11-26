import { Logger } from "@nestjs/common";
import { Queue, Worker } from "bullmq";
import { z } from "zod";
import type { ActionsService, Timers } from "./actions.service.js";

const QUEUE = "consent-actions";
const JobData = z.strictObject({ id: z.string().min(1).max(64) });
const logger = new Logger("Timers");
const errorText = (err: unknown) =>
  (err instanceof Error ? err.message : String(err)).slice(0, 200);

/** BullMQ delayed jobs: `fire` when an undo window ends, `expire` when an ASK times out. */
export class BullTimers implements Timers {
  private readonly queue: Queue;

  constructor(redisUrl: string) {
    // Fail fast while Redis is down instead of queueing in memory; the sweep is the backstop.
    this.queue = new Queue(QUEUE, {
      connection: { url: redisUrl, enableOfflineQueue: false },
    });
    this.queue.on("error", (err) => logger.warn(`Queue: ${errorText(err)}`));
  }

  fire(id: string, at: Date) {
    return this.add("fire", id, at);
  }

  expire(id: string, at: Date) {
    return this.add("expire", id, at);
  }

  private add(name: "fire" | "expire", id: string, at: Date) {
    return this.queue.add(
      name,
      { id },
      {
        jobId: `${name}-${id}`,
        delay: Math.max(0, at.getTime() - Date.now()),
        attempts: 5,
        backoff: { type: "exponential", delay: 1000 },
        removeOnComplete: true,
        removeOnFail: 1000,
      },
    );
  }

  close() {
    return this.queue.close();
  }
}

/** Runs the jobs. Both handlers re-check the row under its lock, so a late or repeated job is harmless. */
export function startTimerWorker(
  redisUrl: string,
  service: ActionsService,
): Worker {
  const worker = new Worker(
    QUEUE,
    async (job) => {
      const { id } = JobData.parse(job.data);
      if (job.name === "fire") await service.fire(id);
      else if (job.name === "expire") await service.expire(id);
    },
    { connection: { url: redisUrl, maxRetriesPerRequest: null } },
  );
  worker.on("error", (err) => logger.warn(`Worker: ${errorText(err)}`));
  return worker;
}
