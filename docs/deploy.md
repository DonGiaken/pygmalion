# 部署到服务器

> 目标：**不依赖你家里那台 Mac**，服务跑在服务器上，手机随时能开。
>
> 零运行时依赖，镜像就是「官方 node + 源码」，没有构建步骤。

---

## 需要什么

| 项 | 要求 |
|---|---|
| 服务器 | 1 核 1G 足够（不跑模型，只转发 DeepSeek API） |
| 系统 | 任意 Linux（有 Docker 就行） |
| 域名 | 强烈建议有。没有的话见最后「没有域名」 |
| DeepSeek key | 手机和服务器都要能出网 |

---

## 一、准备数据

数据在 `data/`（人格、记忆、聊天记录）。**先把它从 Mac 拷到服务器**：

```bash
# 在 Mac 上
tar czf pygmalion-data.tgz -C /Users/chenjiaqing/work/agent/pygmalion data

# 传到服务器
scp pygmalion-data.tgz you@your-server:~/
```

> 不拷也行，会从空白人格开始 —— 但那 109 条对话和 4 条事实就没了。

---

## 二、放代码

```bash
# 服务器上
git clone <你的仓库> /opt/pygmalion && cd /opt/pygmalion
tar xzf ~/pygmalion-data.tgz      # 解出 data/
```

没有仓库的话，直接从 Mac 传：

```bash
rsync -av --exclude node_modules --exclude data \
  /Users/chenjiaqing/work/agent/pygmalion/ you@your-server:/opt/pygmalion/
```

---

## 三、配置

```bash
cd /opt/pygmalion
cp .env.example .env
```

编辑 `.env`，至少要这几项：

```bash
LLM_BASE_URL=https://api.deepseek.com/v1
LLM_API_KEY=sk-...
LLM_MODEL=deepseek-chat

# ★ 必填。没有它，任何知道域名的人都能读你的全部聊天记录
PYGMALION_TOKEN=<用 openssl rand -hex 16 生成>
```

生成令牌：

```bash
openssl rand -hex 16
```

---

## 四、起服务

```bash
docker compose up -d
docker compose logs -f          # 看日志
curl http://127.0.0.1:8791/healthz
```

看到 `{"ok":true,...}` 就成了。

> compose 只把端口绑在 `127.0.0.1:8791`，公网直连打不到 —— 必须由 Caddy 在前面加 TLS。

---

## 五、HTTPS（必须做）

令牌走明文 HTTP 等于把钥匙贴在门上。

```bash
# 装 Caddy
sudo apt install -y caddy     # Debian/Ubuntu；其他系统见 caddyserver.com

# 改域名
sed -i 's/chat.example.com/你的域名/' deploy/Caddyfile

# 起
sudo cp deploy/Caddyfile /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

DNS 把域名 A 记录指到服务器 IP，Caddy 会自动申请证书。

然后手机打开：

```
https://你的域名/?t=<PYGMALION_TOKEN>
```

打开一次就种下 cookie，之后直接访问域名即可。

---

## 六、备份

数据全在一个目录里，备份就是打包它：

```bash
# 聊天记录是 SQLite，热备要用 .backup，不能直接 cp
docker compose exec pygmalion node -e "
  const {DatabaseSync}=require('node:sqlite');
  new DatabaseSync('/data/chatlogs/chat.sqlite3').exec(\"VACUUM INTO '/data/backup.sqlite3'\");
"

tar czf ~/pygmalion-$(date +%F).tgz -C /opt/pygmalion data
```

建议加个 cron，每天一次。

---

## 没有域名怎么办

两个选择：

1. **Cloudflare 命名隧道**（比临时的 trycloudflare 稳）
   需要 Cloudflare 账号 + 一个域名托管在里面。建好隧道后地址固定，重启不变。
   ```bash
   cloudflared tunnel create pygmalion
   cloudflared tunnel route dns pygmalion chat.你的域名
   cloudflared tunnel run --url http://127.0.0.1:8791 pygmalion
   ```

2. **直接用 IP + 端口**（不推荐）
   令牌会在网络上明文传输。只在临时试用、且你确定没有别人能嗅探时用。

---

## 排障

| 现象 | 检查 |
|---|---|
| 页面 401 | 地址后面加 `/?t=<令牌>` |
| 页面能开但没回复 | `docker compose logs`，现在失败会打日志也会显示在界面上 |
| 发消息按钮灰着 | 她在回上一条时按钮会禁用；超过 30 秒还灰着说明卡住了，看日志 |
| 数据没了 | 检查 `data/` 有没有挂进去（`docker compose exec pygmalion ls /data`） |
