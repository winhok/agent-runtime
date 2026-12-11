import { open, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

const RULE_FILES = ["AGENTS.md", ".agents.md"] as const;
const MAX_RULE_FILE_BYTES = 32 * 1024;
const MAX_RULE_SECTION_CHARS = 48 * 1024;

export interface ProjectRule {
  path: string;
  relativePath: string;
  content: string;
}

export async function loadProjectRules(
  workspaceDir: string,
  targetDir = workspaceDir,
): Promise<ProjectRule[]> {
  const workspace = await realpath(resolve(workspaceDir));
  const target = await realpath(resolve(targetDir));
  const targetRelative = relative(workspace, target);
  if (isOutside(targetRelative)) {
    throw new Error(`Cannot load project rules outside the workspace: ${target}`);
  }

  const directories = [workspace];
  if (targetRelative) {
    let current = workspace;
    for (const segment of targetRelative.split(sep)) {
      current = join(current, segment);
      directories.push(current);
    }
  }

  const rules: ProjectRule[] = [];
  for (const directory of directories) {
    for (const filename of RULE_FILES) {
      const path = join(directory, filename);
      try {
        const actualPath = await realpath(path);
        if (isOutside(relative(workspace, actualPath))) {
          throw new Error("Rule file points outside the workspace");
        }
        const handle = await open(actualPath, "r");
        let content: string;
        try {
          const stats = await handle.stat();
          if (!stats.isFile()) throw new Error("Rule path is not a regular file");
          if (stats.size > MAX_RULE_FILE_BYTES) {
            throw new Error(`Rule file exceeds the ${MAX_RULE_FILE_BYTES}-byte limit`);
          }
          content = await handle.readFile("utf8");
        } finally {
          await handle.close();
        }
        if (content.trim()) {
          rules.push({
            path,
            relativePath: relative(workspace, path) || filename,
            content: content.trim(),
          });
        }
        break;
      } catch (error) {
        if (isMissing(error)) continue;
        throw new Error(
          `Failed to read project rules from ${path}: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
    }
  }
  return rules;
}

export function formatProjectRules(rules: readonly ProjectRule[]): string {
  if (rules.length === 0) return "";
  const section = [
    "# Project rules",
    "Rules are ordered from the workspace root to the target directory. Later, more specific rules take precedence.",
    ...rules.map((rule) => `## ${rule.relativePath}\n\n${rule.content}`),
  ].join("\n\n");
  if (section.length > MAX_RULE_SECTION_CHARS) {
    throw new Error(`Project rules exceed the ${MAX_RULE_SECTION_CHARS}-character limit`);
  }
  return section;
}

function isOutside(relativePath: string): boolean {
  return relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath);
}

function isMissing(error: unknown): boolean {
  return (
    error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT"
  );
}
