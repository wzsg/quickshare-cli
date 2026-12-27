import {
  api,
  ask,
  auth,
  cli,
  flags,
  one,
  out,
  secret,
  store,
  stdin,
} from "./core.js";
import { seal, unseal, unlock } from "./crypto.js";
import { copy, hash } from "./store.js";
import { randomUUID, randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { parse } from "dotenv";
import { TOTP } from "otpauth";
type Field = {
  id: string;
  key: string;
  type: string;
  role?: string;
  value: string;
  filename?: string;
};
type Item = {
  id: string;
  kind: string;
  title: string;
  group: string;
  fields: Field[];
  notes: string;
  updated: number;
  deleted: number;
  fav: boolean;
  history: { at: number; value: string }[];
};
type Cached = { binding: string; key: string; until: number };
const v = cli.command("vault");
async function session() {
  const a = await auth();
  if (!a.vault) throw Error("此设备未授权保险库，请重新登录并勾选保险库");
  const headers = { "X-Vault-User": String(a.user_id) };
  const data = await api("vault", "GET", undefined, headers);
  const h = data.header;
  if (h?.format !== 1) throw Error("请先在网页初始化受支持的保险库");
  const binding = hash(
    JSON.stringify([
      a.server,
      a.user_id,
      a.device_id,
      h.vault,
      h.salt,
      h.wrapped,
    ]),
  );
  const saved = await store().secret<Cached>("vault");
  if (saved && (binding !== saved.binding || saved.until <= Date.now()))
    await store().secret("vault", null);
  const cached =
    saved && saved.binding === binding && saved.until > Date.now()
      ? saved
      : undefined;
  return { headers, data, h, binding, cached };
}
async function use<T>(
  run: (items: Item[], save: (item: Item) => Promise<void>) => Promise<T>,
) {
  const { headers, data, h, cached } = await session();
  const key = cached
    ? Buffer.from(cached.key, "base64")
    : await unlock(await secret("保险库主密码"), h);
  try {
    const items: Item[] = [];
    for (const row of data.items) {
      if (row.deleted) continue;
      const plain = unseal(key, h.vault + "/" + row.id + "/0", row.data);
      try {
        const item = JSON.parse(plain.toString());
        if (item.id !== row.id || item.deleted) throw Error("条目标识不一致");
        if (item.kind && Array.isArray(item.fields)) items.push(item);
      } finally {
        plain.fill(0);
      }
    }
    return await run(items, async (item) => {
      item.updated = Date.now();
      const { id, deleted } = item;
      const bytes = Buffer.from(JSON.stringify(item));
      try {
        const encrypted = seal(key, h.vault + "/" + id + "/" + deleted, bytes);
        await api(
          "vault",
          "PUT",
          {
            version: data.version,
            put: [{ id, deleted, data: encrypted }],
            remove: [],
          },
          headers,
        );
        out({ id, title: item.title, updated: item.updated });
      } finally {
        bytes.fill(0);
      }
    });
  } finally {
    key.fill(0);
  }
}
v.command("unlock")
  .option("--remember", "长期保存在本机安全存储")
  .option("--minutes <minutes>", "临时解锁分钟数", "15")
  .action(async (o) => {
    const minutes = Number(o.minutes);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440)
      throw Error("请输入 1 至 1440 分钟");
    const { binding, h } = await session();
    const key = await unlock(await secret("保险库主密码"), h);
    try {
      const until = o.remember
        ? Number.MAX_SAFE_INTEGER
        : Date.now() + minutes * 60000;
      await store().secret("vault", {
        binding,
        key: key.toString("base64"),
        until,
      });
      out({
        remembered: !!o.remember,
        expires: o.remember ? null : new Date(until),
      });
    } finally {
      key.fill(0);
    }
  });
v.command("lock")
  .alias("forget")
  .action(async () => {
    await store().secret("vault", null);
    out("已清除本机保险库密钥");
  });
