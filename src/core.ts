import { Command } from "commander";
import { confirm, password } from "@inquirer/prompts";
import { hostname } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { Store, directory, atomic } from "./store.js";
import { join } from "node:path";
import { readFileSync } from "node:fs";
export const cli = new Command()
  .name("qs")
  .version("0.1.0")
  .description("QuickShare 命令行")
  .option(
    "--profile <profile>",
    "独立账号配置",
    process.env.QUICKSHARE_PROFILE || "default",
  )
  .option("--json", "输出 JSON，禁用密码输入")
  .option("-q, --quiet", "安静模式")
  .option("-y, --yes", "确认操作")
  .option("--non-interactive", "禁止交互式询问")
  .option("--no-color", "关闭终端颜色")
  .option("--verbose", "显示请求方式及 HTTP 状态，不记录正文");
export const flags = () => cli.opts();
export const store = () => new Store(directory(flags().profile));
export function interactive() {
  return !!(
    process.stdin.isTTY &&
    process.stderr.isTTY &&
    !flags().nonInteractive &&
    !flags().json
  );
}
export async function ask(message: string) {
  if (
    !flags().yes &&
    (!interactive() ||
      !(await confirm({ message, default: false }, { output: process.stderr })))
  )
    throw Error("未确认操作（自动化可显式指定 --yes）");
}
export async function secret(message: string) {
  if (!interactive()) throw Error("需要交互式终端");
  return password({ message, mask: true }, { output: process.stderr });
}
export function out(data: unknown) {
  if (flags().quiet) return;
  if (flags().json) console.log(JSON.stringify(data));
  else if (typeof data === "string")
    console.log(
      process.stdout.isTTY
        ? data.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "")
        : data,
    );
  else if (Array.isArray(data)) console.table(data);
  else console.dir(data, { depth: 6 });
}
export function origin(value: string) {
  const u = new URL(value);
  if (
    (u.protocol !== "https:" &&
      !(
        u.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)
      )) ||
    u.origin !== value.replace(/\/$/, "")
  )
    throw Error("请提供 HTTPS 站点根地址");
  return u.origin;
}
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly reason: string,
  ) {
    super("HTTP " + status + " " + reason);
  }
}
export async function send(
  server: string,
  path: string,
  method = "GET",
  data?: unknown,
  headers: Record<string, string> = {},
  stream = false,
) {
  const form = data instanceof FormData;
  const url = new URL("/api/" + path, origin(server));
  if (!url.pathname.startsWith("/api/")) throw Error("非法路径");
  const res = await fetch(url, {
    method,
    body: form ? data : JSON.stringify(data),
    headers: {
      ...(!form && data !== undefined
        ? { "Content-Type": "application/json" }
        : {}),
      ...headers,
    },
    redirect: "error",
    signal: stream ? undefined : AbortSignal.timeout(form ? 300000 : 30000),
  });
  if (flags().verbose) console.error(method, res.status);
  if (res.ok && stream) return res;
  const result = (await res.json().catch(() => null)) as any;
  if (!res.ok)
    throw new ApiError(
      res.status,
      result?.error ||
        (typeof result?.detail === "string" ? result.detail : "请求失败"),
    );
  if (!result && res.status !== 204)
    throw Error("服务器未返回 QuickShare 数据");
  return result;
}
type Grant = {
  access_token: string;
  refresh_token: string;
  device_id: string;
  user_id: number;
  username: string;
  vault: boolean;
  expires_in: number;
};
type Auth = Grant & { server: string; until: number };
function grant(server: string, g: Grant): Auth {
  if (
    !g.access_token ||
    !g.refresh_token ||
    !g.device_id ||
    !g.user_id ||
    !g.expires_in
  )
    throw Error("无效的设备凭证");
  return { ...g, server, until: Date.now() + g.expires_in * 1000 };
}
let current: Auth | undefined;
export async function auth(): Promise<Auth> {
  if (current && current.until > Date.now() + 60000) return current;
  const s = store();
  current = await s.locked(async () => {
    let a = await s.secret<Auth>("auth");
    if (!a) throw Error("请先执行 qs login");
    if (current && current.device_id !== a.device_id) throw Error("账号已切换");
    if (a.until < Date.now() + 60000) {
      const next = grant(
        a.server,
        await send(a.server, "auth/device/refresh", "POST", {
          refresh_token: a.refresh_token,
        }),
      );
      if (next.device_id !== a.device_id || next.user_id !== a.user_id)
        throw Error("设备身份不符");
      await s.secret("auth", next);
      a = next;
    }
    return a;
  });
  return current;
}
export async function api(
  path: string,
  method = "GET",
  data?: unknown,
  headers: Record<string, string> = {},
  stream = false,
) {
  const a = await auth();
  return send(
    a.server,
    path,
    method,
    data,
    { ...headers, Authorization: "Bearer " + a.access_token },
    stream,
  );
}
const base = "auth/device/";
cli
  .command("login")
  .option("--server <origin>", "QuickShare 站点", "https://share.main99.com")
  .option("--no-browser")
  .option("--qr")
  .action(async (o) => {
    const s = store();
    if (await s.secret("auth"))
      throw Error("已登录，请先 logout 或使用其他 --profile");
    const server = origin(o.server);
    const d = await send(server, base + "code", "POST", {
      name: hostname().slice(0, 80),
      platform: process.platform + "/" + process.arch,
      version: cli.version(),
    });
    if (
      d.verification_uri !== server + "/device" ||
      !/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(d.user_code) ||
      !d.device_code
    )
      throw Error("授权站点或设备码不匹配");
    const link = d.verification_uri + "#" + d.user_code;
    console.error("设备码 " + d.user_code + "\n请核对并授权 " + link);
    if (o.qr)
      (await import("qrcode-terminal")).default.generate(
        link,
        { small: true },
        (str) => console.error(str),
      );
    if (o.browser && !flags().nonInteractive)
      await (
        await import("open")
      )
        .default(link)
        .catch(() => console.error("请手动打开链接"));
    let delay = Math.max(5, d.interval) * 1000;
    const end = Date.now() + Math.min(600, d.expires_in) * 1000;
    while (Date.now() < end) {
      await sleep(delay);
      let a: Auth;
      try {
        a = grant(
          server,
          await send(server, base + "token", "POST", {
            device_code: d.device_code,
          }),
        );
      } catch (e) {
        if (e instanceof ApiError) {
          if (e.reason === "authorization_pending") continue;
          if (e.reason === "slow_down") {
            delay += 5000;
            continue;
          }
        }
        throw e;
      }
      try {
        await s.locked(async () => {
          if (await s.secret("auth")) throw Error("账号已切换");
          await s.secret("auth", a);
        });
      } catch (e) {
        await send(
          server,
          base + "logout",
          "POST",
          {},
          { Authorization: "Bearer " + a.access_token },
        ).catch(() => {});
        throw e;
      }
      out({ server, username: a.username, vault: a.vault });
      return;
    }
    throw Error("授权已过期");
  });
