# TeeVid（安卓 app，非官方）

一个看 DDNet 中国服务器、皮肤、好友在线的小工具。非官方出品，与 DDNet 官方无合作关系。

## 功能

- **服务器**：官方中国服 + 社区中国服分开看，实时人数和地图，点地图筛同图服，复制服务器地址。
- **皮肤**：热门精选（中国服玩家正在用的排名）+ 全部社区皮肤（官方库与 ddstats 新库合并去重，7000+），搜索、详情滑动切换、收藏、下载。
- **收藏**：收藏的服务器和皮肤，收藏服有空位弹提醒。
- **我的**：昵称登录绑定个人主页（DDNet 无密码），皮肤、在线状态、总分/排名/通关、好友（手动加 + 常一起玩伙伴），好友上线弹提醒；查别人不覆盖自己的绑定。
- **设置**：账号、提醒开关（好友/空位/更新）、刷新间隔、当前线路、清缓存、检查更新、开源声明。
- **更新推送**：打开 app 和后台定时查版本清单，有新版弹通知，点开一键下载安装；同一新版只推一次。
- **网络兼容**：国内外都尽量能用——服务器列表四条官方 master 线路测速选快自动切换，分数官方不通切 ddstats 备用源，三家皮肤库各拉各的，断网显示旧数据标时间不白屏。

截图：（待补，装上 app 后截服务器页/皮肤页/主页放这里）

## 数据来源

- DDNet 官方服务器列表 `master1~4.ddnet.org/ddnet/15/servers.json`（`location: "as:cn"` 为中国服）
- DDNet 官方玩家分数 `ddnet.org/players/?json2=<昵称>`，备用源 `ddstats.tw/player/json`
- 皮肤目录 `skins.ddnet.org/skin/`、`skins.ddnet.org/skin/community/`、`skins.ddstats.tw/`
- 皮肤图片版权归原作者；DDNet 名称与图标归 DDNet 项目（桌面图标目前临时借用官方图标）。

## 构建

需要：JDK 17、Android build-tools 34 + platform 34、[bun](https://bun.sh)。不用 Gradle。

```bash
cd web && bun install && cd ..
./build-apk.sh
```

产物在 `~/workspace/your_files/TeeVid-<版本>.apk`（可用环境变量 `OUT_APK` 改路径）。
工具链路径在脚本里写的是 `~/workspace/.toolchain`，换机器改 `TC` 变量或把 JDK/SDK 放到对应位置。

签名是自签：首次构建自动生成 `signing.keystore` 和 `.keystore-pass`（都已 gitignore，**务必备份，丢了新版就不能覆盖安装，只能卸载重装**）。
已有 keystore 时用环境变量 `DDNETCN_KEYSTORE_PASS` 或 `.keystore-pass` 文件提供密码，密码不要提交进仓库。

## 发版与更新清单

版本号唯一来源：`web/src/update-config.json`（`currentVersionCode` / `currentVersionName`）。
更新清单托管在 GitHub 仓库的 `release/manifest.json`，APK 放 GitHub Releases；
在 `update-config.json` 填上 `githubRepo`（如 `https://github.com/lasu76603-crypto/tee-vid`）即生效。
GitHub 国内可能慢，`manifestUrls` 可填备用镜像清单地址，app 会轮着试。

发新版：

```bash
# 1. 改 update-config.json 版本号（code 递增）
# 2. 一条命令打包 + 生成清单
./release.sh "更新说明"
# 3. 提交推送并打标签
git add -A && git commit -m "<版本>" && git tag v<版本> && git push origin main --tags
# 4. 在 GitHub Releases 新建 v<版本>，上传打好的 APK（文件名别改）
```

## 第一次推到 GitHub

在 GitHub 建一个空仓库（不要勾 README），然后：

```bash
git remote add origin https://github.com/用户名/仓库名.git
git push -u origin master
```

再把仓库地址填进 `web/src/update-config.json` 的 `githubRepo`，提交推送，并按上面发版流程发一个 Release，更新推送就通了。

## 许可

代码 MIT，见 [LICENSE](LICENSE)。DDNet 名称/图标、皮肤图片不在许可范围内，归原权利方。

## 交接文档

继续开发先看 [AGENTS.md](AGENTS.md)：架构、数据源、构建发版、已知限制都在那。