v.command("status").action(async () => {
  const { cached } = await session();
  out({
    unlocked: !!cached,
    remembered: cached?.until === Number.MAX_SAFE_INTEGER,
  });
});
function select(items: Item[], name: string) {
  return one(items, (x) =>
    name.startsWith("id:") ? "id:" + x.id === name : x.title === name,
  );
}
function field(item: Item, key: string) {
  return one(
    item.fields,
    (f) => f.role === key || f.key === key || f.id === key,
  );
}
function summary({ id, kind, title, group, updated }: Item) {
  return { id, kind, title, group, updated };
}
function details(x: Item) {
  return {
    ...summary(x),
    fields: x.fields.map(({ id, key, role, type }) => ({
      id,
      key,
      role,
      type,
      value: "******",
    })),
  };
}
function emit(value: string, o: any) {
  if (o.copy) {
    copy(value);
    out({ copied: true });
  } else if (o.raw) process.stdout.write(value);
  else if (o.reveal) out(value);
  else out("******");
}
v.command("list")
  .option("--kind <type>")
  .action((o) =>
    use(async (items) =>
      out(items.filter((i) => !o.kind || i.kind === o.kind).map(summary)),
    ),
  );
v.command("search <query>").action((q) =>
  use(async (items) =>
    out(
      items
        .filter((i) => i.title.toLowerCase().includes(q.toLowerCase()))
        .map(summary),
    ),
  ),
);
v.command("get <name>")
  .option("--field <key>")
  .option("--raw")
  .option("--copy")
  .option("--reveal")
  .action((name, o) =>
    use(async (items) => {
      const item = select(items, name);
      if (!o.field) return out(details(item));
      emit(field(item, o.field).value, o);
    }),
  );
function newField(key: string, type: string, role?: string, value = ""): Field {
  return { id: randomUUID(), key, type, role, value };
}
async function input(o: any, label: string) {
  const value = o.stdin
    ? (await stdin()).toString().replace(/\r?\n$/, "")
    : await secret(label);
  if (!value) throw Error("字段不能为空");
  return value;
}
v.command("add <name>")
  .option("--kind <kind>", "key / password / otp", "key")
  .option("--field <field>", "自定义字段", "value")
  .option("--user <user>")
  .option("--url <url>")
  .option("--stdin")
  .action((name, o) =>
    use(async (items, save) => {
      if (items.some((x) => x.title === name)) throw Error("已有同名条目");
      if (!["key", "password", "otp"].includes(o.kind))
        throw Error("仅支持新增 key、password、otp");
      const value = await input(o, "输入密钥、密码或 Base32 种子");
      const user = newField("用户名", "text", "user", o.user || "");
      if (o.kind === "otp") new TOTP({ secret: value }).generate();
      const fields =
        o.kind === "password"
          ? [
              newField("网址", "url", "url", o.url || ""),
              user,
              newField("密码", "secret", "password", value),
              newField("关联验证码", "reference", "otp"),
            ]
          : o.kind === "otp"
            ? [
                newField("服务", "text", "issuer", name),
                user,
                newField("设置密钥", "totp", "seed", value),
                newField("位数", "number", "digits", "6"),
                newField("周期（秒）", "number", "period", "30"),
                newField("算法", "text", "algorithm", "SHA1"),
              ]
            : [newField(o.field, "secret")];
      if (o.kind === "key") fields[0].value = value;
      await save({
        id: randomUUID(),
        kind: o.kind,
        title: name,
        fields,
        group: "",
        notes: "",
        fav: false,
        updated: 0,
        deleted: 0,
        history: [],
      });
    }),
  );