cli
  .command("logout")
  .option("--local", "仅清理本机")
  .action(async (o) => {
    const s = store();
    if (!o.local)
      try {
        await api(base + "logout", "POST");
      } catch (e) {
        if (!(
          e instanceof ApiError &&
          (e.status === 401 || e.reason === "invalid_grant")
        ))
          throw e;
      }
    await s.locked(async () => {
      await s.secret("vault", null);
      await s.secret("auth", null);
    });
    out("已退出");
  });
async function who() {
  out({ server: (await auth()).server, ...(await api(base + "me")) });
}
cli.command("whoami").action(who);
cli.command("auth").command("status").action(who);
cli.command("doctor").action(async () => {
  const s = store();
  out({
    node: process.version,
    platform: process.platform,
    store:
      process.platform === "win32" ? "DPAPI CurrentUser" : "system keyring",
    profile: flags().profile,
    credentials: !!(await s.secret("auth")),
  });
});
export function one<T>(rows: T[], test: (r: T) => boolean) {
  const matches = rows.filter(test);
  if (matches.length !== 1)
    throw Error(matches.length ? "找到多个同名条目，请使用 ID" : "未找到条目");
  return matches[0];
}
export async function stdin() {
  if (process.stdin.isTTY) throw Error("请通过管道传入内容");
  const buffers: Buffer[] = [];
  for await (const b of process.stdin) buffers.push(b);
  return Buffer.concat(buffers);
}
export function editor(): string {
  try {
    return readFileSync(join(store().dir, "editor"), "utf8").trim();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  return (
    process.env.EDITOR || (process.platform === "win32" ? "notepad.exe" : "vi")
  );
}
const config = cli.command("config");
config.command("set <key> <path>").action((key, path) => {
  if (key !== "editor" || !path.trim() || /[\r\n\0]/.test(path))
    throw Error("仅支持 config set editor <可执行文件路径>");
  atomic(join(store().dir, "editor"), path);
  out({ editor: editor() });
});
config
  .command("list")
  .action(() => out({ editor: editor(), profile: flags().profile }));
cli.command("completion <shell>").action((shell) => {
  const names = cli.commands.map((x) => x.name()).join(" ");
  if (shell === "bash") out("complete -W '" + names + "' qs quickshare");
  else if (shell === "zsh") out("compctl -k '(" + names + ")' qs quickshare");
  else if (shell === "powershell")
    out(
      "Register-ArgumentCompleter -Native -CommandName qs,quickshare -ScriptBlock { param($wordToComplete) '" +
        names +
        "' -split ' ' | Where-Object { $_.StartsWith($wordToComplete) } }",
    );
  else throw Error("支持 powershell、bash 和 zsh");
});
