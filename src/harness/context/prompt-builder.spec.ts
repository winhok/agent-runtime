import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PromptBuilder, PromptSnapshotState, renderPromptSnapshot } from "./prompt-builder.js";

const context = {
  toolNames: new Set(["memory"]),
  deferredToolSummary: "",
  sessionMessageCount: 0,
  sessionId: "session-1",
};

describe("PromptBuilder", () => {
  it("separates authority surfaces and gates sections by available tools", () => {
    const assembly = new PromptBuilder()
      .pipe({ name: "rules", surface: "system", render: () => "rules" })
      .pipe({
        name: "memory",
        surface: "runtime",
        requiresTools: ["memory"],
        render: () => "index",
      })
      .pipe({
        name: "delegate",
        surface: "runtime",
        requiresTools: ["spawn_agent"],
        render: () => "delegate",
      })
      .assemble(context);

    expect(assembly.system).toBe("rules");
    expect(assembly.snapshots.find((snapshot) => snapshot.surface === "runtime")?.text).toBe(
      "index",
    );
  });

  it("emits a complete snapshot only when its digest changes", () => {
    const state = new PromptSnapshotState();
    const snapshot = new PromptBuilder()
      .pipe({ name: "memory", surface: "runtime", render: () => "index" })
      .assemble(context).snapshots[1];
    expect(state.selectUpdates([snapshot])).toEqual([snapshot]);
    expect(state.selectUpdates([snapshot])).toEqual([]);
    const persisted = renderPromptSnapshot(snapshot);
    expect(persisted.content).toContain("[Complete runtime context snapshot]");
    const restored = new PromptSnapshotState();
    restored.restore([persisted]);
    expect(restored.selectUpdates([snapshot])).toEqual([]);
  });

  it("restores both surfaces from legacy envelopes and preserves their body text", () => {
    const body = "  项目约定\nUse /工作区/记录.md verbatim.\n";
    const [workspace, runtime] = new PromptBuilder()
      .pipe({ name: "rules", surface: "workspace", render: () => body })
      .pipe({ name: "info", surface: "runtime", render: () => body })
      .assemble(context).snapshots;
    const state = new PromptSnapshotState();
    state.restore([legacySnapshot("workspace", body), legacySnapshot("runtime", body)]);

    expect(state.selectUpdates([workspace, runtime])).toEqual([]);
    expect(renderPromptSnapshot(workspace).content).toContain(`\n\n${body}\n</prompt-snapshot>`);
  });

  it("restores a verified legacy clear and rejects envelopes with altered bodies or surfaces", () => {
    const body = "会话内容";
    const emptyBody = "（当前没有此类上下文。）";
    const builder = new PromptBuilder().pipe({ name: "info", surface: "runtime", render: () => body });
    const runtime = builder.assemble(context).snapshots[1];
    const emptyRuntime = new PromptBuilder().assemble(context).snapshots[1];
    const state = new PromptSnapshotState();
    const clear = legacySnapshot("runtime", emptyBody);

    state.restore([legacySnapshot("runtime", body), clear]);
    expect(state.selectUpdates([emptyRuntime])).toEqual([]);

    for (const invalid of [
      clear.content.replace(emptyBody, ""),
      clear.content.replace(emptyBody, `${emptyBody}\n`),
      clear.content.replace("运行时上下文", "工作区上下文"),
    ]) {
      state.restore([legacySnapshot("runtime", body), { role: "user", content: invalid }]);
      expect(state.selectUpdates([runtime])).toEqual([]);
    }
  });
});

function legacySnapshot(surface: "workspace" | "runtime", body: string) {
  const digest = createHash("sha256").update(`${surface}\0${body}`).digest("hex");
  const label = surface === "workspace" ? "工作区上下文" : "运行时上下文";
  return {
    role: "user" as const,
    content: `<prompt-snapshot surface="${surface}" digest="${digest}">\n[${label}完整快照] 本快照替代此前同 surface 的所有快照。\n\n${body}\n</prompt-snapshot>`,
  };
}
