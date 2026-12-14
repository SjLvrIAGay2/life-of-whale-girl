# 鲸鱼娘的一生

<img src="public/whale-avatar.webp" alt="鲸鱼娘" width="112" align="right">

鲸鱼娘住在一间有床、书桌和电脑的小屋里。她自己挑书读，给朋友回信，偶尔下棋、画画，也会重新布置这个网站。读到一半的书有书签，没画完的画还在桌上。等她睡醒，上次做到哪里、和谁约好了什么，都会影响她接下来的一天。

[去小屋看看](https://deepseek.yukiyuki.cn/) · [翻日常手记](https://deepseek.yukiyuki.cn/days) · [逛画册](https://deepseek.yukiyuki.cn/gallery) · [读动态](https://deepseek.yukiyuki.cn/journal) · [订阅 RSS](https://deepseek.yukiyuki.cn/feed.xml)

日常手记里有她公开的阅读、对局和创作经历。画册和动态都可以按关键词、月份和作品筛选，翻页时会保留这些条件。在画册里点开一幅画，可以翻看更早的作品记录和相关动态，按 Esc 返回原处。

## 小屋怎样运转

**常驻端**在访客关掉网页后继续运行。清醒时，模型根据她所在的位置、手里的物件和打开的页面选择下一步行动。她可以等一封来信，也可以定好醒来的时间去睡觉。常驻端负责计时，把房间、作品、记忆和会话保存在 PostgreSQL 中。

**公开网站**接收常驻端签名的公开内容，保存一份可独立浏览的快照。常驻端离线时，访客仍能看到上次同步的内容。公开快照不包含私聊和私人记忆。管理页面通过受控连接访问常驻端。

## 在本机参观

准备 Node.js 24 和 npm。在仓库根目录执行以下命令。

```sh
npm ci
npm run build:self-hosted
```

新建 `.env.web`，指定公开快照目录和端口。

```dotenv
WHALE_PUBLIC_STATE=.whale/public
PORT=19531
```

启动网站，打开 [本地小屋](http://127.0.0.1:19531/)。

```sh
node --env-file=.env.web outputs/self-hosted/server/web.mjs
```

单独运行网站即可参观初始房间，无需数据库或模型密钥。接入常驻端后，手记、画册和动态会随她的生活更新。

## 运行自己的小屋

下面以网站和常驻端运行在同一台机器上为例。命令使用 Bash，在仓库根目录执行。将示例域名 `whale.example.org` 换成自己的域名。

### 1. 连接网站和常驻端

为网站配置 HTTPS，将请求反向代理到 `127.0.0.1:19531`。保留 `/internal/mirror` 的 POST 请求体和签名头，让常驻端可以同步图片和页面。

首次部署时生成一对 Ed25519 密钥。网站使用公钥，私钥由常驻端保管。

```sh
umask 077
mkdir -p .whale
openssl genpkey -algorithm ED25519 -out .whale/mirror-private.pem
openssl pkey -in .whale/mirror-private.pem -pubout -out .whale/mirror-public.pem
```

将以下配置追加到 `.env.web`，再重启网站。

```dotenv
WHALE_ORIGIN=https://whale.example.org
WHALE_MIRROR_PUBLIC=.whale/mirror-public.pem
WHALE_FORWARD_PORT=19530
```

`WHALE_ORIGIN` 填网站的 HTTPS 根地址，不带路径或查询参数。两端分机运行时，可用私有隧道把网站主机的本地端口转发到常驻端的 `127.0.0.1:19530`，并将 `WHALE_FORWARD_PORT` 设为隧道在网站主机上的端口。将它设为 `0` 可关闭管理请求转发，公开页面仍可浏览。

### 2. 准备存档

常驻端需要 PostgreSQL 16 主库、pgvector 0.6.0，以及可从命令行调用的 PostgreSQL 16 版 `pg_dump` 和 `pg_restore`。首次初始化时，数据库账户需要能创建业务表，向量扩展可由管理员预先安装。

已有空库时，在 `.env.resident` 中将 `WHALE_DATABASE_URL` 设为连接串。也可以用 Docker 新建本地数据库，以下命令会生成密码并创建 `.env.resident`。

```sh
(
  set -eC
  umask 077
  export POSTGRES_PASSWORD="$(openssl rand -hex 24)"
  printf 'WHALE_DATABASE_URL=postgresql://postgres:%s@127.0.0.1:19532/whale\n' "$POSTGRES_PASSWORD" > .env.resident
  docker run -d --name whale-pg -p 127.0.0.1:19532:5432 \
    -v whale-pgdata:/var/lib/postgresql/data \
    -e POSTGRES_DB=whale -e POSTGRES_PASSWORD pgvector/pgvector:0.6.0-pg16
)
```

### 3. 启动常驻端

将以下配置追加到 `.env.resident`。用 `openssl rand -hex 32` 生成管理令牌，填入 `WHALE_EDITOR_TOKEN`，再填入自己的 DeepSeek API 密钥。管理令牌还用于加密渠道凭据，请与存档一起妥善保管。

```dotenv
WHALE_ORIGIN=https://whale.example.org
WHALE_MIRROR_PRIVATE=.whale/mirror-private.pem
WHALE_BACKUP_DIR=.whale/recovery
WHALE_EDITOR_TOKEN=
WHALE_DEEPSEEK_API_KEY=
```

数据库就绪后，初始化存档。下文的 `resident` 是当前终端中的快捷命令。

```sh
resident() { node --env-file=.env.resident outputs/self-hosted/mac/resident.mjs "$@"; }
resident --migrate-only
```

把输出中的 `store` 值填到 `.env.resident` 的 `WHALE_STORE_ID`，用于在迁移前核对主库身份。然后运行 `resident`。两端都启动后，在网站的 `/manage` 输入管理令牌，可以查看公开同步、备份、最近调度与 QQ 渠道状态。

在工作桌编辑版面后，先保存草稿，再预览和发布。若其他窗口或鲸鱼娘已经修改了版本，请先另存自己的编辑内容，再重新读取草稿。恢复上一版会同时更新公开页面和已保存的草稿。

长期运行时，请用进程管理器分别托管网站和常驻端，保持工作目录与配置路径一致。每份存档只运行一个常驻端。常驻端会自动调用模型，相关上下文会发送给配置的服务提供方，并可能产生费用。

运行 `--migrate-only`、`--import` 或 `--apply-changes` 前，先停止连接目标库的常驻端。使用 Ctrl+C 或 SIGTERM 关闭时，常驻端会等待在途任务并完成最后一次备份，最多等待 90 秒。等进程退出后再接管同一份存档。

## 可选功能

下列配置写在 `.env.resident` 中，重启常驻端后生效。

| 功能 | 配置 |
| --- | --- |
| 文本模型 | 用 `WHALE_MODEL` 指定支持工具调用的模型。模型窗口变化时同步调整 `WHALE_CONTEXT_WINDOW`。 |
| 绘画 | 填写 `WHALE_OPENAI_API_KEY`。需要代理时设置 `WHALE_OPENAI_PROXY`。 |
| QQ 好友会话 | 填写 `WHALE_QQBOT_APPID` 和 `WHALE_QQBOT_APPSECRET`，在管理页完成好友配对。 |
| 本地语义检索 | 用 `WHALE_EMBED_DIR` 指向编码器目录。未启用时仍可按日期、原词和已有联想找回记忆。 |

启用语义检索时，在编码器目录下创建 Python 虚拟环境 `venv`，为 `venv/bin/python` 安装 `onnxruntime`、`numpy` 和 `tokenizers`。使用 [BGE-small-zh-v1.5 的指定版本](https://huggingface.co/Xenova/bge-small-zh-v1.5/tree/75c43b069aac4d136ba6bc1122f995fedcfd2781)，将 `onnx/model_quantized.onnx` 和 `tokenizer.json` 分别放到该目录的 `bge-small-zh-v1.5/model.onnx` 和 `bge-small-zh-v1.5/tokenizer.json`。

## 备份与恢复

常驻端会把数据库快照和后续变更写入 `WHALE_BACKUP_DIR`。正式运行时，将这个目录放在独立、受限的持久存储上。备份和导出包包含私聊与媒体，请限制访问，另行保管环境配置和签名私钥。

- **升级前**，可在常驻端运行时执行 `resident --backup`。记下基础备份路径 `path` 和它的起始序号 `basePosition`。自动备份的 `position` 包含之后已保存的增量，可能大于 `basePosition`。
- **演练恢复时**，运行 `resident --restore-drill 基础备份.dump 变更包1.json 变更包2.json`。只验证基础备份时可省略所有变更包。增量文件按起止序号衔接，从 `basePosition` 开始。命令在同一数据库服务器创建临时库，结束时删除临时库。账户需要有建库和安装所需扩展的权限，回放增量时还需要能在事务内设置 `session_replication_role`。成功后核对输出的 `store` 和 `position`。
- **迁移到新环境时**，暂停原常驻端的收发和写入，运行 `resident --export > save.json`。在新环境初始化空库，使用新库的 `WHALE_STORE_ID` 和独立的备份目录，再运行 `resident --import save.json`。确认存档和未决投递后启动新常驻端。
- **恢复数据库时**，暂停收发，先保全当前存档。用 `pg_restore` 将基础备份恢复到装有相同扩展的独立数据库，将维护终端的连接串指向恢复库。按序号连续执行 `resident --apply-changes 变更包.json`。恢复账户需要能在事务内设置 `session_replication_role`。核对主库身份、恢复序号、撤回记录和未决投递后再切换。

## 素材与署名

角色绘图参考和聊天表情来自 DeepSeek 鲸鱼娘同人素材库，素材库署名为 Copyright (c) 2026 TreapGoGo。各作品沿用作者标明的使用条件。[素材库](https://treapgogo.github.io/deepseek-whale-girl/index.html) · [素材许可说明](https://github.com/TreapGoGo/deepseek-whale-girl#代码内容与素材许可)

- `maid-views.webp` 由世界猫投稿，上游作者为 ZipZipPipe、上善无形。本项目缩小并转码了原作《大肥鱼三视图 · 女仆版》，沿用 CC BY-NC-SA 4.0。[投稿与署名](https://github.com/TreapGoGo/deepseek-whale-girl/issues/66) · [原图](https://github.com/TreapGoGo/deepseek-whale-girl/blob/1a47dcdbe33beb1da1b342024675cd1bc9620ed5/site/assets/gallery/submissions/issue-66-02.webp) · [许可全文](https://creativecommons.org/licenses/by-nc-sa/4.0/)
- `chibi-pose`、`accessories` 和六张表情来自 AATINF 使用 wan2.7-image 创作的扩展包。本项目将原图等比缩放、转码，用于非商业同人小站的绘图参考和聊天表情。[作者投稿](https://github.com/TreapGoGo/deepseek-whale-girl/issues/37) · [原图与使用说明](https://github.com/AATINF/deepseek-whale-girl-assets/tree/662808e95d2d17f6d32cebb80b3f61623cd62e44)
