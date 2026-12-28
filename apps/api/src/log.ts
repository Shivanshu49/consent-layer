import { ConsoleLogger, type LogLevel } from "@nestjs/common";

/** The same format as the gateway: one JSON object a line, with `ts`, `level` and `event`. */
export class JsonLog extends ConsoleLogger {
  constructor(logLevels: LogLevel[] = ["error", "warn", "log"]) {
    super({ json: true, colors: false, logLevels });
  }

  protected override printAsJson(
    message: unknown,
    {
      context,
      logLevel,
      writeStreamType = "stdout",
      errorStack,
    }: Parameters<ConsoleLogger["printAsJson"]>[1],
  ): void {
    const line = {
      ts: new Date().toISOString(),
      level: logLevel === "log" ? "info" : logLevel,
      event: "api",
      ...(context ? { source: context } : {}),
      ...(message !== null && typeof message === "object"
        ? message
        : { message: String(message) }),
      ...(typeof errorStack === "string" ? { stack: errorStack } : {}),
    };
    process[writeStreamType].write(`${JSON.stringify(line)}\n`);
  }
}
