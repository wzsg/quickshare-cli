import {
  api,
  ask,
  cli,
  one,
  out,
  secret,
  stdin,
  flags,
  interactive,
  editor,
} from "./core.js";
import { publish, resolve } from "./files.js";
import { readFile, writeFile, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
type Note = {
  id: number;
  title: string;
  group_id: number | null;
  locked: boolean;
};
type Group = { id: number; name: string };
const library = (): Promise<{ notes: Note[]; groups: Group[] }> =>
  api("library");
async function note(key: string) {
  const { notes } = await library();
  return one(notes, (n) =>
    key.startsWith("id:") ? "id:" + n.id === key : n.title === key,
  );
}
async function group(name?: string) {
  if (!name || name === "/") return null;
  return one((await library()).groups, (g) =>
    name.startsWith("id:") ? "id:" + g.id === name : g.name === name,
  ).id;
}
async function body(from?: string, previous = "") {
  if (from) return readFile(from, "utf8");
  if (!process.stdin.isTTY) return (await stdin()).toString();
  if (!interactive()) throw Error("请指定 --from 或标准输入");
  const dir = await mkdtemp(join(tmpdir(), "qs-"));
  const path = join(dir, "note.txt");
  try {
    await writeFile(path, previous, { mode: 0o600 });
    const r = spawnSync(editor(), [path], { stdio: "inherit" });
    if (r.status !== 0) throw Error("请将 EDITOR 设为可执行程序路径");
    return await readFile(path, "utf8");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
const groups = cli.command("group");
groups.command("list").action(async () => out((await library()).groups));
groups
  .command("create <name>")
  .action(async (name) => out(await api("groups", "POST", { name })));
groups
  .command("rename <group> <name>")
  .action(async (g, name) =>
    out(await api("groups/" + (await group(g)), "PUT", { name })),
  );
groups.command("delete <group>").action(async (g) => {
  await ask("删除分组 " + g + "？");
  out(await api("groups/" + (await group(g)), "DELETE"));
});
const t = cli.command("text").alias("note");
t.command("list")
  .option("--group <name>")
  .action(async (o) => {
    const id = await group(o.group);
    out((await library()).notes.filter((n) => !o.group || n.group_id === id));
  });
t.command("search <query>").action(async (q) =>
  out(
    (await library()).notes.filter((n) =>
      n.title.toLowerCase().includes(q.toLowerCase()),
    ),
  ),
);
t.command("get <key>").action(async (k) => {
  const r = await api("notes/" + (await note(k)).id);
  if (flags().json) out(r);
  else if (!flags().quiet) process.stdout.write(r.content);
});
t.command("create <title>")
  .option("--group <name>")
  .option("--from <file>")
  .action(async (title, o) =>
    out(
      await api("notes", "POST", {
        title,
        group_id: await group(o.group),
        content: await body(o.from),
      }),
    ),
  );
for (const op of ["lock", "unlock"]) {
  t.command(op + " <key>")
    .description(op === "unlock" ? "永久移除编辑锁" : "设置编辑锁")
    .action(async (k) => {
      const path = "notes/" + (await note(k)).id;
      if (op === "unlock") await ask("永久移除编辑锁？");
      const pin = await secret("6 位编辑密码");
      if (op === "lock" && pin !== (await secret("再次输入")))
        throw Error("密码不一致");
      await api(path + "/lock", "POST", {
        action: op === "lock" ? "set" : "remove",
        pin,
      });
      out({ ok: true });
    });
}
for (const op of ["edit", "append", "move", "rename", "delete"]) {
  const cmd = t.command(
    op + " <key>" + (["move", "rename"].includes(op) ? " <value>" : ""),
  );
  if (["edit", "append"].includes(op)) cmd.option("--from <file>");
  cmd.action(async (k, v) => {
    const path = "notes/" + (await note(k)).id;
    const doc = await api(path);
    const { version } = doc;
    if (op === "delete") await ask("删除文本 " + doc.title + "？");
    if (op === "move") doc.group_id = await group(v);
    if (op === "rename") doc.title = v;
    if (op === "edit") doc.content = await body(v.from, doc.content);
    if (op === "append") doc.content += await body(v.from);
    const headers: Record<string, string> = {};
    if (doc.locked)
      headers["X-Edit-Token"] = (
        await api(path + "/lock", "POST", {
          action: "unlock",
          pin: await secret("6 位编辑密码"),
        })
      ).token;
    try {
      const { title, group_id, content } = doc;
      out(
        op === "delete"
          ? await api(
              path + "?version=" + version,
              "DELETE",
              undefined,
              headers,
            )
          : await api(
              path,
              "PUT",
              { version, title, group_id, content },
              headers,
            ),
      );
    } finally {
      if (doc.locked) await api(path + "/finish", "POST", undefined, headers);
    }
  });
}
const share = cli.command("share");
async function resource(key: string, text: boolean) {
  const { id, kind } = text
    ? { id: (await note(key)).id, kind: "note" }
    : await resolve(key);
  return {
    target: kind + "/" + id,
    endpoint:
      kind === "note"
        ? "shares/links/" + id
        : kind === "folder"
          ? "shares/folder-links/" + id
          : "files/" + id + "/share",
  };
}
share
  .command("create <key>")
  .option("--text")
  .option("--expires <time>")
  .option("--copy")
  .action(async (k, o) => {
    const r = await resource(k, o.text);
    await ask(
      "创建或更新公开链接，任何持有链接的人都可访问 " +
        k +
        "，可能替换原有保护设置。继续？",
    );
    await publish(r.endpoint, o.expires, o.copy);
  });
share
  .command("revoke <key>")
  .option("--text")
  .action(async (k, o) => {
    await ask("撤销公开链接？");
    out(await api((await resource(k, o.text)).endpoint, "DELETE"));
  });
share
  .command("send <key>")
  .option("--text")
  .requiredOption("--user <username>")
  .action(async (k, o) => {
    await ask("将 " + k + " 分享给 " + o.user + "？");
    out(
      await api("shares/manage/" + (await resource(k, o.text)).target, "PUT", {
        username: o.user,
        permission: "view",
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
