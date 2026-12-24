import { spawn } from "node:child_process";
import { access, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { constants, existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { ProviderToolCallDetail } from "@getpaseo/plugin/server/provider";
import type { NormalizedToolDef } from "./tool-bridge";

const MAX_READ_BYTES = 128 * 1024;
const MAX_SHELL_OUTPUT_CHARS = 24 * 1024;
const MAX_SEARCH_MATCHES = 80;
const IGNORED_SEARCH_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".turbo",
  ".cache",
  "__pycache__",
]);

export const LOCAL_TOOL_DEFINITIONS: readonly NormalizedToolDef[] = [
  {
    name: "read_file",
    description: "Read the text contents of a local file on the host computer.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute or workspace-relative file path" },
        start_line: { type: "number", description: "Optional 1-indexed start line" },
        end_line: { type: "number", description: "Optional 1-indexed end line (inclusive)" },
      },
      required: ["path"],
    },
  },
  {
    name: "edit_file",
    description:
      "Replace an exact target substring in an existing local file with replacement text. Read the file first to get the exact target text.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute or workspace-relative file path" },
        target: { type: "string", description: "Exact existing text in the file to replace" },
        replacement: { type: "string", description: "Replacement text" },
      },
      required: ["path", "target", "replacement"],
    },
  },
  {
    name: "write_file",
    description: "Create a new local file, overwrite an existing file, or append to a file.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute or workspace-relative file path" },
        content: { type: "string", description: "Full text content to write or append" },
        append: { type: "boolean", description: "If true, append instead of overwriting" },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "list_dir",
    description: "List files and subdirectories in a local directory.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory path (defaults to workspace cwd)" },
      },
    },
  },
  {
    name: "search_files",
    description: "Search for a text substring (case-insensitive) inside files under a directory.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Text to search for" },
        path: { type: "string", description: "Directory to search (defaults to workspace cwd)" },
      },
      required: ["query"],
    },
  },
  {
    name: "run_command",
    description: "Run a shell command on the local computer and return stdout, stderr, and exit code.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command string to execute" },
        cwd: { type: "string", description: "Optional working directory" },
        timeout_ms: { type: "number", description: "Optional timeout in ms (default 60000, max 300000)" },
      },
      required: ["command"],
    },
  },
];

