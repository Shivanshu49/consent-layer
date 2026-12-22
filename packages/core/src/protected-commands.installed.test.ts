import { vi } from "vitest";

// Every rule 1c test once more, as an installed gateway sees a checkout: it does not know where it is.
vi.stubEnv("RULE_1C_GATEWAY", "installed");
await import("./protected-commands.test.js");
