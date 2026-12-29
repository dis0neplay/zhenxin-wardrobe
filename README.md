# 甄心甄意·衣柜 2.5.0-ext.6

SillyTavern 原生扩展。支持多衣柜、单品画廊、搭配、整套拆分、AI 视觉工坊、世界书和穿戴记忆。原生版可独立运行，另提供酒馆助手脚本。两种前端只启用一种。

[下载前端和酒馆助手脚本](https://github.com/dis0neplay/zhenxin-wardrobe/releases/latest) · [服务端安装与旧库升级](https://github.com/dis0neplay/zhenxin-wardrobe-server#readme) · [下载服务端](https://github.com/dis0neplay/zhenxin-wardrobe-server/releases/latest)

> **旧版用户请先保留原文件夹。** 服务端 1.0.4 及更早版本可能把全部服饰和图片保存在 `plugins/zhenxin-wardrobe/data/`。先导出含图片的全衣柜 ZIP，停服后完整备份旧插件和酒馆账号目录。请勿先卸载后端或先删文件夹。只有设置里的件数，无法还原衣服和图片。

## 安装和更新

### 原生扩展

在酒馆的「扩展 → 安装扩展」里粘贴下面的地址，安装完成后刷新页面。以后可在酒馆扩展管理中更新。

```text
https://github.com/dis0neplay/zhenxin-wardrobe
```

手动安装可从 Releases 下载 `zhenxin-wardrobe-ext-2.5.0-ext.6.zip`，解压到 `data/<账号目录>/extensions/zhenxin-wardrobe/`。若使用 GitHub 的 Download ZIP，将解压后的目录改名为 `zhenxin-wardrobe`。确认 `manifest.json` 和 `index.js` 直接位于该目录，避免多套一层。

原来手动装过的用户可继续在原位置更新前端程序文件。若要改用 Git，请先导出备份，把原前端目录完整移到酒馆目录外保留，再通过酒馆安装。检查账号扩展、全局扩展和酒馆助手，避免重复加载。保持同一账号、浏览器配置和访问地址，以便读取原浏览器库。

### 酒馆助手

在酒馆助手脚本管理中导入 Release 的 `zhenxin-wardrobe-tavernhelper-2.5.0-ext.6.json`。使用源码编辑器时可改用同版本 `.js` 正文。请先停用旧脚本或同功能的原生扩展。

### 服务端与旧库存

无后端时使用当前浏览器的 IndexedDB。清理网站数据、换浏览器或换网址可能导致原库存不可见。跨设备同步请安装[配套服务端 1.0.5](https://github.com/dis0neplay/zhenxin-wardrobe-server)。服务端安装在酒馆的 `plugins/` 下，不能填入前端安装框。

1. 已有手动安装的后端时，先按服务端说明从新包外部运行 `upgrade.cjs` 的 `--check`，核对后停服备份并执行 `--stopped`。避免并排安装两个后端。
2. 重启后核对「设置 → 关于」里的存储位置、已建衣柜、件数和原图。1.0.5 在启动时从识别到的旧目录复制并逐文件校验，原件保留。单用户默认使用 `data/default-user/zhenxin-wardrobe/single/`。多用户按账号分开，旧公共库需管理员先核对归属。
3. 两处都有数据时，当前库存保留，旧副本列为候选。在「历史库存恢复」扫描、预览差异，确认后只追加到新衣柜。核对无误后再导出一份带图 ZIP 并单独保存。旧后端仅支持预览，请先升级后端再追加。

## 更新后只剩几件衣服怎么办

- 若仍有页面显示完整衣柜，请保留该页面，先导出带图 ZIP。暂停反复保存、清理和覆盖设置。检查原浏览器配置及协议、域名、端口，确认同一账号。
- 在「设置 → 关于 → 历史库存恢复」查看原存储方式、迁移时间和数量。旧指针未记录的字段会缺失。手动扫描会查当前账号可读取的库存、旧设置和备份、服务端快照与历史分片。浏览器只可查当前来源。冲突救援稿请回到原标签页查看。
- 如有本人的设置 JSON、旧版 v1 文件、服务端快照或分片，可选择本地 JSON 进行核对。普通衣柜导出包走「导入 / 导出」。存在无效或重复编号时请核对跳过项，并确认仅恢复有效部分。历史恢复保留原设置、分组及穿戴记录。图片引用需要原图文件。
- 已误删后端目录时，先检查回收站、宿主机快照、升级工具备份和既有导出包。完整旧库先恢复到单独位置，按[旧库副本导入说明](https://github.com/dis0neplay/zhenxin-wardrobe-server#从本人的旧库副本恢复)放入账号导入目录。请勿拿旧设置覆盖现用设置。只有数字指针且没有任何明细副本时，无法从数量重建库存。

## 署名

核心衣柜逻辑与界面源自 qingfeifeiya 的[甄心甄意 V2.5.0](https://github.com/qingfeifeiya/Tavern-zhenxinzhenyi)。本版本增加原生扩展适配、IndexedDB 分片、本地服务端存储与历史库存恢复等功能。