export function isMutatingLocalTool(name: string): boolean {
  return name === "edit_file" || name === "write_file" || name === "run_command";
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await access(filePath, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves a tool path against the session cwd, handling `~/` expansion and Paseo's
 * root-relative paths (e.g. `Users/name/Desktop/file.rtf` when cwd is `/`).
 */
export async function resolveLocalToolPath(rawPath: string, sessionCwd: string): Promise<string> {
  const trimmed = rawPath.trim().replace(/^@/, "");
  if (!trimmed) return sessionCwd || homedir();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return join(homedir(), trimmed.slice(2));
  }
  if (isAbsolute(trimmed)) return trimmed;

  const base = sessionCwd?.trim() || homedir();
  const resolved = resolve(base, trimmed);
  if (await exists(resolved)) return resolved;

  // Handle POSIX paths that lost their leading slash (e.g. "Users/alice/Desktop/a.rtf").
  if (process.platform !== "win32") {
    const rooted = `/${trimmed}`;
    if (await exists(rooted)) return rooted;
  }
  return resolved;
}

export interface LocalToolExecutionResult {
  ok: boolean;
  output: string;
  detail: ProviderToolCallDetail;
}

export function buildPendingToolCallDetail(
  name: string,
  args: Record<string, unknown>,
  cwd: string,
): ProviderToolCallDetail {
  const pathArg = typeof args.path === "string" ? args.path : "";
  switch (name) {
    case "read_file":
      return {
        type: "read",
        filePath: pathArg || cwd,
        ...(typeof args.start_line === "number" ? { offset: args.start_line } : {}),
      };
    case "edit_file":
      return {
        type: "edit",
        filePath: pathArg || cwd,
        ...(typeof args.target === "string" ? { oldString: args.target } : {}),
        ...(typeof args.replacement === "string" ? { newString: args.replacement } : {}),
      };
    case "write_file":
      return {
        type: "write",
        filePath: pathArg || cwd,
        ...(typeof args.content === "string" ? { content: args.content } : {}),
      };
    case "list_dir":
      return {
        type: "search",
        query: pathArg || cwd,
        toolName: "glob",
      };
    case "search_files":
      return {
        type: "search",
        query: typeof args.query === "string" ? args.query : "",
        toolName: "grep",
      };
    case "run_command":
      return {
        type: "shell",
        command: typeof args.command === "string" ? args.command : "",
        cwd: typeof args.cwd === "string" && args.cwd.trim() ? args.cwd : cwd,
      };
    default:
      return { type: "unknown", input: args as never, output: null };
  }
}

async function execShell(
  command: string,
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ exitCode: number | null; output: string; timedOut: boolean }> {
  return new Promise((resolvePromise) => {
    if (signal?.aborted) {
      resolvePromise({ exitCode: null, output: "Command canceled.", timedOut: false });
      return;
    }

    const isWin = process.platform === "win32";
    const shell = isWin
      ? process.env.COMSPEC || "cmd.exe"
      : existsSync("/bin/zsh")
        ? "/bin/zsh"
        : existsSync("/bin/bash")
          ? "/bin/bash"
          : "/bin/sh";
    const shellArgs = isWin
      ? ["/d", "/s", "/c", command]
      : shell.endsWith("/sh")
        ? ["-c", command]
        : ["-lc", command];
    // Run POSIX shells in their own process group so timeout/abort terminates grandchild pipelines too.
    const child = spawn(shell, shellArgs, {
      cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: !isWin,
    });

    let combined = "";
    let timedOut = false;
    let settled = false;
    let killing = false;
    let killEscalationTimer: ReturnType<typeof setTimeout> | null = null;
    let forceSettleTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (result: { exitCode: number | null; output: string; timedOut: boolean }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killEscalationTimer) clearTimeout(killEscalationTimer);
      if (forceSettleTimer) clearTimeout(forceSettleTimer);
      signal?.removeEventListener("abort", onAbort);
      resolvePromise(result);
    };

    const append = (chunk: Buffer) => {
      if (combined.length >= MAX_SHELL_OUTPUT_CHARS) return;
      combined += chunk.toString("utf8");
      if (combined.length > MAX_SHELL_OUTPUT_CHARS) {
        combined = `${combined.slice(0, MAX_SHELL_OUTPUT_CHARS)}\n... [truncated]`;
      }
    };

    const signalTree = (sig: NodeJS.Signals) => {
      if (!isWin && typeof child.pid === "number" && child.pid > 0) {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch {
          // Fall back to signaling the direct child if the process group already exited.
        }
      }
      try {
        child.kill(sig);
      } catch {
        // Already exited.
      }
    };

    const killChild = () => {
      if (killing || settled) return;
      killing = true;
      if (isWin && typeof child.pid === "number" && child.pid > 0) {
        try {
          const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
          });
          killer.on("error", () => {});
        } catch {
          // Ignore taskkill spawn errors.
        }
      }
      signalTree("SIGTERM");
      killEscalationTimer = setTimeout(() => {
        signalTree("SIGKILL");
      }, 1500);
      (killEscalationTimer as unknown as { unref?: () => void }).unref?.();

      // Guard against orphaned grandchildren keeping inherited pipe fds open past SIGKILL.
      forceSettleTimer = setTimeout(() => {
        try {
          child.stdout.destroy();
          child.stderr.destroy();
        } catch {
          // Ignore stream teardown errors.
        }
        finish({ exitCode: null, output: combined.trimEnd(), timedOut });
      }, 3500);
      (forceSettleTimer as unknown as { unref?: () => void }).unref?.();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);

    const onAbort = () => killChild();
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", append);
    child.stderr.on("data", append);
    child.stdout.on("error", () => {});
    child.stderr.on("error", () => {});
    child.on("error", (err) => {
      finish({ exitCode: 1, output: err.message, timedOut });
    });
    child.on("close", (code) => {
      finish({ exitCode: code, output: combined.trimEnd(), timedOut });
    });
  });
}

