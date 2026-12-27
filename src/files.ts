import {
  api,
  ask,
  cli,
  one,
  out,
  stdin,
  flags,
  store,
  auth,
  ApiError,
} from "./core.js";
import { atomic, hash, copy } from "./store.js";
import { openAsBlob, createWriteStream, readFileSync, rmSync } from "node:fs";
import { link, lstat, mkdir, readdir, unlink } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { randomUUID, createHash } from "node:crypto";
import { basename, join, posix } from "node:path";
export type NodeInfo = {
  id: string;
  kind: "file" | "folder";
  name: string;
  parent: string | null;
  size?: number;
  expires?: number;
};
export function nodes(data: any): NodeInfo[] {
  return [
    ...data.folders.map((d: any) => ({
      kind: "folder",
      name: d.name,
      parent: d.parent_id,
      id: d.id,
    })),
    ...data.files.map((f: any) => ({
      kind: "file",
      name: f.original_name,
      parent: f.folder_id,
      id: f.id,
      size: f.size,
      expires: f.expires_at,
    })),
  ];
}
export const listing = async () => nodes(await api("files"));
export const root: NodeInfo = {
  id: "",
  kind: "folder",
  name: "/",
  parent: null,
};
export function resolveNode(rows: NodeInfo[], path: string) {
  if (path.startsWith("id:")) return one(rows, (n) => n.id === path.slice(3));
  let target = root;
  for (const name of path.split("/").filter(Boolean)) {
    if (target.kind !== "folder" || name === ".." || name === ".")
      throw Error("无效远程路径");
    target = one(
      rows,
      (r) => r.parent === (target.id || null) && r.name === name,
    );
  }
  return target;
}
export function safeName(name: string) {
  if (
    !name ||
    /[\\/:*?"<>|\x00-\x1f]|[ .]$/.test(name) ||
    /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)
  )
    throw Error("不安全的文件名，请显式指定本地文件名");
  return name;
}
export function folder(n: NodeInfo) {
  if (n.kind !== "folder") throw Error("目标不是目录");
  return n.id || null;
}
export async function resolve(path: string) {
  const n = resolveNode(await listing(), path);
  if (!n.id) throw Error("不能对根目录执行此操作");
  return n;
}
function walk(
  rows: NodeInfo[],
  parent: NodeInfo,
  prefix: string,
  deep: boolean,
  seen = new Set<string>(),
): any[] {
  if (seen.has(parent.id)) throw Error("目录存在循环");
  seen.add(parent.id);
  return rows
    .filter((n) => n.parent === folder(parent))
    .flatMap((n) => {
      const path = posix.join(prefix, n.name);
      return [
        { ...n, path },
        ...(deep && n.kind === "folder" ? walk(rows, n, path, true, seen) : []),
      ];
    });
}
async function list(path: string, deep = false, kind?: string) {
  const rows = await listing();
  out(
    walk(rows, resolveNode(rows, path), path, deep).filter(
      (n) => !kind || kind === n.kind,
    ),
  );
}
cli
  .command("ls [path]")
  .option("-R, --recursive")
  .action((p = "/", o) => list(p, o.recursive));
cli.command("tree [path]").action((p = "/") => list(p, true));
cli
  .command("find <name>")
  .action(async (q) =>
    out(
      walk(await listing(), root, "/", true).filter((n) =>
        n.name.toLowerCase().includes(q.toLowerCase()),
      ),
    ),
  );
cli.command("info <path>").action(async (p) => out(await resolve(p)));
cli.command("mkdir <path>").action(async (p) =>
  out(
    await api("folders", "POST", {
      parent_id: folder(resolveNode(await listing(), posix.dirname("/" + p))),
      name: posix.basename(p),
    }),
  ),
);
cli.command("mv <path> <directory>").action(async (p, dir) => {
  const rows = await listing(),
    n = resolveNode(rows, p);
  if (!n.id) throw Error("无法移动根目录");
  out(
    await api("folders/move", "POST", {
      ids: [n.id],
      parent_id: folder(resolveNode(rows, dir)),
    }),
  );
});
cli.command("rename <path> <name>").action(async (p, name) => {
  const n = await resolve(p);
  const r = await api(
    n.kind + "s/" + n.id,
    "PATCH",
    n.kind === "file" ? { filename: name } : { name },
  );
  out({ id: n.id, name: r.file?.original_name ?? r.name });
});
cli.command("rm <path>").action(async (p) => {
  const n = await resolve(p);
  await ask("确认删除 " + n.name + "？");
  out(await api(n.kind + "s/" + n.id, "DELETE"));
});
async function stream(n: NodeInfo) {
  if (n.kind !== "file") throw Error("需要文件");
  const r = await api(
    "files/" + n.id + "/download",
    "GET",
    undefined,
    {},
    true,
  );
  return Readable.fromWeb(r.body);
}
cli.command("cat <path>").action(async (p) => {
  if (process.stdout.isTTY) await ask("直接输出原始文件到终端？");
  await pipeline(await stream(await resolve(p)), process.stdout);
});
async function download(rows: NodeInfo[], n: NodeInfo[], dir: string) {
  for (const item of n) {
    const path = join(dir, safeName(item.name));
    if (item.kind === "folder") {
      await mkdir(path, { mode: 0o700 });
      await download(
        rows,
        rows.filter((x) => x.parent === item.id),
        path,
      );
    } else await save(item, path);
  }
}
async function save(n: NodeInfo, path: string) {
  const tmp = path + "." + randomUUID() + ".part";
  try {
    await pipeline(
      await stream(n),
      createWriteStream(tmp, { flags: "wx", mode: 0o600 }),
    );
    if ((await lstat(tmp)).size !== n.size) throw Error("下载长度不匹配");
    await link(tmp, path);
  } finally {
    await unlink(tmp).catch(() => {});
  }
}
cli
  .command("download <remote> [local]")
  .alias("get")
  .option("-r, --recursive")
  .action(async (p, dest, o) => {
    const rows = await listing(),
      n = resolveNode(rows, p);
    if (n.kind === "file") await save(n, dest || safeName(n.name));
    else {
      if (!o.recursive || !n.id) throw Error("请选择子目录并添加 -r");
      const dir = dest || safeName(n.name);
      await mkdir(dir, { mode: 0o700 });
      await download(
        rows,
        rows.filter((x) => x.parent === n.id),
        dir,
      );
    }
    out({ downloaded: p });
  });
