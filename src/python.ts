/**
 * Managed Python 3.11–3.13 virtual environment under SPACE_APP_DATA_DIR.
 * Installs pinned dependencies (numpy, pandas, openpyxl) on first use (preferring uv,
 * falling back to python -m venv + pip). Runs scripts with a strict allowlist of
 * environment variables and an isolated HOME inside the data directory so no secrets
 * (SPACE_APP_TOKEN, API keys, etc.) ever reach Python subprocesses.
 */
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

export class EnvError extends Error {
  constructor(
    readonly code: "python_missing" | "python_version" | "env_failed",
    readonly detail: string,
  ) {
    super(`${code}: ${detail}`);
  }
}

export type EnvStage = "finding_python" | "creating_venv" | "installing_packages" | "verifying" | null;
export type EnvState = {
  state: "unknown" | "preparing" | "ready" | "failed";
  stage?: EnvStage;
  code?: string;
  detail?: string;
};
export type CliResult = { code: number; stdout: string; stderr: string };

const WIN = process.platform === "win32";

export class PythonEnv {
  state: EnvState = { state: "unknown", stage: null };
  private pending: Promise<void> | null = null;
  readonly venv: string;
  readonly home: string;
  readonly tmpDir: string;

  constructor(
    readonly dataDir: string,
    readonly requirementsPath: string,
    private onChange: (state: EnvState) => void = () => {},
  ) {
    this.venv = join(dataDir, "venv");
    this.home = join(dataDir, "py-home");
    this.tmpDir = join(this.home, "tmp");
  }

  get bin(): string {
    return join(this.venv, WIN ? "Scripts" : "bin");
  }

  get python(): string {
    return join(this.bin, WIN ? "python.exe" : "python");
  }

  private get marker(): string {
    return join(this.venv, ".table-analysis-env.json");
  }

  private async reqHash(): Promise<string> {
    const content = await Bun.file(this.requirementsPath).arrayBuffer();
    const hasher = new Bun.CryptoHasher("sha256");
    hasher.update(new Uint8Array(content));
    return hasher.digest("hex");
  }

  async ready(): Promise<boolean> {
    if (!existsSync(this.python) || !existsSync(this.marker)) return false;
    try {
      const m = (await Bun.file(this.marker).json()) as { hash?: string };
      return m.hash === (await this.reqHash());
    } catch {
      return false;
    }
  }

  ensure(): Promise<void> {
    if (this.pending) return this.pending;
    this.pending = (async () => {
      if (await this.ready()) {
        this.set({ state: "ready", stage: null });
        return;
      }
      this.set({ state: "preparing", stage: "finding_python" });
      try {
        await this.install();
        this.set({ state: "ready", stage: null });
      } catch (e) {
        const err = e instanceof EnvError ? e : new EnvError("env_failed", String((e as Error).message ?? e));
        this.set({ state: "failed", stage: null, code: err.code, detail: err.detail });
        throw err;
      }
    })().finally(() => {
      this.pending = null;
    });
    return this.pending;
  }

  private set(s: EnvState) {
    this.state = s;
    this.onChange(s);
  }

  private async install() {
    await mkdir(this.tmpDir, { recursive: true });
    const py = await findPython311to313();
    const uv = findUv();
    await rm(this.venv, { recursive: true, force: true });
    await mkdir(this.dataDir, { recursive: true });

    const installEnv = this.installEnv();
    const run = async (cmd: string[], what: string) => {
      const r = await exec(cmd, { env: installEnv, timeoutMs: 15 * 60_000 });
      if (r.code !== 0) {
        throw new EnvError("env_failed", `${what} failed (${r.code}): ${tail(r.stderr || r.stdout, 1200)}`);
      }
    };

    this.set({ state: "preparing", stage: "creating_venv" });
    if (uv) {
      await run([uv, "venv", "--quiet", "--python", py, this.venv], "uv venv");
      this.set({ state: "preparing", stage: "installing_packages" });
      await run([uv, "pip", "install", "--quiet", "--python", this.python, "-r", this.requirementsPath], "uv pip install");
    } else {
      await run([py, "-m", "venv", this.venv], "python -m venv");
      this.set({ state: "preparing", stage: "installing_packages" });
      await run(
        [this.python, "-m", "pip", "install", "--quiet", "--disable-pip-version-check", "-r", this.requirementsPath],
        "pip install",
      );
    }

    this.set({ state: "preparing", stage: "verifying" });
    const check = await this.runScript("-c", ["import numpy, pandas, openpyxl; print('ok')"], 30_000);
    if (check.code !== 0 || !check.stdout.includes("ok")) {
      throw new EnvError("env_failed", `Package verification failed: ${tail(check.stderr || check.stdout, 800)}`);
    }

    await Bun.write(
      this.marker,
      JSON.stringify({
        hash: await this.reqHash(),
        python: py,
        installer: uv ? "uv" : "pip",
        at: new Date().toISOString(),
      }),
    );
  }

