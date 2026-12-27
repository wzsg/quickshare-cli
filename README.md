# QuickShare CLI

用 TypeScript 编写的 QuickShare 命令行客户端。可管理文件、文本、分享链接和保险库，并可调用站点提供的 AI 助手。

## 从源码安装

需要 Node.js 22.14+ 和 pnpm 11（建议使用 Node.js 24）。仓库只包含客户端，登录需要站点提供 `/api/auth/device/code`、`/device` 等设备授权接口。若网站尚未升级，登录会失败。

```sh
git clone https://github.com/wzsg/quickshare-cli.git
cd quickshare-cli
pnpm install --frozen-lockfile
pnpm test
npm install -g .
qs --help
```

也可直接运行 `node dist/index.js`。命令名 `qs` 和 `quickshare` 等价。预留 npm 包名为 `@wzsg/quickshare-cli`，仓库推送不会自动发布 npm 包。

## 设备授权

```sh
qs login
qs whoami
qs auth status
qs doctor
qs --profile work login --server https://example.org --no-browser --qr
```

默认站点为 https://share.main99.com 。只向你信任的站点登录。核对浏览器和终端的设备码，确认账号、设备名和 IP，在网页授权。手机可扫描二维码。启用了通行密钥二步验证的账号须再次验证。需要访问保险库时，单独勾选授权。

- 终端只轮询授权结果，无需输入网站登录密码。设备码有效期 5 分钟。访问令牌有效期 15 分钟，刷新令牌轮换，有效期 90 天。
- Windows 使用当前用户的 DPAPI，默认目录为 `%LOCALAPPDATA%\QuickShare\cli`。其他平台使用系统密钥环，需要可用的原生模块和密钥环服务。安全存储不可用时不能登录。可用 `QUICKSHARE_PROFILE` 和 `QUICKSHARE_HOME` 指定配置和数据目录。
- `qs logout` 撤销设备授权并清理本机凭证。离线时 `qs logout --local` 只清理本机，仍需到网页「我的设备」撤销。设备令牌不能管理系统、创建访问密钥或连接 MCP。

## 文件

```sh
qs ls /
qs mkdir /docs
qs upload ./report.pdf /docs
qs upload -r ./images /docs
qs tree /docs
qs find report
qs info /docs/report.pdf
qs download /docs/report.pdf ./copy.pdf
qs download -r /docs ./backup
qs file write /docs/hello.txt --from ./hello.txt
qs cat /docs/hello.txt
qs rename /docs/hello.txt readme.txt
qs mv /docs/readme.txt /
qs rm /readme.txt
```

远程路径使用正斜杠。同名时用 `id:<ID>` 指定条目。单文件上传先计算摘要，再分片发送。中断后用相同文件和目标目录重试可复用未过期的分片会话。目录上传会创建新目录，不合并已有目录。下载不会覆盖现有文件，目录下载要求目标目录不存在。删除文件夹仅支持空目录。通过管道写入文件会在内存中缓冲输入，大文件请直接上传。

## 文本、分组与分享

```sh
qs group create 工作
qs text create 周报 --group 工作 --from ./report.md
qs text list
qs text get 周报
qs text append 周报 --from ./extra.md
qs text lock 周报
qs text edit 周报
qs text move 周报 /
qs share send 周报 --text --user alice
qs share inbox
qs share list
qs share create /docs --expires 7d
qs share revoke /docs
qs share create 周报 --text --expires 30m --copy
qs upload ./report.pdf --share --expires 24h
```

文本支持标准输入、文件和编辑器。默认读取 EDITOR，可通过 `qs config set editor <可执行文件路径>` 指定等待编辑完成的程序。编辑过程中会创建临时明文文件。受锁保护的文本编辑时需要输入六位 PIN，`text unlock` 表示永久移除编辑锁。写入遇到版本冲突会停止。

公开链接可被持有者访问，省略有效期表示不指定链接过期时间，文件自身过期后仍会失效。重新创建链接可能改变原有访问保护。有效期单位为 m、h、d。

## 保险库

先在网页初始化保险库，在设备授权时允许保险库访问。

```sh
qs vault unlock --minutes 15
qs vault unlock --remember
qs vault status
qs vault list
qs vault add GitHub --kind password --user alice
qs vault add Service --kind key --field TOKEN
qs vault get Service
qs vault get Service --field TOKEN --copy
qs vault edit Service --field TOKEN
qs vault add Authenticator --kind otp
qs vault otp Authenticator
qs vault cert list
qs vault passkey list
qs vault lock
```

主密码只用于本机解锁。默认可交互输入一次，单次命令结束后不保存。显式执行 unlock 会将保险库内容密钥存入系统保护的存储，默认有效 15 分钟，到期后下次访问会清除。加上 `--remember` 可跨重启使用，直到主动锁定、退出或凭证绑定失效。每次读取都需要在线取得最新密文。锁定删除本机保存的保险库密钥。

同一系统用户下的其他程序可能以该用户身份读取本机已保存的凭证。共享电脑和不受信任的运行环境不建议记住密钥。字段默认隐藏。只有显式使用 `--raw` 或 `--reveal` 才输出字段值，剪贴板不会自动清空。新增和编辑字段支持 `--stdin`。通行密钥仅查看记录，证书可显式导出附件。请注意终端日志、剪贴板历史和导出的明文文件。

### 给子进程传入密钥

创建 `refs.env`，其中只写引用，名称含斜杠时使用 URL 编码。

```dotenv
SERVICE_TOKEN=qs://vault/Service/TOKEN
```

```sh
qs run --env-file refs.env -- node app.js
```

确认后，仅向指定程序及其后代传入解析后的环境变量。请检查引用文件、可执行程序、参数和项目依赖。子进程可以读取、记录或外发密钥。命令不经过 shell，Windows 建议直接调用可执行文件。

## AI 助手

```sh
qs ai models
qs ai usage
qs ai ask "总结这份报告" --file /docs/report.pdf
qs ai ask "按类型整理文件" --folder /docs --agent
qs ai history <chat-id>
qs ai apply <turn-id>
qs ai undo <turn-id>
```

默认使用网站配置的模型，可指定 `--provider` 和 `--model`。远程调用会发送上下文并消耗额度。使用 `--local` 仅调用站点的本地规则。生成计划后请先检查再执行 apply。

## 自动化与开发

- `--json` 输出机器可读结果并禁用交互，`--non-interactive` 禁止提示，`--yes` 跳过确认。请勿在未经检查的删除、公开分享、AI 操作和密钥注入中使用自动确认。
- `qs completion powershell`、`bash`、`zsh` 输出一级命令补全脚本。各子命令可使用 `--help`。
- `pnpm test` 运行 TypeScript 构建和 Node 测试。Windows 附加 DPAPI 往返测试。测试无需生产连接和账号。
- `npm pack --dry-run` 检查发布范围。仅分发编译后的 JavaScript、说明和 npm 元数据。
