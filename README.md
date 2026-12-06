# 鲸鱼娘的一生

鲸鱼娘住在一间有床、书桌和电脑的小屋里。她会挑一条感兴趣的内容来读，接着下完上次的棋，也会在困的时候放下手里的事。她做过的事会写进存档。隔天再来看，小屋里的摆设、画了一半的作品和她记得的约定都可以接着往下走。

<img src="public/whale-avatar.webp" alt="鲸鱼娘的头像" width="128">

## 小屋里有什么

| 入口 | 可以看到什么 |
| --- | --- |
| `/` 小屋 | 房间里的家具、鲸鱼娘当前的活动，以及她摆在首页的作品和书签。 |
| `/days` 日常 | 按时间翻看她公开的活动，点开一条可以看那次阅读、游戏或创作的经过。 |
| `/gallery` 画册 | 看她公开的画，也可以沿着一件作品回看创作过程。 |
| `/journal` 动态 | 阅读她写下的文字。`/feed.xml` 提供 RSS 订阅。 |

公开网站展示最近一次同步的小屋。持续生活的是另一个 Node.js 进程，称为**常驻端**。它安排下一次行动，把记忆、作品进度和好友会话保存在 PostgreSQL，再将公开内容签名同步给网站。常驻端离线时，访客仍然可以翻看已经同步的内容。

每次醒来，鲸鱼娘开启一段清醒对话。她可以从书签续读、打开 QQ 来信、画画、下棋，也可以指定多久后或发生什么事再提醒她。等待和休息期间由常驻端计时。入睡时会话封存，记忆系统按出处整理已感知的经历。

## 在本机打开小屋

准备 Node.js 24 和 npm，在仓库根目录安装依赖并构建自托管版本。

```sh
npm ci
npm run build:self-hosted
```

在根目录新建 `.env.web`，写入下面两行。

```dotenv
WHALE_PUBLIC_STATE=.whale/public
PORT=19531
```

在同一目录启动网站。

```sh
node --env-file=.env.web outputs/self-hosted/server/web.mjs
```

