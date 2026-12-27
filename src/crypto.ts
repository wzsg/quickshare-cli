import { argon2id } from "hash-wasm";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
export function seal(key: Buffer, aad: string, bytes: Buffer) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad));
  return Buffer.concat([
    iv,
    cipher.update(bytes),
    cipher.final(),
    cipher.getAuthTag(),
  ]).toString("base64");
}
export function unseal(key: Buffer, aad: string, data: string) {
  const raw = Buffer.from(data, "base64");
  if (raw.length < 28) throw Error("密文格式错误");
  const cipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
  cipher.setAAD(Buffer.from(aad));
  cipher.setAuthTag(raw.subarray(-16));
  return Buffer.concat([cipher.update(raw.subarray(12, -16)), cipher.final()]);
}
export async function unlock(
  password: string,
  h: { salt: string; wrapped: string; vault: string },
) {
  const key = await argon2id({
    password,
    salt: Buffer.from(h.salt, "base64"),
    iterations: 3,
    memorySize: 65536,
    parallelism: 1,
    hashLength: 32,
    outputType: "binary",
  });
  try {
    return unseal(
      Buffer.from(key.buffer, key.byteOffset, key.byteLength),
      h.vault + "/master",
      h.wrapped,
    );
  } catch {
    throw Error("主密码不正确或保险库密文无效");
  } finally {
    key.fill(0);
  }
}
