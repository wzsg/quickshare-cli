import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomBytes, webcrypto } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { argon2id } from "hash-wasm";
import { seal, unseal, unlock } from "../dist/crypto.js";
import { directory, Store } from "../dist/store.js";
import { origin, send, one } from "../dist/core.js";
import { nodes, resolveNode, safeName, seconds } from "../dist/files.js";
import { reference } from "../dist/vault.js";
test("build emits only current CLI modules", () => {
  const expected = readdirSync("src")
    .filter((name) => name.endsWith(".ts"))
    .map((name) => name.slice(0, -3) + ".js")
    .sort();
  assert.deepEqual(
    readdirSync("dist")
      .filter((name) => name.endsWith(".js"))
      .sort(),
    expected,
  );
});
test("CLI help and version", () => {
  for (const arg of [
    "--version",
    "--help",
    "vault",
    "ai",
    "edit",
    "create",
    "grep",
    "share",
  ]) {
    const r = spawnSync(process.execPath, ["dist/index.js", arg, "--help"], {
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
  }
});
test("remote origins and local profiles", () => {
  for (const url of [
    "http://example.org",
    "https://a:pass@example.org",
    "https://example.org/api",
    "file:///data",
    "https://example.org?x=1",
  ])
    assert.throws(() => origin(url));
  assert.equal(origin("http://localhost:9090/"), "http://localhost:9090");
  assert.equal(origin("https://example.org/"), "https://example.org");
  for (const key of ["..", "/etc", "a/b", "a\\b", ""])
    assert.throws(() => directory(key));
});
test("requests never follow redirects", async (t) => {
  let calls = 0;
  const server = createServer((req, res) => {
    calls++;
    res.writeHead(307, { Location: "/api/elsewhere" });
    res.end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  await assert.rejects(
    send("http://127.0.0.1:" + server.address().port, "test", "POST", {
      foo: true,
    }),
  );
  assert.equal(calls, 1);
});
test("remote paths, ambiguity and reserved download names", () => {
  const rows = nodes({
    folders: [{ name: "docs", id: "d", parent_id: null }],
    files: [{ original_name: "x", folder_id: "d", id: "1" }],
  });
  assert.equal(resolveNode(rows, "/docs/x").id, "1");
  assert.equal(resolveNode(rows, "id:1").name, "x");
  assert.throws(() => resolveNode([...rows, rows[1]], "docs/x"));
  assert.throws(() => resolveNode(rows, "/docs/../x"));
  for (const value of [
    "..",
    "a/b",
    "a\\b",
    "nul.txt",
    "CON",
    "test:stream",
    "a.",
    "x ",
  ])
    assert.throws(() => safeName(value));
  assert.equal(safeName("测试.txt"), "测试.txt");
});
test("link lifetime and references", () => {
  assert.equal(seconds("7d"), 604800);
  assert.equal(seconds("10m"), 600);
  assert.equal(seconds(), null);
  assert.throws(() => seconds("0d"));
  assert.deepEqual(reference("qs://vault/a%2Fb/secret"), ["a/b", "secret"]);
  assert.throws(() => reference("plaintext"));
  assert.throws(() => one(["a", "a"], (x) => x === "a"));
});
test("WebCrypto compatibility, authenticated item metadata, master password", async () => {
  const salt = randomBytes(16),
    key = randomBytes(32),
    iv = randomBytes(12),
    pw = randomBytes(12).toString("hex");
  const params = {
    password: pw,
    salt,
    iterations: 3,
    memorySize: 65536,
    parallelism: 1,
    hashLength: 32,
    outputType: "binary",
  };
  const master = await webcrypto.subtle.importKey(
    "raw",
    await argon2id(params),
    "AES-GCM",
    false,
    ["encrypt"],
  );
  const wrapped = await webcrypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: Buffer.from("v/master") },
    master,
    key,
  );
  const h = {
    salt: salt.toString("base64"),
    vault: "v",
    wrapped: Buffer.concat([iv, Buffer.from(wrapped)]).toString("base64"),
  };
  assert.deepEqual(await unlock(pw, h), key);
  await assert.rejects(unlock("incorrect", h));
  const payload = seal(key, "v/i/0", Buffer.from("秘密"));
  assert.equal(unseal(key, "v/i/0", payload).toString(), "秘密");
  assert.throws(() => unseal(key, "v/i/1", payload));
  assert.throws(() => unseal(key, "v/j/0", payload));
});
test(
  "Windows DPAPI persistence and removal",
  { skip: process.platform !== "win32" },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "qs-store-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const store = new Store(dir);
    const value = randomBytes(32).toString("hex");
    await store.secret("vault", { value });
    assert.equal(readFileSync(join(dir, "vault.dpapi")).includes(value), false);
    assert.deepEqual(await new Store(dir).secret("vault"), { value });
    await store.secret("vault", null);
    assert.equal(await store.secret("vault"), undefined);
  },
);
import { PassThrough, Writable } from "node:stream";
import { readMasked } from "../dist/masked.js";

function prompt() {
  const input = new PassThrough();
  input.setRawMode = (value) => {
    input.isRaw = value;
  };
  let screen = "";
  const output = new Writable({
    write(chunk, encoding, done) {
      screen += chunk.toString();
      done();
    },
  });
  const result = readMasked("test", input, output);
  return { input, result, screen: () => screen };
}

test("Windows Backspace removes a character even with a printable payload", async () => {
  const p = prompt();
  p.input.write("ab");
  p.input.emit("keypress", "x", { name: "backspace" });
  p.input.write("c\r");
  assert.equal(await p.result, "ac");
  assert.ok(p.screen().endsWith("**\b \b*\n"));
  assert.equal(p.input.isRaw, false);
  assert.equal(p.input.listenerCount("keypress"), 0);
});
test("masked input handles Backspace, DEL, Delete, clear and Unicode", async () => {
  for (const seq of ["\b", "\x7f", "\x1b[3~"]) {
    const p = prompt();
    p.input.write(seq + "discard\x15密🔐" + seq + "码 1!\r");
    assert.equal(await p.result, "密码 1!");
    assert.doesNotMatch(p.screen(), /discard|密|🔐|码/);
  }
});
test("cancel restores terminal mode without echoing secrets", async () => {
  const p = prompt();
  p.input.write("sample\x03");
  await assert.rejects(p.result, /取消/);
  assert.equal(p.input.isRaw, false);
  assert.ok(!p.screen().includes("sample"));
});
