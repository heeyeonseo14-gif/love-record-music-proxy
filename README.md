# LOVE RECORD 音乐代理（一次性部署）

这是一个仅转发 GD Studio 音乐搜索与播放地址请求的 Vercel Node.js Function。它不接受任意目标 URL，也不读取 LOVE RECORD 的聊天、联系人、备份或 AI API Key。

## 为什么需要它

GD Studio 当前公开客户端实现使用服务器时间签名，并在上游请求中携带官网 `Origin`、`Referer`、`X-Requested-With` 等请求头。浏览器前端不能任意设置 `Origin`，因此签名和上游请求必须由服务器端执行。参考 GD Studio 当前社区客户端实现及 Vercel Node.js Functions 官方文档。

## 一次性部署（只需要做一次）

### 方式 A：单独建一个音乐代理仓库（最简单）

1. 在 GitHub 新建一个空仓库，例如 `love-record-music-proxy`。
2. 把本目录里的 `api/` 文件夹、`package.json` 上传到该仓库根目录（README 可以一起上传）。
3. 在 Vercel 选择 **Add New → Project**，导入这个代理仓库。
4. Framework Preset 选择 **Other**，Root Directory 留空，Build Command 留空，直接 Deploy。
5. 部署完成后，复制 Vercel 项目域名，例如 `https://your-project.vercel.app`。

### 方式 B：放在现有 LOVE RECORD 仓库中

1. 将 `music-proxy/` 文件夹完整提交到现有 LOVE RECORD GitHub 仓库。
2. 在 Vercel 导入该仓库。
3. Root Directory 选择 `loverecord-main/music-proxy`（如果 Git 仓库根目录本身就是 LR 源码目录，则选择 `music-proxy`）。
4. Framework Preset 选择 **Other**，Build Command 留空，Deploy。

## 在 LOVE RECORD 中连接

1. 打开 LOVE RECORD → MUSIC。
2. 点击搜索框下方的 **音乐服务连接**。
3. 粘贴 Vercel 项目域名（无需自行添加 `/api/music`）。
4. 点击 **测试并保存**。成功后，地址保存在当前浏览器本地。
5. 搜索歌曲时选择网易云、JOOX 或哔哩哔哩；聚合搜索会按顺序查询这三个来源。

代理健康检查地址为：`https://your-project.vercel.app/api/music?action=health`，应返回 `ok: true`。

## 实现范围与限制

- 只允许 `search`、`url` 两种动作，以及 `netease`、`joox`、`bilibili` 三种来源。
- 不接受任意上游 URL，不是通用开放代理。
- 服务端按 GD Studio 当前公开客户端实现请求 `/time`、生成 MD5 时间签名，并发送对应官网请求头。
- 搜索结果的 `url_id` 是取播放地址时优先使用的编号；普通 `id` 保留用于歌曲识别。
- 提供短时缓存和每 IP 五分钟请求数限制，以降低上游压力。
- 代理地址保存在浏览器 localStorage。换浏览器/设备时，需要在该设备上连接一次。
- GD Studio 上游可用性、歌曲授权、音源期限和接口规则由第三方控制；代理不能保证每首歌永久可播放。
- Vercel 账户资格、地区可用性和计划额度以部署时平台实际显示为准。

## 本地检查

`node --check api/music.js` 可检查函数语法。Vercel 的 Node.js Runtime 会将根目录 `api/` 中的函数部署为服务端 Function。
