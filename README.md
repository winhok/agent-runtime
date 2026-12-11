<div align="center">

# Agent Runtime

`@knolume/runtime`

A composable TypeScript runtime for agent loops, tool execution, context, memory, retrieval, guardrails, and sub-agents.

English · [简体中文](README.zh-CN.md)

[![CI](https://github.com/winhok/agent-runtime/actions/workflows/ci.yml/badge.svg)](https://github.com/winhok/agent-runtime/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/winhok/agent-runtime)](https://github.com/winhok/agent-runtime/releases)
[![MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)](tsconfig.json)

[Quick start](#run-locally) · [Integration](#use-in-an-application) · [Verification](#verification) · [Guardrails](docs/guardrails.md)

</div>

## Runtime layers

```mermaid
flowchart TD
    Host["Host application"] --> Protocol["Protocol schemas · requests and events"]
    Host --> Loop["Agent loop · Vercel AI SDK"]
    Loop --> Model["Host-selected language model"]
    Loop --> Context["Context · memory · retrieval · skills"]
    Loop --> Tools["Tool runtime · registry · execution pipeline"]
    Tools --> Policy["Host tools · permission policy · approval · hooks"]
    Loop --> Audit["Run events · traces · usage"]
```

The host supplies identity, model configuration, tools, and policy. The runtime coordinates each run and exposes the results through API returns, stream events, and optional traces.

## Core capabilities

| Capability | Implementation |
| --- | --- |
| Agent loop, streaming events, retries, cancellation, and loop detection | [`src/harness/agent/`](src/harness/agent/) |
| Tool registration, execution, capability filtering, permissions, approvals, and hooks | [`src/tools/`](src/tools/) |
| MCP tool contracts and adapters (host-provided client) | [`src/tools/mcp/`](src/tools/mcp/) |
| Prompt assembly, project rules, compression, and context limits | [`src/harness/context/`](src/harness/context/) |
| Memory storage, search, and validation | [`src/harness/memory/`](src/harness/memory/) |
| Document chunking, embeddings, SQLite vector search, and retrieval | [`src/harness/rag/`](src/harness/rag/) |
| Input, tool, and output guardrails; evaluation and recovery | [`src/harness/guardrails/`](src/harness/guardrails/) |
| Skill loading and frozen per-run views | [`src/harness/skills/`](src/harness/skills/) |
| Sub-agent profiles, dispatch, and run tracking | [`src/harness/agents/`](src/harness/agents/) |
| Session persistence, traces, and usage records | [`session/`](src/harness/session/), [`trace/`](src/harness/trace/), [`usage/`](src/harness/usage/) |
| Run, tool, approval, workspace, and transfer schemas | [`src/protocol/`](src/protocol/) |

## Run locally

Use Node.js 26 and pnpm 12.5.1, as specified in [`package.json`](package.json). Native SQLite dependencies may require a C/C++ build toolchain when no prebuilt binary is available.

```sh
git clone https://github.com/winhok/agent-runtime.git
cd agent-runtime
pnpm install --frozen-lockfile
pnpm build
pnpm example
node examples/tool-pipeline-agent.mjs
```

Both examples use a deterministic model and run without credentials or network access.

| Command | What it demonstrates |
| --- | --- |
| `pnpm example` | [Basic agent](examples/basic-agent.mjs) streams an answer and prints the run lifecycle. |
| `node examples/tool-pipeline-agent.mjs` | [Tool pipeline agent](examples/tool-pipeline-agent.mjs) connects a registry and execution pipeline to `getTools`. A read is allowed, one write receives host approval, and another is rejected before execution. Pre and post hooks transform inputs and outputs, and the example checks its audit log and temporary trace. |

## Use in an application

Install a versioned package asset from [GitHub Releases](https://github.com/winhok/agent-runtime/releases). For `v0.4.0`:

```sh
pnpm add https://github.com/winhok/agent-runtime/releases/download/v0.4.0/knolume-runtime-0.4.0.tgz
```

The package has three main entry points:

```ts
import { agentLoop, type AgentToolRuntime } from "@knolume/runtime";
import { ToolRegistry, ToolExecutionPipeline } from "@knolume/runtime/tools";
import { createAgentRunRequestSchema } from "@knolume/runtime/protocol";
```

Pass an AI SDK `LanguageModel`, messages, a system prompt, and an `AgentToolRuntime` to `agentLoop`. The tool runtime implements `getTools(selection)` and connects the agent loop to host-provided tools and policy. See the [tool pipeline example](examples/tool-pipeline-agent.mjs).

With `forceFinalStep: true`, if the run reaches `maxSteps`, the model receives `toolChoice: "none"` on that step. Builds from this source tree also accept `finalStepPrompt` to replace the built-in English instruction for that step.

New context snapshots use an English envelope. `PromptSnapshotState.restore()` also accepts legacy Chinese envelopes and verifies the digest against the persisted body.

The host also owns tenant isolation, credentials, data retention, storage access, and sandbox/network restrictions. Protocol schemas describe requests and events; the host implements the server and durable job lifecycle.

### Vercel AI SDK providers

Install both adapters for this example with `pnpm add @ai-sdk/openai @ai-sdk/anthropic`. The host configures `OPENAI_API_KEY` or `ANTHROPIC_API_KEY` for the selected provider before calling the function.

```ts
import { anthropic } from "@ai-sdk/anthropic";
import { openai } from "@ai-sdk/openai";
import { agentLoop, type AgentLoopOptions } from "@knolume/runtime";

export function runWithProvider(provider: "openai" | "anthropic") {
  const model: AgentLoopOptions["model"] = provider === "openai"
    ? openai("gpt-5.4")
    : anthropic("claude-sonnet-4-6");

  return agentLoop({
    model,
    system: "Answer briefly.",
    messages: [{ role: "user", content: "Explain context compaction." }],
    toolRuntime: { getTools: () => ({}) },
  });
}
```

### Guardrails

Optional `guardrails` check input, tool input/output, and generated output. The runtime provides scheduling, cancellation, buffering, audit events, and recovery hooks; the host supplies rules, trusted context, and checker models.

Guarded execution buffers content until checks pass. Shadow mode records outcomes without enforcement. Output checks cannot undo tool side effects, so resource permissions and approval remain part of the host's tool execution policy.

See [Guardrails](docs/guardrails.md) for configuration, execution guarantees, evaluation, output recovery, and child-run propagation.

### Embedding caches

Embedding caches are isolated by embedding-function identity. Reuse a function for cache hits; create a new function when changing models or configuration.

## Verification

```sh
pnpm typecheck
pnpm test
pnpm test:coverage
pnpm build
pnpm example
node examples/tool-pipeline-agent.mjs
pnpm pack
```

Coverage uses V8 and includes all production `src/**/*.ts` files, including files not imported by tests, while excluding `*.spec.ts`. Open `coverage/index.html` for details or read `coverage/coverage-summary.json`. Generated reports are ignored by Git.

CI runs the frozen install, typecheck, tests, build, both offline examples, and pack. Tests use temporary local files or databases, deterministic models, and mocked HTTP.

## Relationship to coding-agent

Agent Runtime carries forward the reusable core extracted from [coding-agent](https://github.com/winhok/coding-agent), previously named Runframe. Core runtime development continues here; the archived repository preserves the coding application and its CLI, Feishu, and scheduled-task integrations.

In the historical application, [`src/index.ts`](https://github.com/winhok/coding-agent/blob/main/src/index.ts) starts the CLI, while [`src/main.ts`](https://github.com/winhok/coding-agent/blob/main/src/main.ts) assembles models, tools, configuration, Feishu, and Cron.

This package exposes runtime APIs and transport schemas. Your application owns the entry points, authentication, HTTP/SSE transport, product configuration, and concrete file, shell, Git, or business tools. Migrating from coding-agent requires adapting those integrations and checking persisted data formats; the two repositories are not interchangeable packages.

## Development

Develop runtime changes here and pin a versioned release asset in consuming applications. Commit the consumer lockfile and retain older assets for rollback. `pnpm pack` builds the package before creating the archive.

For AI SDK integration work, the optional [official Vercel skill](https://github.com/vercel/ai/tree/main/skills/use-ai-sdk) covers streaming, tools, messages, and usage. A one-off v6-to-v7 migration review can use:

```sh
npx skills use vercel/ai@migrate-ai-sdk-v6-to-v7
```

The runtime already uses AI SDK 7; ordinary v7 patch upgrades do not require this migration skill. Contributor skills are development aids, not runtime dependencies.

## Help and contributions

Use [Issues](https://github.com/winhok/agent-runtime/issues) for bug reports and feature requests. Include a minimal reproduction, Node.js/pnpm/package versions, and relevant errors; remove credentials and user data.

Focused pull requests are welcome. Add tests for behavior changes, keep English and Chinese documentation aligned for API changes, and run the verification commands above. Maintained by [winhok](https://github.com/winhok).

## License

[MIT](LICENSE). Third-party dependencies retain their own licenses; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
