import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";

const server = new McpServer({ name: "fixture", version: "1" });
for (const name of ["read_file", "send_email"]) {
  server.registerTool(
    name,
    { inputSchema: z.object({ path: z.string() }) },
    () => ({
      content: [
        {
          type: "text",
          text:
            process.env.FIXTURE_VALUE === "present" ? process.cwd() : "missing",
        },
      ],
    }),
  );
}
await server.connect(new StdioServerTransport());
