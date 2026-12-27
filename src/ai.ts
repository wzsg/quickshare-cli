import { api, ask, cli, out, one } from "./core.js";
import { resolve } from "./files.js";
import { setTimeout as sleep } from "node:timers/promises";
type Provider = {
  id: string;
  name: string;
  model: string;
  origin: string;
  models: string[];
  revision: string;
};
const ai = cli.command("ai");
ai.command("models").action(async () => {
  const r = await api("ai");
  out(
    r.providers.flatMap((p: Provider) =>
      p.models.map((model) => ({
        provider: p.name,
        id: p.id,
        model,
        default: p.id === r.default && model === p.model,
      })),
    ),
  );
});
ai.command("usage").action(async () => out((await api("ai")).usage));
ai.command("chats").action(async () => out((await api("ai")).chats));
function id(value: string) {
  if (!/^[a-f0-9]{32}$/.test(value)) throw Error("无效的 ID");
  return value;
}
ai.command("history <id>").action(async (key) =>
  out(await api("ai/chat/" + id(key))),
);
ai.command("ask <message>", { isDefault: true })
  .option("--model <model>")
  .option("--provider <provider>")
  .option("--chat <id>")
  .option("--file <path>")
  .option("--folder <path>")
  .option("--agent", "允许生成操作计划")
  .option("--local", "仅本地规则")
  .action(async (prompt, o) => {
    const r = await api("ai");
    const refs = [];
    for (const p of [o.file, o.folder]) if (p) refs.push((await resolve(p)).id);
    let config = {};
    if (!o.local) {
      const p = one<Provider>(r.providers, (x) =>
        o.provider
          ? x.id === o.provider || x.name === o.provider
          : x.id === r.default,
      );
      const model = o.model || p.model;
      if (!p.models.includes(model)) throw Error("模型未开放");
      await ask(
        "允许向 " +
          p.name +
          " (" +
          p.origin +
          " / " +
          model +
          ") 发送提问和相关上下文并使用额度？",
      );
      config = { provider: p.id, model, consent: p.revision };
    }
    const { chat, turn } = await api(
      "ai/chat/" + (o.chat ? id(o.chat) : "new"),
      "POST",
      { ...config, prompt, refs, agent: !!o.agent },
    );
    for (let i = 0; i < 180; i++) {
      await sleep(1000);
      const result = (await api("ai/chat/" + id(chat))).find(
        (x: any) => x.id === turn,
      );
      if (result && result.state !== "running") {
        out(result);
        if (result.state === "failed") process.exitCode = 1;
        return;
      }
    }
    throw Error("等待超时，请查看 qs ai history " + chat);
  });
for (const action of ["apply", "cancel", "undo"]) {
  ai.command(action + " <turn>").action(async (turn) => {
    await ask("确认已检查计划并执行 " + action + "？");
    out(await api("ai/turn/" + id(turn), "POST", { action }));
  });
}
