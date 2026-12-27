import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import lock from "proper-lockfile";
const win = process.platform === "win32";
export function powershell(script: string, bytes: Buffer) {
  const child = spawnSync(
    join(
      process.env.SystemRoot || "C:\\Windows",
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    ),
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$ErrorActionPreference='Stop';$bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd());" +
        script,
    ],
    { input: bytes.toString("base64"), windowsHide: true, timeout: 15000 },
  );
  if (child.status !== 0) throw Error("Windows 安全存储或剪贴板不可用");
  return child.stdout.toString().trim();
}
export function dpapi(value: Buffer, protect: boolean) {
  return Buffer.from(
    powershell(
      '[void][Reflection.Assembly]::LoadWithPartialName("System.Security");[Console]::Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::' +
        (protect ? "Protect" : "Unprotect") +
        "($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)))",
      value,
    ),
    "base64",
  );
}
export function copy(text: string) {
  if (win)
    powershell(
      "Set-Clipboard -Value ([Text.Encoding]::UTF8.GetString($bytes))",
      Buffer.from(text),
    );
  else if (
    spawnSync(process.platform === "darwin" ? "pbcopy" : "wl-copy", [], {
      input: text,
      timeout: 5000,
    }).status !== 0
  )
    throw Error("剪贴板不可用");
}
export function directory(profile: string) {
  if (!/^[\w-]{1,48}$/.test(profile)) throw Error("无效的 profile 名称");
  return resolve(
    process.env.QUICKSHARE_HOME ||
      join(
        win ? process.env.LOCALAPPDATA || homedir() : homedir(),
        win ? "QuickShare/cli" : ".quickshare",
      ),
    profile,
  );
}
export function hash(s: string) {
  return createHash("sha256").update(s).digest("hex");
}
export function atomic(path: string, value: string | Buffer) {
  const tmp = path + "." + randomUUID();
  try {
    writeFileSync(tmp, value, { mode: 0o600, flag: "wx" });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}
export class Store {
  constructor(readonly dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  async locked<T>(fn: () => Promise<T>) {
    const release = await lock.lock(this.dir, {
      retries: { retries: 40, minTimeout: 150, maxTimeout: 500 },
      stale: 60000,
    });
    try {
      return await fn();
    } finally {
      await release();
    }
  }
  async secret<T>(
    kind: "auth" | "vault",
    data?: T | null,
  ): Promise<T | undefined> {
    const id = hash(this.dir + "#" + kind);
    const value = data == null ? null : JSON.stringify({ id, data });
    let raw: string | null;
    if (win) {
      const file = join(this.dir, kind + ".dpapi");
      if (data === null) {
        rmSync(file, { force: true });
        return;
      }
      if (value) {
        atomic(file, dpapi(Buffer.from(value), true));
        return;
      }
      let bytes;
      try {
        bytes = readFileSync(file);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
        throw e;
      }
      raw = dpapi(bytes, false).toString();
    } else {
      const { Entry } = await import("@napi-rs/keyring");
      const entry = new Entry("QuickShare CLI", id);
      if (data === null) {
        entry.deletePassword();
        return;
      }
      if (value) {
        entry.setPassword(value);
        return;
      }
      raw = entry.getPassword();
    }
    if (!raw) return;
    const envelope = JSON.parse(raw);
    if (envelope.id !== id) throw Error("凭证与配置不匹配");
    return envelope.data;
  }
}
