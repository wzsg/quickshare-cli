import {
  api,
  ask,
  cli,
  out,
  secret,
  stdin,
  interactive,
  editor,
} from "./core.js";
import { publish, resolve, folder, listing, resolveNode } from "./files.js";
import { posix } from "node:path";
import { readFile, writeFile, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
async function body(from?: string, previous = "") {
  if (from) return readFile(from, "utf8");
  if (!process.stdin.isTTY) return (await stdin()).toString();
  if (!interactive()) throw Error("请指定 --from 或标准输入");
  const dir = await mkdtemp(join(tmpdir(), "qs-"));
  const path = join(dir, "document.txt");
  try {
    await writeFile(path, previous, { mode: 0o600 });
    const r = spawnSync(editor(), [path], { stdio: "inherit" });
    if (r.status !== 0) throw Error("请将 EDITOR 设为可执行程序路径");
    return await readFile(path, "utf8");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
cli
  .command("create <path>")
  .option("--from <local>")
  .action(async (p, o) => {
    const name = posix.basename(p),
      folder_id = folder(resolveNode(await listing(), posix.dirname("/" + p)));
    const { id, title, version } = await api("files", "POST", {
      filename: name,
      folder_id,
      content: await body(o.from),
    });
    out({ id, title, version });
  });
cli.command("grep <keyword>").action(async (keyword) => {
  const hits = await api("files/search", "POST", { keyword });
  const rows = await listing();
  out(
    hits.matches.map((hit: { id: string; preview: string }) => ({
      ...hit,
      name: rows.find((f) => f.id === hit.id)?.name,
    })),
  );
});
for (const action of ["set", "change", "remove"]) {
  cli
    .command(
      (
        { set: "lock", change: "change-pin", remove: "unlock" } as Record<
          string,
          string
        >
      )[action] + " <path>",
    )
    .action(async (p) => {
      const path = "files/" + (await resolve(p)).id;
      const pin = await secret("6 位编辑密码");
      const new_pin =
        action === "change" ? await secret("新的 6 位编辑密码") : undefined;
      if (
        action !== "remove" &&
        (new_pin ?? pin) !== (await secret("再次输入密码"))
      )
        throw Error("密码不一致");
      out(await api(path + "/lock", "POST", { action, pin, new_pin }));
    });
}
for (const op of ["edit", "append"]) {
  cli
    .command(op + " <path>")
    .option("--from <file>")
    .action(async (p, o) => {
      const path = "files/" + (await resolve(p)).id;
      const doc = await api(path + "/content");
      const content =
        op === "edit"
          ? await body(o.from, doc.content)
          : doc.content + (await body(o.from));
      const headers: Record<string, string> = {};
      if (doc.locked)
        headers["X-Edit-Token"] = (
          await api(path + "/lock", "POST", {
            action: "unlock",
            pin: await secret("6 位编辑密码"),
          })
        ).token;
      try {
        out(
          await api(
            path + "/content",
            "PUT",
            { content, version: doc.version },
            headers,
          ),
        );
      } finally {
        if (doc.locked) await api(path + "/finish", "POST", undefined, headers);
      }
    });
}
const share = cli.command("share");
async function resource(key: string, online = false) {
  const { id, kind } = await resolve(key);
  if (online && kind !== "file") throw Error("在线链接需要文档路径");
  return {
    target: kind + "/" + id,
    endpoint: online
      ? "shares/links/" + id
      : kind === "folder"
        ? "shares/folder-links/" + id
        : "files/" + id + "/share",
  };
}
share
  .command("create <key>")
  .option("--online")
  .option("--expires <time>")
  .option("--copy")
  .action(async (k, o) => {
    const r = await resource(k, o.online);
    await ask(
      "创建或更新公开链接，任何持有链接的人都可访问 " +
        k +
        "，可能替换原有保护设置。继续？",
    );
    await publish(r.endpoint, o.expires, o.copy);
  });
share
  .command("revoke <key>")
  .option("--online")
  .action(async (k, o) => {
    await ask("撤销公开链接？");
    out(await api((await resource(k, o.online)).endpoint, "DELETE"));
  });
share
  .command("send <key>")
  .option("--edit")
  .requiredOption("--user <username>")
  .action(async (k, o) => {
    await ask("将 " + k + " 分享给 " + o.user + "？");
    out(
      await api("shares/manage/" + (await resource(k)).target, "PUT", {
        username: o.user,
        permission: o.edit ? "edit" : "view",
      }),
    );
  });
share.command("remove <grant>").action(async (id) => {
  if (!/^\d+$/.test(id)) throw Error("需要授权 ID");
  await ask("撤销用户分享？");
  out(await api("shares/grants/" + id, "DELETE"));
});
share.command("list").action(async () => out(await api("shares/sent")));
share
  .command("inbox")
  .action(async () => out((await api("shares/inbox")).items));
