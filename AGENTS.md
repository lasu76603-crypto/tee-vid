# AGENTS.md — TeeVid app 交接文档

给接手开发的人/AI 看的。先读完再动手。

## 这是什么

非官方安卓小工具：看 DDNet 中国服务器、皮肤、好友在线、个人主页分数。
前端 React 打成单个 HTML 内联进 APK，WebView 加载；原生层是纯 Java 壳（不用 Gradle）。
数据全部直连公开接口，没有自己的服务器；收藏/好友/登录/设置只存手机本地。

## 目录

- `web/src/App.tsx` — 全部界面（服务器/皮肤/收藏/我的/设置/登录，单文件大组件）
- `web/src/api.ts` — 本地数据层：拉数据、多线路切换、缓存、收藏/好友/设置存储、原生桥调用
- `web/src/update.ts` — 更新检查：清单解析、新版判断、只推一次逻辑
- `web/src/update-config.json` — 版本号唯一来源 + GitHub 仓库地址 + 备用清单镜像
- `web/src/theme.css` — 主题样式（星空深蓝 + Tee 黄 + 草地绿）
- `web/build.mjs` — bun 打包前端成单文件 `web/dist/index.html`
- `web/test/` — bun test（更新逻辑等纯函数）
- `android/app/src/main/java/app/ddnetcn/`
  - `MainActivity.java` — WebView 壳 + 原生桥（抓文本绕跨域、复制、下载、更新下载拉起安装、通知）
  - `WatchService.java` — 前台服务：好友上线/收藏服空位/新版通知，常驻通知
  - `WatchStore.java` — SharedPreferences 存提醒名单、设置、更新状态
  - `BootReceiver.java` / `StopWatchReceiver.java` — 开机恢复、通知栏关提醒
- `build-apk.sh` — 一键打包签名 APK
- `release.sh` — 一条命令发版（打包 + 生成 `release/manifest.json`）
- `release/manifest.json` — 版本清单，app 拉这个查新版（发版脚本生成，提交进仓库）

## 数据源与多线路

- 服务器：`master1~4.ddnet.org/ddnet/15/servers.json` 四条线路测速选快、自动切换；
  `location: "as:cn"` 是中国服，`community: "ddnet"` + 名字含 CHN 是官方服，其余是社区服；
  热门皮肤 = 中国服在线玩家 `clients[].skin.name` 统计。
- 分数：官方 `ddnet.org/players/?json2=<昵称>`，不通切 `ddstats.tw/player/json?player=`。
- 皮肤目录三家：`skins.ddnet.org/skin/`、`/skin/community/`、`skins.ddstats.tw/`，
  合并按名字小写去重、官方优先，新库独有标「新库」；一家不通不全盘失败。
- `skins.ddnet.org` 没开跨域，目录抓取走原生桥 `fetchText`；浏览器调试时退回 fetch。
- 断网用本地缓存旧数据并标时间，不白屏。查玩家别等慢源（皮肤目录/分数备用源曾拖住结果几十秒）。

## 构建 / 测试 / 发版

```bash
cd web && bun install && bun test test/ && ./node_modules/.bin/tsc --noEmit && cd ..
./build-apk.sh            # 产物 ~/workspace/your_files/TeeVid-<版本>.apk，OUT_APK 可改路径
./release.sh "更新说明"    # 打包 + 生成 release/manifest.json，之后按脚本提示推送+传 Release
```

- 工具链：JDK 17 + Android build-tools 34 + platform 34，路径在 build-apk.sh 的 `TC`（默认 `~/workspace/.toolchain`）。
- 签名自签：`signing.keystore` + `.keystore-pass` 都不入库，**丢了新版不能覆盖安装**，务必备份；
  密码走环境变量 `DDNETCN_KEYSTORE_PASS` 或 `.keystore-pass`，绝不写进代码/仓库。
- 版本号只改 `web/src/update-config.json`，build-apk.sh 和 release.sh 都读它。
- 更新清单：`release/manifest.json` 提交进 GitHub 仓库，app 拉
  `raw.githubusercontent.com/<owner>/<repo>/main/release/manifest.json`；
  APK 传 GitHub Releases（标签 `v<版本>`，文件名 `TeeVid-<版本>.apk` 别改）。
  `update-config.json` 的 `githubRepo` 填仓库地址即生效；`manifestUrls` 是备用镜像（GitHub 国内慢时用），轮着试。
- 防误报：同版本不推、同一新版只推一次、清单拉不到静默、坏清单当没拉到。

## 已知限制

- 没在真机/模拟器完整验过通知与安装拉起（开发机无模拟器加速），以真机为准。
- OPPO 流体云正式接入需厂商申请审核，未获批；现在是常驻通知 + 安卓 16 Live Updates 反射调用，不假装已上岛。
- 桌面图标临时借用 DDNet 官方图标，以后换自己的；图标 PNG 在仓库里存为同目录 `.png.b64` 文本，build-apk.sh 打包时自动解码还原（快照推送不收二进制）。皮肤图版权归原作者。
- 观战进服私信（/w）没做：需要内嵌游戏引擎当观战客户端，有被当机器人踢/封的风险，做之前先查服务器规则并单独确认。
- app 与网页版空间数据不互通（收藏/好友各存各的）。
- GitHub 国内访问可能慢，更新清单靠多线路镜像兜底。

## 协作规矩（项目主人定的）

- 先计划、再询问确认、然后才动手；一步一步来，不清楚先问，不跑在假设前面。
  小问题可以自己修好测完再汇报。
- 界面要去 AI 化：不要模板感/僵硬贴图，动效顺滑带阻尼（iOS 手感），
  点按不许闪透明框，触控目标 ≥44px。
- 删功能就删干净死代码，不留屎山。
- 每版 Git 提交，汇报提交号只报前四位。
- 交付前自己 critique + 测试，汇报用大白话，说清测了什么、没测什么。
- 不编数据：查不到就如实显示查不到。
