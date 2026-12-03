import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";

/**
 * Phoenix's own browser: Google Chrome (or another Chromium browser) with a separate profile that
 * lives in Phoenix's folder. It never touches the user's everyday browser, its passwords or history.
 *
 * Phoenix talks to it over the Chrome DevTools Protocol through a private pipe (not a network port),
 * so no other program on the Mac can drive this browser. The browser closes when Phoenix stops.
 * The user signs in to sites in this window themselves, once; Phoenix never signs in.
 */

const BROWSERS = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
];

export function browserBinary(): string | null {
  const home = os.homedir();
  for (const bin of BROWSERS) {
    for (const candidate of [bin, path.join(home, bin)]) if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

export function profileDir(phoenixHome: string): string {
  return path.join(phoenixHome, "browser");
}

type Message = { id?: number; method?: string; params?: any; result?: any; error?: { message: string }; sessionId?: string };

/** A DevTools Protocol connection over Chrome's pipe: JSON messages separated by NUL bytes. */
export class CdpPipe {
  #out: Writable;
  #nextId = 1;
  #pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; method: string }>();
  #listeners = new Set<(m: Message) => void>();
  #buffer = "";
  #closed = false;

  constructor(input: Readable, output: Writable) {
    this.#out = output;
    input.setEncoding("utf8");
    input.on("data", (chunk: string) => {
      this.#buffer += chunk;
      let end: number;
      while ((end = this.#buffer.indexOf("\0")) >= 0) {
        const raw = this.#buffer.slice(0, end);
        this.#buffer = this.#buffer.slice(end + 1);
        if (raw) this.#dispatch(JSON.parse(raw) as Message);
      }
    });
    input.on("close", () => this.#close());
    output.on("error", () => this.#close());
  }

  get closed(): boolean {
    return this.#closed;
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = 30_000): Promise<any> {
    if (this.#closed) return Promise.reject(new Error("the Phoenix browser was closed"));
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`the browser didn't answer (${method})`));
      }, timeoutMs);
      this.#pending.set(id, {
        method,
        resolve: (v) => (clearTimeout(timer), resolve(v)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      });
      this.#out.write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + "\0");
    });
  }

  on(listener: (m: Message) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #dispatch(m: Message): void {
    if (m.id !== undefined) {
      const p = this.#pending.get(m.id);
      if (!p) return;
      this.#pending.delete(m.id);
      if (m.error) p.reject(new Error(`${p.method}: ${m.error.message}`));
      else p.resolve(m.result ?? {});
      return;
    }
    for (const l of this.#listeners) l(m);
  }

  #close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const p of this.#pending.values()) p.reject(new Error("the Phoenix browser was closed"));
    this.#pending.clear();
  }
}

/** Quit a Phoenix-profile browser this process doesn't own (e.g. one opened for signing in). */
async function quitStrayBrowser(dir: string): Promise<void> {
  let pid: number | undefined;
  try {
    // Chrome's lock is a symlink to "<hostname>-<pid>".
    pid = Number(fs.readlinkSync(path.join(dir, "SingletonLock")).split("-").pop());
  } catch {
    return;
  }
  if (!pid || pid === process.pid) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return; // already gone
  }
  for (let i = 0; i < 50; i += 1) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

function launchArgs(dir: string, extra: string[] = []): string[] {
  return [
    `--user-data-dir=${dir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-features=Translate,AutofillServerCommunication",
    // Phoenix never saves or fills passwords or cards.
    "--disable-save-password-bubble",
    ...extra,
  ];
}

/** Open the Phoenix browser normally, for the user to sign in to sites (Phoenix doesn't control it). */
export async function openForSignIn(phoenixHome: string, url = "about:blank"): Promise<string> {
  const bin = browserBinary();
  if (!bin) throw new Error("Phoenix needs Google Chrome (or Brave, Edge or Chromium) installed for web control");
  const dir = profileDir(phoenixHome);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const child = spawn(bin, launchArgs(dir, [url]), { detached: true, stdio: "ignore" });
  child.unref();
  return path.basename(path.dirname(path.dirname(path.dirname(bin))));
}

/** The browser Phoenix controls. One per Phoenix process, started on first use. */
export class PhoenixBrowser {
  readonly cdp: CdpPipe;
  readonly #child: ChildProcess;

  private constructor(child: ChildProcess, cdp: CdpPipe) {
    this.#child = child;
    this.cdp = cdp;
  }

  static #current: Promise<PhoenixBrowser> | null = null;

  static get(phoenixHome: string): Promise<PhoenixBrowser> {
    const live = PhoenixBrowser.#current;
    if (live) {
      return live.then((b) => (b.cdp.closed ? PhoenixBrowser.#launch(phoenixHome) : b), () => PhoenixBrowser.#launch(phoenixHome));
    }
    return PhoenixBrowser.#launch(phoenixHome);
  }

  static #launch(phoenixHome: string): Promise<PhoenixBrowser> {
    PhoenixBrowser.#current = (async () => {
      const bin = browserBinary();
      if (!bin) throw new Error("Phoenix needs Google Chrome (or Brave, Edge or Chromium) installed for web control");
      const dir = profileDir(phoenixHome);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      await quitStrayBrowser(dir);
      const child = spawn(bin, launchArgs(dir, ["--remote-debugging-pipe", "about:blank"]), {
        stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
      });
      const cdp = new CdpPipe(child.stdio[4] as Readable, child.stdio[3] as Writable);
      child.on("exit", () => {
        PhoenixBrowser.#current = null;
      });
      await cdp.send("Browser.getVersion", {}, undefined, 20_000);
      return new PhoenixBrowser(child, cdp);
    })();
    return PhoenixBrowser.#current;
  }

  /** A new tab, attached for control. */
  async newTab(): Promise<string> {
    const { targetId } = await this.cdp.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await this.cdp.send("Target.attachToTarget", { targetId, flatten: true });
    return sessionId as string;
  }

  close(): void {
    this.#child.kill("SIGTERM");
  }
}