v.command("edit <name>")
  .requiredOption("--field <key>")
  .option("--stdin")
  .option("--add-field")
  .action((name, o) =>
    use(async (items, save) => {
      const item = select(items, name);
      if (o.addField) {
        if (item.kind !== "key" || item.fields.some((f) => f.key === o.field))
          throw Error("仅支持为密钥添加新字段");
        item.fields.push(newField(o.field, "secret"));
      }
      const f = field(item, o.field);
      if (
        ![
          "text",
          "secret",
          "url",
          "secretText",
          "textarea",
          "email",
          "totp",
        ].includes(f.type) ||
        ["cert", "passkey"].includes(item.kind)
      )
        throw Error("请在网页中编辑此字段");
      const next = await input(o, "输入新值");
      if (f.type === "totp") new TOTP({ secret: next }).generate();
      if (f.role === "password")
        item.history = [
          { at: Date.now(), value: f.value },
          ...item.history,
        ].slice(0, 10);
      f.value = next;
      await save(item);
    }),
  );
v.command("delete <name>").action((name) =>
  use(async (items, save) => {
    const item = select(items, name);
    await ask("移入保险库回收站？");
    item.deleted = Date.now();
    await save(item);
  }),
);
v.command("generate")
  .option("--copy")
  .action((o) =>
    emit(randomBytes(24).toString("base64url"), { ...o, reveal: true }),
  );
v.command("otp <name>")
  .option("--copy")
  .action((name, o) =>
    use(async (items) => {
      let item = select(items, name);
      if (item.kind === "password")
        item = select(items, "id:" + field(item, "otp").value);
      const get = (k: string) => field(item, k).value;
      const code = new TOTP({
        secret: get("seed"),
        algorithm: get("algorithm"),
        digits: Number(get("digits")),
        period: Number(get("period")),
      }).generate();
      emit(code, { ...o, reveal: true });
    }),
  );
for (const kind of ["cert", "passkey"]) {
  const cmd = v.command(kind);
  cmd
    .command("list")
    .action(() =>
      use(async (items) =>
        out(items.filter((x) => x.kind === kind).map(summary)),
      ),
    );
  cmd.command("info <name>").action((name) =>
    use(async (items) =>
      out(
        details(
          select(
            items.filter((x) => x.kind === kind),
            name,
          ),
        ),
      ),
    ),
  );
  if (kind === "cert")
    cmd
      .command("export <name> <path>")
      .option("--field <field>")
      .action((name, path, o) =>
        use(async (items) => {
          const item = select(
            items.filter((x) => x.kind === "cert"),
            name,
          );
          const f = o.field
            ? field(item, o.field)
            : one(item.fields, (x) => x.type === "file");
          if (f.type !== "file") throw Error("请选择证书附件");
          await ask("将证书附件明文写入 " + path + "？");
          await writeFile(path, Buffer.from(f.value, "base64"), {
            mode: 0o600,
            flag: "wx",
          });
          out({ exported: path });
        }),
      );
}
export function reference(value: string) {
  const match = /^qs:\/\/vault\/([^/]+)\/([^/]+)$/.exec(value);
  if (!match) throw Error("仅允许 qs://vault/条目/字段 引用");
  return [decodeURIComponent(match[1]), decodeURIComponent(match[2])];
}
cli
  .command("run <program> [args...]")
  .requiredOption("--env-file <file>")
  .action(async (program, args, o) => {
    const refs = parse(await readFile(o.envFile));
    if (!Object.keys(refs).length) throw Error("缺少环境变量引用");
    for (const key of Object.keys(refs)) {
      if (
        !/^[A-Za-z_]\w*$/.test(key) ||
        /^(path|pathext|comspec|systemroot|node_options|node_path|ld_.*|dyld_.*)$/i.test(
          key,
        )
      )
        throw Error("不支持该变量名");
      reference(refs[key]);
    }
    await ask(
      "将 " +
        Object.keys(refs).join(", ") +
        " 交给 " +
        program +
        " 及其子进程？请确认命令和引用文件均可信",
    );
    const env = await use(async (items) =>
      Object.fromEntries(
        Object.entries(refs).map(([k, val]) => {
          const [name, f] = reference(val);
          return [k, field(select(items, name), f).value];
        }),
      ),
    );
    const child = spawn(program, args, {
      env: { ...process.env, ...env },
      shell: false,
      stdio: "inherit",
    });
    process.exitCode = await new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code) => resolve(code ?? 1));
    });
  });
