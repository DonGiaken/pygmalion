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

> 模型名以 [官方文档](https://api-docs.deepseek.com/zh-cn/) 为准：
> `deepseek-flash`（快、便宜，对话够用）或 `deepseek-v4-pro`（更强、更贵）。
> V4 系默认开思考模式，本服务默认关掉（`LLM_THINKING=off`）——
> 实测回复一个"好"字要花 28 个 reasoning token，对聊天是纯负担。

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
LLM_BASE_URL=https://api.deepseek.com
LLM_API_KEY=sk-...
LLM_MODEL=deepseek-flash

# ★ 必填：访问这个服务要登录
PYGMALION_USER=chen
PYGMALION_PASSWORD=换成你自己的密码
```

**没有认证会拒绝启动**——任何知道地址的人都能读你的全部聊天记录、花你的 API 额度。

### 认证是怎么工作的

```
浏览器 → 登录页（用户名 + 密码）
       → POST /api/login
       → 服务端校验 → 签发 30 天会话令牌
       → 写进 HttpOnly cookie（JS 读不到）
       → 之后每次请求自动带上
```

会话存在 `data/auth/sessions.json`，**重启服务不掉线**。

| 配置 | 行为 |
|---|---|
| `PYGMALION_USER` + `PYGMALION_PASSWORD` | 登录页，用户名密码换会话（推荐） |
| `PYGMALION_TOKEN` | 静态令牌，`/?t=xxx` 直接进（给脚本用） |
| 都不配 + 绑 127.0.0.1 | 不认证（本地开发） |
| 都不配 + 对外绑定 | **拒绝启动** |

安全细节：
- 密码比较用 `timingSafeEqual`，不会被时序攻击推出前缀
- 登录失败限速：每 IP 10 次 / 10 分钟，超了即使密码对也不发令牌
- 会话令牌 32 字节随机，只在签发时出现一次

改密码：改 `.env` → `docker compose up -d --force-recreate`。
**已签发的会话不会自动失效**，要立刻踢掉所有人就删 `data/auth/sessions.json`。

---

## 四、起服务

```bash
docker compose up -d
docker compose logs -f          # 看日志
curl http://127.0.0.1:8791/healthz
```

看到 `{"ok":true,...}` 就成了。

> compose 只把端口绑在 `127.0.0.1:8791`，公网直连打不到 —— 由下面的 nginx 对外提供 HTTPS。

---

## 五、nginx 反代到子域名（必须做）

令牌走明文 HTTP 等于把钥匙贴在门上。用 nginx 把 `pygmalion.你的域名.com`
转到容器端口 `8791`，证书交给 certbot。

先装：

```bash
sudo apt install -y nginx certbot python3-certbot-nginx
```

写配置 `/etc/nginx/conf.d/pygmalion.conf`：

```nginx
upstream pygmalion_app {
    server 127.0.0.1:8791;
    keepalive 16;
}

# 80：只用来签证书和跳转
server {
    listen      80;
    listen      [::]:80;
    server_name pygmalion.你的域名.com;

    location /.well-known/acme-challenge/ {
        root /var/www/certbot;
    }

    location / {
        return 301 https://$host$request_uri;
    }
}

# 443：真正的入口
server {
    # http2 写在 listen 上：Ubuntu 自带的是 nginx 1.18/1.24，
    # 不认识 1.25+ 才有的 `http2 on;`（实测会 [emerg] unknown directive）
    listen      443 ssl http2;
    listen      [::]:443 ssl http2;
    server_name pygmalion.你的域名.com;

    ssl_certificate     /etc/letsencrypt/live/pygmalion.你的域名.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/pygmalion.你的域名.com/privkey.pem;

    # 聊天内容不经过任何中间层缓存
    add_header Cache-Control "no-store" always;
    add_header X-Content-Type-Options "nosniff" always;
    add_header Referrer-Policy "no-referrer" always;

    client_max_body_size 1m;

    location / {
        proxy_pass http://pygmalion_app;
        proxy_http_version 1.1;

        # 连接复用 —— 前端每秒轮询一次，不复用会堆出一地 TIME_WAIT
        proxy_set_header Connection "";

        proxy_set_header Host              $host;
        proxy_set_header X-Real-IP         $remote_addr;
        proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        # ★ 关键。前端是 1 秒轮询，nginx 默认会把响应攒着一起发，
        #   表现就是"她明明回了，界面要等好几秒才出现"。
        proxy_buffering         off;
        proxy_request_buffering off;

        proxy_connect_timeout 5s;
        proxy_send_timeout    60s;
        proxy_read_timeout    60s;
    }

    location = /healthz {
        access_log off;
        proxy_pass http://pygmalion_app;
    }
}
```

检查并生效：

```bash
sudo nginx -t && sudo systemctl reload nginx
```

签证书（DNS 的 A 记录要先指到服务器 IP）：

```bash
sudo certbot --nginx -d pygmalion.你的域名.com
```

> 如果以后把 SSE / WebSocket 加回来，`location /` 里再补：
> `proxy_set_header Upgrade $http_upgrade;`
> `proxy_set_header Connection "upgrade";`
> `proxy_read_timeout 3600s;`
> 现在不需要 —— 传输已经改成轮询，普通 HTTP 请求就够。

然后手机打开 `https://pygmalion.你的域名.com/`，会看到登录页。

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
| 一直跳登录页 | 用户名密码不对；`docker compose logs` 看有没有报限速 |
| 登录后立刻又掉 | cookie 没存住 —— 检查 nginx 的 server_name 和访问的域名是否一致 |
| 想强制所有人重新登录 | 删 `data/auth/sessions.json` 后重启 |
| 页面能开但没回复 | `docker compose logs`，现在失败会打日志也会显示在界面上 |
| 发消息按钮灰着 | 她在回上一条时按钮会禁用；超过 30 秒还灰着说明卡住了，看日志 |
| 数据没了 | 检查 `data/` 有没有挂进去（`docker compose exec pygmalion ls /data`） |
