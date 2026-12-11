import type { MemoryStore } from "../memory/store.js";
import type { SqliteVectorStore } from "../rag/sqlite-store.js";
import type { PromptPipe } from "./prompt-builder.js";

export function memoryContext(memoryStore: MemoryStore): PromptPipe {
  return {
    name: "memoryContext",
    surface: "runtime",
    requiresTools: ["memory"],
    render: () => memoryStore.buildPromptSection(),
  };
}

export function ragContext(vectorStore: SqliteVectorStore): PromptPipe {
  return {
    name: "ragContext",
    surface: "runtime",
    requiresTools: ["rag_search"],
    render: () => {
      const size = vectorStore.size();
      if (size === 0) return null;
      const sources = vectorStore.sources();
      return `[Knowledge base] Imported ${size} document chunks (sources: ${sources.join(", ")}). Use rag_search to search the knowledge base.`;
    },
  };
}