type Checkpoint = {
  upload_id: string;
  total_chunks: number;
  chunk_size: number;
  next: number;
};
async function upload(blob: Blob, name: string, parent: string | null) {
  const a = await auth();
  const digest = createHash("sha256");
  for await (const bytes of blob.stream()) digest.update(bytes);
  const key = hash(
    JSON.stringify([a.server, a.user_id, parent, name, digest.digest("hex")]),
  );
  const path = join(store().dir, key + ".upload");
  let task: Checkpoint | undefined;
  try {
    task = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  async function start(): Promise<Checkpoint> {
    const t = await api("files/init", "POST", {
      filename: name,
      size: blob.size,
      folder_id: parent,
    });
    if (
      !Number.isSafeInteger(t.chunk_size) ||
      t.chunk_size <= 0 ||
      !Number.isSafeInteger(t.total_chunks) ||
      t.total_chunks < 0
    )
      throw Error("分片参数异常");
    return { ...t, next: 0 };
  }
  const resumed = !!task;
  task ??= await start();
  let restarted = false;
  for (;;) {
    try {
      for (let i = task.next; i < task.total_chunks; i++) {
        const body = new FormData();
        body.set("index", String(i));
        body.set(
          "chunk",
          blob.slice(i * task.chunk_size, (i + 1) * task.chunk_size),
          "chunk",
        );
        atomic(path, JSON.stringify(task));
        await api(
          "files/chunk/" + encodeURIComponent(task.upload_id),
          "POST",
          body,
        );
        task.next = i + 1;
        if (process.stderr.isTTY && !flags().quiet && !flags().json)
          process.stderr.write(
            "\r" + task.next + "/" + task.total_chunks + " ",
          );
      }
      const result = await api(
        "files/complete/" + encodeURIComponent(task.upload_id),
        "POST",
      );
      rmSync(path, { force: true });
      return nodes({ files: [result.file], folders: [] })[0];
    } catch (e) {
      if (!resumed || restarted || !(e instanceof ApiError) || e.status !== 404)
        throw e;
      task = await start();
      restarted = true;
    }
  }
}
async function put(
  path: string,
  parent: string | null,
  recursive: boolean,
  results: NodeInfo[],
) {
  const stat = await lstat(path);
  if (stat.isFile())
    results.push(await upload(await openAsBlob(path), basename(path), parent));
  else if (stat.isDirectory() && recursive) {
    const { id } = await api("folders", "POST", {
      name: basename(path),
      parent_id: parent,
    });
    for (const name of await readdir(path))
      await put(join(path, name), id, true, results);
  } else throw Error("需要普通文件，上传目录请使用 -r，不支持符号链接");
}
export function seconds(value?: string) {
  if (!value) return null;
  const match = /^([1-9]\d*)([mhd])$/.exec(value);
  if (!match) throw Error("有效期示例 30m、24h、7d");
  const n = Number(match[1]) * { m: 60, h: 3600, d: 86400 }[match[2]]!;
  if (!Number.isSafeInteger(n) || n > 315360000) throw Error("有效期超出范围");
  return n;
}
export async function publish(
  endpoint: string,
  expiry?: string,
  clipboard = false,
) {
  const duration = seconds(expiry);
  const link = await api(
    endpoint,
    "POST",
    endpoint.startsWith("shares/links/")
      ? { expires_in: duration }
      : {
          expires_at: duration
            ? Math.floor(Date.now() / 1000) + duration
            : null,
        },
  );
  const url = (await auth()).server + link.path;
  if (clipboard) copy(url);
  out(clipboard ? { copied: true } : url);
}
cli
  .command("upload <local> [directory]")
  .alias("put")
  .option("-r, --recursive")
  .option("--share")
  .option("--expires <duration>")
  .option("--copy")
  .action(async (p, d = "/", o) => {
    if (o.share) {
      seconds(o.expires);
      if (!(await lstat(p)).isFile()) throw Error("目录请使用 share create");
      await ask("上传并创建公开链接？");
    }
    const results: NodeInfo[] = [];
    await put(p, folder(resolveNode(await listing(), d)), o.recursive, results);
    if (o.share)
      await publish("files/" + results[0].id + "/share", o.expires, o.copy);
    else out(results);
  });
const files = cli.command("file");
files.command("list [directory]").action((p = "/") => list(p, false, "file"));
cli
  .command("folder")
  .command("list [directory]")
  .action((p = "/") => list(p, false, "folder"));
files
  .command("write <remote>")
  .option("--from <local>")
  .action(async (p, o) => {
    const rows = await listing(),
      parent = folder(resolveNode(rows, posix.dirname("/" + p))),
      name = posix.basename(p);
    if (rows.some((n) => n.parent === parent && n.name === name))
      throw Error("目标已存在");
    out(
      await upload(
        o.from
          ? await openAsBlob(o.from)
          : new Blob([new Uint8Array(await stdin())]),
        name,
        parent,
      ),
    );
  });