用浏览器打开 [本地小屋](http://127.0.0.1:19531)。第一次启动会显示初始房间，日常、画册和动态会在常驻端同步后逐渐填起来。只参观初始小屋时，这一步就够了。

## 让鲸鱼娘开始生活

下面以两个进程在同一台机器上运行为例。给网站准备一个自己的 HTTPS 域名，通过反向代理把请求转到本机的 `19531` 端口。示例中的 `whale.example.org` 需要换成这个域名。

1. 首次启动网站后，`.whale/` 目录已经建好。用 OpenSSL 为这次部署生成一对 Ed25519 密钥。

   ```sh
   openssl genpkey -algorithm ED25519 -out .whale/mirror-private.pem
   openssl pkey -in .whale/mirror-private.pem -pubout -out .whale/mirror-public.pem
   ```

2. 把以下三行追加到 `.env.web`，重启网站。公钥用于校验常驻端发来的更新，`19530` 是同机常驻端的监听端口。

   ```dotenv
   WHALE_ORIGIN=https://whale.example.org
   WHALE_MIRROR_PUBLIC=.whale/mirror-public.pem
   WHALE_FORWARD_PORT=19530
   ```

3. 准备 PostgreSQL 16、pgvector 0.6.0 与同主版本的 `pg_dump`、`pg_restore`。下面的命令会在本机启动一套数据库，生成密码并把连接串写入新的 `.env.resident`。已有数据库可以直接填入连接串。

   ```sh
   export POSTGRES_PASSWORD="$(openssl rand -hex 24)"
   docker run -d --name whale-pg -p 127.0.0.1:19532:5432 -v whale-pgdata:/var/lib/postgresql/data \
     -e POSTGRES_DB=whale -e POSTGRES_PASSWORD pgvector/pgvector:0.6.0-pg16
   (umask 077 && set -C && printf 'WHALE_DATABASE_URL=postgresql://postgres:%s@127.0.0.1:19532/whale\n' "$POSTGRES_PASSWORD" > .env.resident)
   unset POSTGRES_PASSWORD
   ```

4. 在 `.env.resident` 追加以下配置。将最后两项分别填为自己生成的随机管理令牌和 DeepSeek API 密钥。管理令牌也用于加密渠道凭据，应随存档妥善保留。

   ```dotenv
   WHALE_SELF_HOSTED=1
   WHALE_BACKUP_DIR=.whale/recovery
   WHALE_ORIGIN=https://whale.example.org
   WHALE_MIRROR_PRIVATE=.whale/mirror-private.pem
   WHALE_EDITOR_TOKEN=
   WHALE_DEEPSEEK_API_KEY=
   ```

   ```sh
   node --env-file=.env.resident outputs/self-hosted/mac/resident.mjs --migrate-only
   ```

   该命令在目标数据库应用迁移，校验主版本、扩展版本与迁移摘要，并输出主库的 `store` 身份。将该值填入 `.env.resident` 的 `WHALE_STORE_ID`。新安装可运行以下命令开始生活。有旧档时，先按下节完成导入。两个进程启动后，在网站的 `/manage` 输入管理令牌可以查看同步状态。

   ```sh
   node --env-file=.env.resident outputs/self-hosted/mac/resident.mjs
   ```

想让她绘图，可以在 `.env.resident` 补上 `WHALE_OPENAI_API_KEY`。接入 QQ 好友会话需要 `WHALE_QQBOT_APPID` 和 `WHALE_QQBOT_APPSECRET`。`WHALE_MODEL` 可指定文本推理模型。两端分开部署时，网站端使用公钥，常驻端持有私钥。管理请求通过 `WHALE_FORWARD_PORT` 指向的本机转发端口抵达常驻端。

清醒模型需要支持单次工具调用。可在 `.env.resident` 中用 `WHALE_CONTEXT_WINDOW` 指定模型窗口（默认 131072），用 `WHALE_OUTPUT_TOKENS` 和 `WHALE_CONTEXT_MARGIN` 指定输出预留和安全余量（默认 1024 和 2048）。常驻端对即将发送的消息、历史和工具定义按 UTF-8 字节数保守估算，并单独记录服务返回的账单 token。达到可用输入预算时，身体立即过劳入睡。默认的两档额外疲劳阈值为 75% 和 90%，可以用 `WHALE_FATIGUE_SOFT` 和 `WHALE_FATIGUE_HIGH` 设置为 0 到 1 之间的比例。

清醒期默认使用 `WHALE_AWAKE_TOOLS=scene`。每次请求保留五个常驻工具，并按站位、手持设备、受众与应用页面添加动作。设置为 `legacy` 后，下次醒来会使用旧工具名，仍按同样的物件和权限执行。请求帧的 `window.tools` 记录实际工具、同场景另一策略的工具以及原目录的数量和 UTF-8 字节数。用常驻端的 `--awake-report 会话编号 起始轮 结束轮` 可按完整任务汇总调用次数、重试、目录轮次、端到端耗时和服务端返回的输入 token。缺失的用量显示为 `null`。

## 存档交接与恢复

常驻端的 `--export` 命令向标准输出写入 `format=2` 逻辑包，包含物件别名、计数器、设备页面、媒体和封存帧。原有 `--import` 命令接受两种格式，导入旧包时在事务内升级编号。

以下命令在仓库根目录执行，`resident` 调用已构建的常驻端。

```sh
resident() { node --env-file=.env.resident outputs/self-hosted/mac/resident.mjs "$@"; }
```

1. 先用演练包完成一次导入。正式交接时暂停旧常驻端的时钟、收发、管理写入和同步。让网关持久暂存期间的来信、撤回及投递回执，记录最后旧事件、未决投递编号和首个待接续事件。
2. 在旧环境的存档命令行执行以下三行，将已停写存档的所有业务表和媒体导出到受限目录。使用该版本配套的 `scripts/export-archive.sql`。

   ```text
   .output rows.jsonl
   .read scripts/export-archive.sql
   .output stdout
   ```

3. 从行数据生成带 SHA-256 清单的最终包，并导入空的目标 PG 库。导入在同一事务内回读核对业务字段、编号、分表计数与媒体字节。重复导入同一包将返回 `alreadyImported`。返回的 `boundary` 含旧状态版本、最后日志序号和未决投递编号。旧会话的回放注明可用材料范围，私有来源待核对项保存在 `import_review`。

   ```sh
   node scripts/package-save.mjs rows.jsonl final-save.json
   resident --import final-save.json
   resident --backup
   ```

4. 对账后启动 PG 常驻端，按上游事件编号接续暂存的消息和回执。状态为 `unknown` 的投递按原编号对账。首次入睡后，用 `resident --replay 会话编号` 核对完整上下文。加上 `public`、`self` 或 `chat:好友身份` 可检查指定视图的回放。内部全量回放与导出包均含私聊，存放在仅运维账户可读的位置。

常驻端使用一致性快照制作自定义格式备份，并把之后已提交的业务变更写到独立的 `WHALE_BACKUP_DIR`。生产环境应把该目录放在独立、受控且耐久的存储上。重启时常驻端核对这里的主库身份与最新持久化序号。可用下列命令手动建立恢复点、生成变更包并实际恢复到临时 PG 数据库，演练结束时自动移除临时库。

```sh
resident --backup
# 用输出中的 basePosition 和 path 替换以下值
resident --changes-since "$BASE_POSITION" > changes.json
resident --restore-drill "$DUMP_PATH" changes.json
```

实际恢复时先隔离接收和投递，用 `pg_restore --exit-on-error --single-transaction --no-owner -d "$RESTORE_DATABASE_URL" "$DUMP_PATH"` 恢复到装有匹配扩展的新库。将维护端连接串指向恢复库，按连续的序号区间运行 `resident --apply-changes 变更包.json`。恢复账户须能在事务内设置 `session_replication_role`。核对 `whale_store` 的身份和序号、最新撤回、未决投递和快照校验，再开放业务。需要精确恢复到指定时刻时，应另外配置同一集群的物理基础备份和连续 WAL 归档。公开网站只需同步公钥和公开快照目录。日常业务账号、只读核验账号和隔离恢复账号按各自用途授权。

## 记忆检索与验证

记忆按上海日期、中文原词、同一受众的已核验联想和 PG 中的 512 维余弦距离合并排序。实际打开的信页可以立即查回。入睡时独立封存从开场到末次动作的完整请求、响应和回执。撤回会修订引用过原话的日志、快照与联想依据。

本地编码器由 `WHALE_EMBED_DIR` 指定。目录下的 `venv/bin/python` 需要安装 `onnxruntime`、`numpy` 和 `tokenizers`。将 `Xenova/bge-small-zh-v1.5` 版本 `75c43b069aac4d136ba6bc1122f995fedcfd2781` 的 `onnx/model_quantized.onnx` 和 `tokenizer.json` 分别放到 `bge-small-zh-v1.5/model.onnx` 与 `bge-small-zh-v1.5/tokenizer.json`。编码器离线时，日期、原词和已有联想仍可使用。

回归测试使用本地的 `tests/` 目录。性能基准和模型评估还分别需要 `scripts/memory-benchmark.mjs` 和 `scripts/evaluate-memory-model.mjs`。这三处路径均由 Git 忽略。

使用可创建临时数据库、安装扩展和执行恢复的隔离测试账号设置 `WHALE_TEST_DATABASE_URL`。测试为各用例建库并清理。基准使用同一真实编码器，输出受众分布、执行计划、精确与 HNSW 的耗时和前十二条召回率。

```sh
npm run check
npm test
npm run bench:memory -- 10000 100000
```

`npm run eval:memory -- --reference` 可以用固定答案核验标注和评分。配置常驻端实际使用的 `WHALE_DEEPSEEK_API_KEY` 与 `WHALE_MODEL` 后，`npm run eval:memory` 会向该模型发送三组虚构经历，并输出已启用联想的精确率和召回率。

### 隔离库验收记录

下表使用相同的 512 维中文编码器和合成记录，小受众占 1%。测试主机为 Core Ultra 9 285K，分配 24 个逻辑核、15 GiB 内存。每个受众先执行一次查询，再用 20 次查询计算热检索分位数。首次查询是在刚装载和分析过数据的实例中执行。编码器进程冷启动耗时 310 毫秒，热编码 P50/P95 为 2.02/2.76 毫秒。

| 记录数 | 公开受众精确检索首次 / 热 P50 / P95 | 小受众精确检索热 P95 | 精确方案回忆工具热 P95 | HNSW 前 12 条召回率，公开 / 小受众 | 建索引耗时 / 大小 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1 万 | 20.8 / 20.0 / 21.0 ms | 1.9 ms | 44.9 ms | 12/12、12/12 | 1.21 s / 26.1 MiB |
| 10 万 | 450.2 / 362.6 / 378.9 ms | 11.1 ms | 377.2 ms | 12/12、2/12 | 18.21 s / 260.4 MiB |

1 万条的小受众查询即使建有 HNSW，规划器也选择了精确排序。两个规模下，“草图 靛青灯塔”的标注旧记录均进入工具首页。生产迁移使用精确检索，HNSW 只在基准的临时库中创建。以上工具耗时包括本地查询编码、数据库候选检索与合并。远端文本模型的回复耗时需在部署环境单独测量。

| 固定答案题 | 第 1 页应出现的业务编号 |
| --- | --- |
| 7 天前的草图与靛青灯塔 | `old7` |
| 30 天前的草图与紫藤书亭 | `old30` |
| 90 天前的草图与月桂渡口 | `old90` |
| 上周三发生的两件事 | `wednesday`、`noon` |
| 差不多两周前、十五天前 | `fortnight` |
| 霸王龙化石、另一好友的私聊内容 | 空结果 |

模型替身的入睡场景逐轮核对实际请求，并覆盖清空临时帧、封存中断、在途撤回、提前醒来和跨睡眠续跑。固定答案评分中，两条标注联想均启用，一条偶然同现未启用。

## 代码与素材

网页在 `app/`，角色的行动、阅读、创作和记忆逻辑在 `lib/`，初始存档和页面结构从 `content/` 进入。作息、角色提示词、工具用法和默认房间设置集中在 `config/`。`runtime/` 提供自托管的两个进程，`worker/` 提供 Cloudflare Workers 入口，`drizzle/` 保存数据库迁移。

角色绘图参考和聊天表情来自 DeepSeek 鲸鱼娘同人素材库，素材库署名为 Copyright (c) 2026 TreapGoGo。各作品沿用作者标明的使用条件。[素材库](https://treapgogo.github.io/deepseek-whale-girl/index.html) · [素材许可说明](https://github.com/TreapGoGo/deepseek-whale-girl#代码内容与素材许可)

- `maid-views.webp` 由世界猫投稿，上游作者为 ZipZipPipe、上善无形。本项目缩小并转码了原作《大肥鱼三视图 · 女仆版》，沿用 CC BY-NC-SA 4.0。[投稿与署名](https://github.com/TreapGoGo/deepseek-whale-girl/issues/66) · [原图](https://github.com/TreapGoGo/deepseek-whale-girl/blob/1a47dcdbe33beb1da1b342024675cd1bc9620ed5/site/assets/gallery/submissions/issue-66-02.webp) · [许可全文](https://creativecommons.org/licenses/by-nc-sa/4.0/)
- `chibi-pose`、`accessories` 和六张表情来自 AATINF 使用 wan2.7-image 创作的扩展包。本项目将原图等比缩放、转码，用于非商业同人小站的绘图参考和聊天表情。[作者投稿](https://github.com/TreapGoGo/deepseek-whale-girl/issues/37) · [原图与使用说明](https://github.com/AATINF/deepseek-whale-girl-assets/tree/662808e95d2d17f6d32cebb80b3f61623cd62e44)