  /** Whitelisted environment for installing packages (isolated HOME + optional UV/XDG cache). */
  private installEnv(): Record<string, string> {
    const env = this.scriptEnv();
    for (const k of ["UV_CACHE_DIR", "XDG_CACHE_HOME", "PIP_INDEX_URL", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY"]) {
      if (process.env[k]) env[k] = process.env[k]!;
    }
    return env;
  }

  /** Strict allowlist environment for running user-data Python scripts: isolated HOME, zero secrets. */
  scriptEnv(): Record<string, string> {
    const sysPath = WIN ? process.env.PATH ?? "" : "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin";
    const env: Record<string, string> = {
      PATH: [this.bin, sysPath].filter(Boolean).join(WIN ? ";" : ":"),
      HOME: this.home,
      TMPDIR: this.tmpDir,
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
      PYTHONIOENCODING: "utf-8",
      PYTHONDONTWRITEBYTECODE: "1",
      PYTHONNOUSERSITE: "1",
    };
    if (WIN) {
      for (const k of ["SYSTEMROOT", "COMSPEC"]) if (process.env[k]) env[k] = process.env[k]!;
    }
    return env;
  }

  async runTool(scriptPath: string, args: string[], timeoutMs = 180_000): Promise<CliResult> {
    await this.ensure();
    await mkdir(this.tmpDir, { recursive: true });
    return exec([this.python, "-I", "-B", scriptPath, ...args], { env: this.scriptEnv(), timeoutMs });
  }

  private runScript(flag: string, args: string[], timeoutMs = 60_000): Promise<CliResult> {
    return exec([this.python, "-I", "-B", flag, ...args], { env: this.scriptEnv(), timeoutMs });
  }
}

export async function exec(
  cmd: string[],
  opts: { env: Record<string, string>; timeoutMs: number; cwd?: string },
): Promise<CliResult> {
  let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    proc = Bun.spawn(cmd, { env: opts.env, cwd: opts.cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  } catch (e) {
    return { code: 127, stdout: "", stderr: String((e as Error).message ?? e) };
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill("SIGKILL");
    } catch {
      // already exited
    }
  }, opts.timeoutMs);
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  if (timedOut) return { code: 124, stdout, stderr: `${stderr}\nTimed out after ${opts.timeoutMs} ms`.trim() };
  return { code, stdout, stderr };
}

/** Find a Python interpreter strictly between 3.11 and 3.13 (inclusive). */
export async function findPython311to313(): Promise<string> {
  const home = process.env.HOME ?? "";
  const dirs = WIN
    ? []
    : [
        "/opt/homebrew/bin",
        "/usr/local/bin",
        join(home, ".local/bin"),
        "/opt/miniconda3/bin",
        "/opt/anaconda3/bin",
        join(home, "miniconda3/bin"),
        join(home, "anaconda3/bin"),
        join(home, ".pyenv/shims"),
        "/usr/bin",
        "/bin",
      ];
  const names = WIN ? ["python", "python3", "py"] : ["python3.13", "python3.12", "python3.11", "python3", "python"];
  const seen = new Set<string>();
  const candidates: string[] = [];
  const add = (p: string | null | undefined) => {
    if (p && !seen.has(p)) {
      seen.add(p);
      candidates.push(p);
    }
  };
  for (const n of names) add(Bun.which(n));
  for (const d of dirs) {
    if (!WIN && home === "" && d.includes(home)) continue;
    for (const n of names) {
      const p = join(d, n);
      if (existsSync(p)) add(p);
    }
  }
  const uv = findUv();
  if (uv) {
    const r = await exec([uv, "python", "find", ">=3.11,<3.14"], {
      env: { PATH: process.env.PATH ?? "", HOME: home },
      timeoutMs: 20_000,
    });
    if (r.code === 0) add(r.stdout.trim().split("\n")[0]);
  }
  let wrongVer = "";
  for (const p of candidates) {
    const r = await exec([p, "-c", "import sys;print('%d.%d' % sys.version_info[:2])"], {
      env: { PATH: process.env.PATH ?? "" },
      timeoutMs: 15_000,
    });
    const m = /^(\d+)\.(\d+)/.exec(r.stdout.trim());
    if (!m) continue;
    const major = Number(m[1]);
    const minor = Number(m[2]);
    if (major === 3 && minor >= 11 && minor <= 13) return p;
    wrongVer ||= `${p} is Python ${m[0]}`;
  }
  if (wrongVer) throw new EnvError("python_version", `${wrongVer}; Python 3.11 to 3.13 is required`);
  throw new EnvError("python_missing", "No Python 3.11–3.13 interpreter found on this machine");
}

export function findUv(): string | null {
  const found = Bun.which("uv");
  if (found) return found;
  const home = process.env.HOME ?? "";
  for (const p of [
    "/opt/homebrew/bin/uv",
    "/usr/local/bin/uv",
    ...(home ? [join(home, ".local/bin/uv"), join(home, ".cargo/bin/uv")] : []),
  ]) {
    if (existsSync(p)) return p;
  }
  return null;
}

export function tail(s: string, n: number): string {
  const t = s.trim();
  return t.length > n ? `…${t.slice(-n)}` : t;
}
