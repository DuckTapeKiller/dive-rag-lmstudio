import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

// Runs the sqlite3 CLI as a subprocess (the same approach as the Dive app):
// no native Node addon is needed, and the sqlite-vec loadable extension is
// pulled in with `.load`. child_process is available in the LM Studio plugin
// runtime, so this works inside the plugin exactly as it does in Dive.

const SQLITE_CANDIDATES =
  process.platform === "win32"
    ? ["sqlite3.exe", "sqlite3"]
    : [
        "/opt/homebrew/opt/sqlite/bin/sqlite3",
        "/usr/local/opt/sqlite/bin/sqlite3",
        "/opt/homebrew/bin/sqlite3",
        "/usr/local/bin/sqlite3",
        "/usr/bin/sqlite3",
        "sqlite3",
      ];

// A sqlite3 binary that supports loadable extensions. The Homebrew build does;
// the macOS system binary is often compiled with OMIT_LOAD_EXTENSION.
export function resolveSqliteBinary(configured?: string): string | null {
  const candidates = [configured, ...SQLITE_CANDIDATES].filter((c): c is string => Boolean(c && c.trim()));
  for (const candidate of candidates) {
    const version = spawnSync(candidate, ["-version"], { encoding: "utf8", timeout: 4000 });
    if (version.status !== 0) continue;
    // Probe load-extension support: `.load` of a bogus path errors with
    // "not authorized" when extensions are compiled out, but with a
    // file/format error when they are allowed.
    const probe = spawnSync(candidate, [":memory:", ".load /nonexistent/dive_probe"], {
      encoding: "utf8",
      timeout: 4000,
    });
    const err = `${probe.stderr || ""}`.toLowerCase();
    if (err.includes("not authorized") || err.includes("omit_load_extension")) continue;
    return candidate;
  }
  return null;
}

// Common install locations for the sqlite-vec loadable extension.
export function resolveVecExtension(configured?: string): string | null {
  if (configured && configured.trim() && existsSync(configured.trim())) return configured.trim();
  return null;
}

function loadExtensionCommand(extPath: string): string {
  // Strip the platform suffix: sqlite loads "foo" -> foo.dylib/.so/.dll.
  const withoutSuffix = extPath.replace(/\.(dylib|so|dll)$/i, "");
  return `.load ${JSON.stringify(withoutSuffix)}\n`;
}

export interface SqliteRunner {
  binary: string;
  extension: string;
  dbPath: string;
}

// Run a SQL script (statements terminated by ;). Returns nothing useful; used
// for writes/DDL. Rejects on a non-zero exit.
export function runScript(runner: SqliteRunner, sql: string, timeoutMs = 120000): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(runner.binary, [runner.dbPath], { stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stderr.on("data", (c) => (stderr += c.toString()));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error((stderr || `sqlite3 exited with code ${code}`).trim()));
    });
    child.stdin.write(".bail on\n");
    child.stdin.write(loadExtensionCommand(runner.extension));
    child.stdin.write(sql.endsWith(";") ? sql + "\n" : sql + ";\n");
    child.stdin.end();
  });
}

// Run a query and parse rows via sqlite's JSON output mode.
export function runJson<T = Record<string, unknown>>(
  runner: SqliteRunner,
  sql: string,
  timeoutMs = 120000,
): Promise<T[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(runner.binary, [runner.dbPath], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (c) => (stdout += c.toString()));
    child.stderr.on("data", (c) => (stderr += c.toString()));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error((stderr || `sqlite3 exited with code ${code}`).trim()));
        return;
      }
      const trimmed = stdout.trim();
      if (!trimmed) {
        resolve([]);
        return;
      }
      try {
        resolve(JSON.parse(trimmed) as T[]);
      } catch {
        // sqlite emits nothing (not "[]") for an empty JSON result set.
        resolve([]);
      }
    });
    child.stdin.write(".bail on\n");
    child.stdin.write(loadExtensionCommand(runner.extension));
    child.stdin.write(".mode json\n");
    child.stdin.write(sql.endsWith(";") ? sql + "\n" : sql + ";\n");
    child.stdin.end();
  });
}

// SQL string literal escaping (single quotes doubled).
export function sqlLiteral(value: string): string {
  return `'${String(value).replace(/'/g, "''")}'`;
}
