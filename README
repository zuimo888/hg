# HGhub 插件订阅合集

一个可直接当「订阅」用的插件列表：`manifest.json` + 三个单文件插件。

```
manifest.json     插件列表（订阅入口）
xvideos.js        XVideos 数据源（HPP 1.0）
acfun.js          AcFun 数据源（HPP 1.0）
tianmei.js        国内传媒合集 数据源（HPP 1.0，17 个传媒分区）
```

## 怎么用

1. 打开 HGhub → 插件中心 → 导入与订阅。
2. 二选一：
   - 选本地 `manifest.json` 批量导入（相对路径按列表所在目录解析，三个 js 必须和它放一起）；
   - 或者把本目录放到任意 HTTPS 静态托管上，用列表的 URL 导入，之后就能一键刷新订阅。
3. 勾选要装的插件，确认导入，状态应为「已就绪」。
4. `xvideos.hpp` 与 `tianmei.hpp` 都声明了 `mature: true`，需要在设置里开启成人内容后才会显示。

## 列表约束（已满足）

- 条目数 3 ≤ 500（`manifest.json` ≤ 1MiB，三个插件分别 29,321 / 19,265 / 15,332 字节 ≤ 2MiB）。
- 每条 `id` / `name` / `version` 与对应插件文件里的 `meta` 完全一致。
- `url` 为相对路径，解析基准是 `manifest.json` 自身所在目录。

## 三个插件各自的能力

| 插件 | 入口 | 播放 |
| --- | --- | --- |
| `xvideos.hpp` | 首页推荐、分类（38 个中文分类 + 一个「最佳影片」大分类，内含 12 个月份子分类，可翻 112 页）、搜索、链接识别 | HLS（含 1080p 变体）+ MP4 240p/360p，带 `expiresAt` |
| `acfun.hpp` | 综合榜 + 分区榜、11 个分区、搜索、链接识别 | HLS 1080p60 → 360p，支持分P |
| `tianmei.hpp` | 17 个传媒分区（顶层平铺）、搜索、链接识别 | HLS（MacCMS `player_aaaa` 直出 m3u8） |

详细的接口实测、验证矩阵与已知限制见各自目录下的 `VERIFY.md`：

- `../xvideos-hpp/VERIFY.md`
- `../acfun-hpp/VERIFY.md`
- `../tianmei-hpp/VERIFY.md`

## 未验证项（照实说）

- 真实 HGhub 宿主（0.0.4 构建）内的导入与起播：本机没有可用构建，未验证。
- Windows / Android 设备原生解码与手势：本环境无设备，未验证。
- 已验证的是：模拟宿主下 29 项（xvideos）+ 18 项（acfun）+ 13 项（tianmei）检查全通过，且全部请求打真实上游。

## 变更记录

- 2026-11-29：移出「51吃瓜」（`cg51.hpp`）。原因是该站封面由主题用 AES 加密（`pic.ksfwni.cn` 返回 `octet-stream`，首字节 `4F E8 97 A4`，密钥取自页面 `data-key`，插件侧取不到），且播放走 AES-128 加密 HLS，在部分播放路径上无法正常起播，属于上游限制而非插件可修问题。插件目录 `../cg51-hpp/` 保留备查，不再纳入订阅。
