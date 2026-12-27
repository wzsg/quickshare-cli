#!/usr/bin/env node
import { cli, flags, ApiError } from "./core.js";
import "./files.js";
import "./documents.js";
import "./vault.js";
import "./ai.js";
const descriptions: Record<string, string> = {
  login: "通过网页授权这台设备",
  logout: "撤销登录并清除本机凭证",
  whoami: "查询当前账号和设备",
  auth: "登录状态",
  doctor: "检查运行环境和凭证存储",
  ls: "列出当前目录",
  tree: "递归列出路径",
  find: "按文件名搜索",
  info: "查看文件或文件夹信息",
  mkdir: "创建文件夹",
  mv: "移动到目标目录",
  rename: "重命名",
  rm: "删除文件或空文件夹",
  cat: "输出文件原始内容",
  download: "下载文件或目录",
  upload: "分片上传文件或目录",
  file: "写入和列出文件",
  folder: "列出文件夹",
  create: "新建永久文档",
  grep: "搜索文件正文",
  edit: "编辑文件",
  append: "追加正文",
  lock: "锁定编辑",
  unlock: "移除编辑锁",
  "change-pin": "修改编辑密码",
  share: "公开链接与用户分享",
  vault: "管理保险库与本机解锁",
  run: "为指定子进程注入保险库字段",
  ai: "AI 对话、模型、用量与操作计划",
  config: "设置文本编辑器",
  completion: "生成命令补全脚本",
};
for (const cmd of cli.commands)
  if (descriptions[cmd.name()]) cmd.description(descriptions[cmd.name()]);
try {
  await cli.parseAsync();
} catch (e) {
  const message = e instanceof Error ? e.message : "请求失败";
  console.error(
    flags().json
      ? JSON.stringify({ error: message })
      : message.replace(/[\x00-\x1f]/g, " "),
  );
  process.exitCode =
    e instanceof ApiError
      ? e.status === 401
        ? 3
        : e.status === 403
          ? 4
          : e.status === 409
            ? 5
            : 1
      : 1;
}
