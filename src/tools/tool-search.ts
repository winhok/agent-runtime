import { z } from "zod";
import type { ExecutableTool, ToolSelection } from "./registry.js";

export interface ToolSearchTarget {
  searchTools(
    query: string,
    selection?: ToolSelection,
  ): Array<{
    name: string;
    description: string;
    inputJsonSchema?: Record<string, unknown>;
  }>;
}

export function createToolSearchTool(
  registry: ToolSearchTarget,
  selection?: ToolSelection,
): ExecutableTool<{ query: string }> {
  return {
    name: "tool_search",
    description:
      "Fetch a deferred tool’s full definition. Provide a tool name from the deferred-tool list in the prompt to retrieve its parameter schema.",
    inputSchema: z.object({ query: z.string() }).strict(),
    capabilities: ["read"],
    isConcurrencySafe: true,
    execute: ({ query }) => {
      const results = registry.searchTools(query, selection);
      if (results.length === 0) return Promise.resolve(`No tool found: ${query}`);
      return Promise.resolve(
        results.map((tool) => ({
          name: tool.name,
          description: tool.description,
          parameters: tool.inputJsonSchema,
        })),
      );
    },
  };
}