async function recursiveSearch(
  dir: string,
  queryLower: string,
  matches: string[],
  depth = 0,
): Promise<void> {
  if (depth > 8 || matches.length >= MAX_SEARCH_MATCHES) return;
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (matches.length >= MAX_SEARCH_MATCHES) break;
    if (entry.isDirectory()) {
      if (IGNORED_SEARCH_DIRS.has(entry.name)) continue;
      await recursiveSearch(join(dir, entry.name), queryLower, matches, depth + 1);
      continue;
    }
    if (!entry.isFile()) continue;
    const filePath = join(dir, entry.name);
    const info = await stat(filePath).catch(() => null);
    if (!info || info.size > 512 * 1024) continue;
    const text = await readFile(filePath, "utf8").catch(() => null);
    if (!text || text.includes("\0")) continue;
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (lines[i]!.toLowerCase().includes(queryLower)) {
        matches.push(`${filePath}:${i + 1}: ${lines[i]!.trim().slice(0, 180)}`);
        if (matches.length >= MAX_SEARCH_MATCHES) break;
      }
    }
  }
}

export async function executeLocalTool(
  name: string,
  args: Record<string, unknown>,
  sessionCwd: string,
  signal?: AbortSignal,
): Promise<LocalToolExecutionResult> {
  const effectiveCwd = sessionCwd?.trim() || homedir();

  if (name === "read_file") {
    const rawPath = typeof args.path === "string" ? args.path : "";
    if (!rawPath.trim()) {
      return {
        ok: false,
        output: "Error: 'path' is required.",
        detail: { type: "read", filePath: "" },
      };
    }
    const filePath = await resolveLocalToolPath(rawPath, effectiveCwd);
    try {
      const info = await stat(filePath);
      if (info.isDirectory()) {
        return {
          ok: false,
          output: `Error: ${filePath} is a directory. Use list_dir instead.`,
          detail: { type: "read", filePath },
        };
      }
      const rawBuf = await readFile(filePath);
      const truncatedBytes = rawBuf.length > MAX_READ_BYTES;
      const text = (truncatedBytes ? rawBuf.subarray(0, MAX_READ_BYTES) : rawBuf).toString("utf8");
      const lines = text.split("\n");
      const start =
        typeof args.start_line === "number" && Number.isFinite(args.start_line)
          ? Math.max(1, Math.floor(args.start_line))
          : 1;
      const end =
        typeof args.end_line === "number" && Number.isFinite(args.end_line)
          ? Math.min(lines.length, Math.max(start, Math.floor(args.end_line)))
          : lines.length;
      const sliced = lines.slice(start - 1, end).join("\n");
      const footer = truncatedBytes
        ? `\n... [truncated at ${MAX_READ_BYTES} bytes of ${rawBuf.length}]`
        : "";
      return {
        ok: true,
        output: `File: ${filePath} (lines ${start}-${end} of ${lines.length})\n${sliced}${footer}`,
        detail: {
          type: "read",
          filePath,
          content: sliced.slice(0, 16_000),
          offset: start,
          limit: end - start + 1,
        },
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        output: `Error reading ${filePath}: ${msg}`,
        detail: { type: "read", filePath },
      };
    }
  }

  if (name === "edit_file") {
    const rawPath = typeof args.path === "string" ? args.path : "";
    const target = typeof args.target === "string" ? args.target : "";
    const replacement = typeof args.replacement === "string" ? args.replacement : "";
    const filePath = await resolveLocalToolPath(rawPath, effectiveCwd);
    if (!rawPath.trim() || !target) {
      return {
        ok: false,
        output: "Error: 'path' and non-empty 'target' are required.",
        detail: { type: "edit", filePath, oldString: target, newString: replacement },
      };
    }
    try {
      const existing = await readFile(filePath, "utf8");
      if (!existing.includes(target)) {
        return {
          ok: false,
          output: `Error: target string was not found verbatim in ${filePath}. Read the file first and copy the exact target text.\nCurrent file content (${existing.length} chars):\n${existing.slice(0, 4000)}`,
          detail: { type: "edit", filePath, oldString: target, newString: replacement },
        };
      }
      const next = existing.replace(target, () => replacement);
      await writeFile(filePath, next, "utf8");
      return {
        ok: true,
        output: `Updated ${filePath} successfully (${next.length} bytes).`,
        detail: { type: "edit", filePath, oldString: target, newString: replacement },
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        output: `Error editing ${filePath}: ${msg}`,
        detail: { type: "edit", filePath, oldString: target, newString: replacement },
      };
    }
  }

  if (name === "write_file") {
    const rawPath = typeof args.path === "string" ? args.path : "";
    const content = typeof args.content === "string" ? args.content : "";
    const append = args.append === true;
    const filePath = await resolveLocalToolPath(rawPath, effectiveCwd);
    if (!rawPath.trim()) {
      return {
        ok: false,
        output: "Error: 'path' is required.",
        detail: { type: "write", filePath, content },
      };
    }
    try {
      await mkdir(dirname(filePath), { recursive: true });
      if (append) {
        const prev = await readFile(filePath, "utf8").catch(() => "");
        await writeFile(filePath, prev + content, "utf8");
      } else {
        await writeFile(filePath, content, "utf8");
      }
      return {
        ok: true,
        output: `${append ? "Appended to" : "Wrote"} ${filePath} (${content.length} chars).`,
        detail: { type: "write", filePath, content: content.slice(0, 16_000) },
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        output: `Error writing ${filePath}: ${msg}`,
        detail: { type: "write", filePath, content },
      };
    }
  }

  if (name === "list_dir") {
    const rawPath = typeof args.path === "string" && args.path.trim() ? args.path : effectiveCwd;
    const dirPath = await resolveLocalToolPath(rawPath, effectiveCwd);
    try {
      const entries = await readdir(dirPath, { withFileTypes: true });
      const formatted = entries
        .slice(0, 200)
        .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
        .sort();
      return {
        ok: true,
        output: `Directory ${dirPath} (${entries.length} entries):\n${formatted.join("\n")}`,
        detail: {
          type: "search",
          query: dirPath,
          toolName: "glob",
          filePaths: formatted.map((f) => join(dirPath, f)),
          numFiles: entries.length,
        },
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        output: `Error listing ${dirPath}: ${msg}`,
        detail: { type: "search", query: dirPath, toolName: "glob" },
      };
    }
  }

  if (name === "search_files") {
    const query = typeof args.query === "string" ? args.query.trim() : "";
    const rawPath = typeof args.path === "string" && args.path.trim() ? args.path : effectiveCwd;
    const dirPath = await resolveLocalToolPath(rawPath, effectiveCwd);
    if (!query) {
      return {
        ok: false,
        output: "Error: 'query' is required.",
        detail: { type: "search", query: "", toolName: "grep" },
      };
    }
    const matches: string[] = [];
    await recursiveSearch(dirPath, query.toLowerCase(), matches);
    const out = matches.length > 0 ? matches.join("\n") : `No matches for "${query}" under ${dirPath}.`;
    return {
      ok: true,
      output: out,
      detail: {
        type: "search",
        query,
        toolName: "grep",
        content: out.slice(0, 12_000),
        numMatches: matches.length,
        truncated: matches.length >= MAX_SEARCH_MATCHES,
      },
    };
  }

  if (name === "run_command") {
    const command = typeof args.command === "string" ? args.command.trim() : "";
    const rawCwd = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd : effectiveCwd;
    const cmdCwd = await resolveLocalToolPath(rawCwd, effectiveCwd);
    const timeoutMs =
      typeof args.timeout_ms === "number" && Number.isFinite(args.timeout_ms)
        ? Math.max(1000, Math.min(300_000, Math.floor(args.timeout_ms)))
        : 60_000;
    if (!command) {
      return {
        ok: false,
        output: "Error: 'command' is required.",
        detail: { type: "shell", command: "", cwd: cmdCwd, exitCode: 1 },
      };
    }
    const res = await execShell(command, cmdCwd, timeoutMs, signal);
    const output = res.timedOut
      ? `Command timed out after ${timeoutMs}ms.\n${res.output}`
      : res.output || `(exit code ${res.exitCode ?? 0}, no output)`;
    return {
      ok: res.exitCode === 0 && !res.timedOut,
      output,
      detail: {
        type: "shell",
        command,
        cwd: cmdCwd,
        output: output.slice(0, 16_000),
        exitCode: res.exitCode,
      },
    };
  }

  return {
    ok: false,
    output: `Error: unknown tool "${name}".`,
    detail: { type: "unknown", input: args as never, output: null },
  };
}
