#!/usr/bin/env bash
#
# 端到端冒烟测试。不需要 API key —— 用 scripts/mock-llm.mjs 冒充接口。
#
# 用法：bash scripts/smoke-test.sh
#
# ★ 测试模式：src/paths.ts 会把数据根**强制**指向系统临时目录。
#   所以整个测试在物理上碰不到 data/ 里的真实数据 ——
#   不依赖"我记得用测试目录"，那正是之前出事的根本原因。

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

export PYGMALION_TEST=1
TEST_DATA_ROOT="${TMPDIR:-/tmp}/pygmalion-test-data"
# ★ 整根重置：注册表（registry.sqlite3）会跨运行残留"当前像/active 人格"，
#   上一次失败运行留下的状态会污染这一次（实测：回想接口查不到上一轮的图）。
rm -rf "$TEST_DATA_ROOT"
SMOKE_PERSONA="_smoke"
SMOKE_DIR="$TEST_DATA_ROOT/personas/$SMOKE_PERSONA"
MEM="$SMOKE_DIR/memory"
DUMP="/tmp/pygmalion-smoke"
PASS=0
FAIL=0

# ★ 锚定时间。
#   这套测试原来依赖真实时钟：第 4 节断言"久未联系她会先开口"，
#   而 --seed=1 生成的是晨型，半夜跑时精力 <0.25 → "她这个点基本是睡着的"，
#   于是这条永远挂。实测 23:5x 跑必挂、下午跑必过。
#   锚在当天 15:00（本地时区），让她一定醒着；同时"40 小时前"仍安全落在过去。
export PYGMALION_NOW="$(date +%Y-%m-%d)T15:00:00"

# ★ 聊天记录库也必须隔离。
#   否则冒烟测试会往用户真实的 chatlogs/chat.sqlite3 里写测试消息 ——
#   实测污染了 7 条。现在指到测试人格目录下，结束时随目录一起删掉。
export CHATLOG_DB="$TEST_DATA_ROOT/personas/$SMOKE_PERSONA/chatlog.sqlite3"

ok()   { echo "  ✓ $1"; PASS=$((PASS + 1)); }
bad()  { echo "  ✗ $1"; FAIL=$((FAIL + 1)); }
check() { if [ "$2" = "$3" ]; then ok "$1 ($2)"; else bad "$1 — 期望 $3，实际 $2"; fi; }

run_chat() {
  printf "$1" | \
    PYGMALION_PERSONA="$SMOKE_PERSONA" \
    LLM_BASE_URL=http://127.0.0.1:8899/v1 LLM_API_KEY=test LLM_MODEL=mock PYGMALION_DELAY=0 \
    node --experimental-strip-types src/index.ts 2>&1
}

jsonval() { python3 -c "import json;a=json.load(open('$MEM/affect.json'));print($1)"; }

# 记忆现在存在 sqlite（memories.sqlite3）里，不再是 facts.jsonl。
mem_live() { python3 - "$1" <<'EOF'
import sqlite3, sys
db = sqlite3.connect(sys.argv[1] + "/memories.sqlite3")
print(db.execute("SELECT COUNT(*) FROM memories WHERE kind='fact' AND archived_at IS NULL").fetchone()[0])
EOF
}
mem_grep() { python3 - "$1" "$2" <<'EOF'
import sqlite3, sys
db = sqlite3.connect(sys.argv[1] + "/memories.sqlite3")
print(db.execute("SELECT COUNT(*) FROM memories WHERE kind='fact' AND archived_at IS NULL AND text LIKE ?", ("%" + sys.argv[2] + "%",)).fetchone()[0])
EOF
}

# 记下**真实数据目录**的指纹，结束时校验一个字节都没动过。
# 这是整个隔离方案的回归守卫。
REAL_DATA="$ROOT/data"
REAL_DATA_BEFORE="$(cd "$REAL_DATA" 2>/dev/null && find . -type f | sort | xargs shasum 2>/dev/null | shasum | cut -d' ' -f1)"

# 安全阀：测试人格目录必须以 _ 开头。
# 否则下面那句 rm -rf 会把真实记忆删掉。
# 另外测试目录必须在临时根下，绝不能落在 data/ 里。
case "$SMOKE_PERSONA" in
  _*) ;;
  *) echo "拒绝运行：测试人格目录必须以 _ 开头（当前：$SMOKE_PERSONA）"; exit 1 ;;
esac

# 准备隔离的测试人格 —— 自己生成，**不读 virgo 的任何文件**
rm -rf "$SMOKE_DIR" "$DUMP"
mkdir -p "$DUMP"
node --experimental-strip-types src/new-persona.ts "$SMOKE_PERSONA" --seed=1 --force > /dev/null

echo "启动 mock 服务…"
MOCK_DUMP_DIR="$DUMP" node scripts/mock-llm.mjs > /tmp/pygmalion-smoke-mock.log 2>&1 &
MOCK_PID=$!
# ★ 结束时整个测试根都删：注册表/新增的像/备用人格都不能残留，
#   否则会污染下一次冒烟和共用同一测试根的单元测试（实测踩过）。
trap 'kill $MOCK_PID ${WEB_PID:-} 2>/dev/null; rm -rf "$TEST_DATA_ROOT"' EXIT

# ★ 等 mock 真正就绪，不要用固定 sleep。
#   固定 sleep 1.2 在机器忙的时候会等不到 —— 头几轮的抽取请求打空，
#   表现为「抽取到 3 条事实，实际 1 条」这种偶发失败。
for _ in $(seq 1 50); do
  if curl -s -o /dev/null -m 1 "http://127.0.0.1:8899/v1/models" 2>/dev/null; then break; fi
  sleep 0.2
done

echo
echo "── 1. 首次对话：记忆抽取与落盘 ──"
run_chat '你好\n我叫Giaken，养了一只叫团子的猫\n我是做产品的，最近老失眠\n/exit\n' > /dev/null
check "抽取到 3 条事实" "$(mem_live "$MEM")" "3"
check "自我描述已生成" "$([ -s "$MEM/self_narrative.md" ] && echo yes || echo no)" "yes"
EXPECTED_MOOD="$(python3 -c "import json;print(round(json.load(open('$SMOKE_DIR/config.json'))['moodBaseline'],3))")"
check "首次对话不扣情绪（bug 回归）" "$(jsonval "round(a['mood'],3)")" "$EXPECTED_MOOD"

echo
echo "── 2. 跨会话：她记得上一次 ──"
OUT="$(run_chat '在吗\n/memory\n/exit\n')"
echo "$OUT" | grep -q "团子" && ok "记忆被检索到并展示" || bad "记忆没有恢复"
echo "$OUT" | grep -q "记得 3 件事" && ok "启动时加载了 3 条事实" || bad "事实数量不对"

echo
echo "── 3. 人格来自生成器，不是手写 ──"
LATEST="$(ls -t "$DUMP"/*.txt | head -1)"
grep -q "类型标签" "$DUMP"/*.txt && ok "prompt 里有人格块" || bad "缺人格块"
grep -q "你记得的关于他的事" "$DUMP"/*.txt && ok "prompt 里有记忆块" || bad "缺记忆块"
# 回归：事实必须带主语，否则模型会读成她自己的事（实测出现过"我失眠"）
grep -q "他养了一只叫团子的猫" "$DUMP"/*.txt && ok "事实带主语（防止归属错乱）" || bad "事实没有主语前缀"
grep -q "## 当前状态" "$DUMP"/*.txt && ok "prompt 里有状态块" || bad "缺状态块"

echo
echo "── 4. 主动性：久未联系会先开口 ──"
MEM="$MEM" python3 - <<'EOF'
import json, datetime, os
p = os.path.join(os.environ["MEM"], "affect.json")
a = json.load(open(p))
a["lastUserAt"] = (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(hours=40)).isoformat().replace("+00:00", "Z")
a["intimacy"] = 0.5
json.dump(a, open(p, "w"), indent=2)
EOF
OUT="$(run_chat '/exit\n')"
echo "$OUT" | grep -q "她先开口了" && ok "她主动开了口" || bad "没有主动开口"
check "被无视后退缩上升到 0.34" "$(jsonval "round(a['withdrawal'],2)")" "0.34"

echo
echo "── 5. 退缩进程：三次之后不再主动 ──"
for _ in 2 3; do
  MEM="$MEM" python3 - <<'EOF'
import json, datetime, os
p = os.path.join(os.environ["MEM"], "affect.json")
a = json.load(open(p))
a["lastUserAt"] = (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(hours=40)).isoformat().replace("+00:00", "Z")
json.dump(a, open(p, "w"), indent=2)
EOF
  run_chat '/exit\n' > /dev/null
done
check "退缩达到 1.00" "$(jsonval "round(a['withdrawal'],2)")" "1"
OUT="$(run_chat '/exit\n')"
echo "$OUT" | grep -q "她已经退到不再主动" && ok "她不再主动了（正式终结是结果，不是原因）" || bad "仍然在主动"

echo
echo "── 6. 修复期：回来之后缓慢回暖 ──"
MEM="$MEM" python3 - <<'EOF'
import json, os
p = os.path.join(os.environ["MEM"], "affect.json")
a = json.load(open(p))
a["withdrawal"] = 0.68
json.dump(a, open(p, "w"), indent=2)
EOF
run_chat '在吗\n最近怎么样\n我回来了\n/exit\n' > /dev/null
# 每轮 −0.12 是主项，但 applyDecay 也会顺带软化一点，所以是"约"。
# 锚定时间之后衰减确实生效了，精确相等会误报 —— 用区间。
W_NOW="$(jsonval "round(a['withdrawal'],2)")"
if python3 -c "import sys; sys.exit(0 if 0.20 <= $W_NOW <= 0.40 else 1)"; then
  ok "退缩每轮降约 0.12（实测 $W_NOW）"
else
  bad "退缩每轮降约 0.12" "实测 $W_NOW，期望 0.20–0.40"
fi

echo
echo "── 7. 遗忘机制：旧的不重要记忆被归档 ──"
MEM="$MEM" python3 - <<'EOF'
import sqlite3, os, time
p = os.path.join(os.environ["MEM"], "memories.sqlite3")
db = sqlite3.connect(p)
old = time.time() - 400 * 86400
db.execute("UPDATE memories SET updated_at = ?, importance = 0.05 WHERE text LIKE ?", (old, "%团子%"))
db.commit()
db.close()
EOF
run_chat '/exit\n' > /dev/null
check "归档后剩余 2 条" "$(mem_live "$MEM")" "2"
ARCHIVED="$(python3 - "$MEM" <<'EOF'
import sqlite3, sys
db = sqlite3.connect(sys.argv[1] + "/memories.sqlite3")
print(db.execute("SELECT COUNT(*) FROM memories WHERE archived_at IS NOT NULL").fetchone()[0])
EOF
)"
check "已归档（而非删除）" "$ARCHIVED" "1"

echo
echo "── 8. 表达层：模糊控制（概率，不是规则） ──"
if grep -q "## 这一轮" "$DUMP"/*.txt 2>/dev/null; then
  ok "prompt 里有本轮倾向块"
else
  bad "缺本轮倾向块"
fi
if grep -q "条数：" "$DUMP"/*.txt 2>/dev/null; then
  ok "倾向块包含采样出的条数"
else
  bad "倾向块没有具体条数"
fi

DIST="$(node --experimental-strip-types scripts/check-expression.ts 2>&1)"
SUMMARY="$(echo "$DIST" | head -1)"
if echo "$DIST" | grep -q "PASS"; then
  ok "采样分布非常数 — $SUMMARY"
else
  bad "采样退化为常数 — $SUMMARY"
fi

echo
echo "── 9. 网页版（HTTP 轮询 + 忙时队列） ──"
WEB_PORT=8799
# ★ 必须先确认端口空闲。否则新服务起不来（EADDRINUSE），
#   curl 会打到上一次残留的进程上 —— 测试就变成在测别人了。
if lsof -nP -iTCP:"$WEB_PORT" -sTCP:LISTEN > /dev/null 2>&1; then
  echo "  ✗ 端口 $WEB_PORT 被占用（多半是上次测试残留）"
  echo "    清理：lsof -nP -iTCP:$WEB_PORT -sTCP:LISTEN  然后 kill 对应进程"
  exit 1
fi
PYGMALION_PERSONA="$SMOKE_PERSONA" \
  LLM_BASE_URL=http://127.0.0.1:8899/v1 LLM_API_KEY=test LLM_MODEL=mock \
  PYGMALION_PORT=$WEB_PORT PYGMALION_DELAY=0 \
  PYGMALION_TEST_IMAGE_EMBED=1 \
  node --experimental-strip-types src/server.ts > /tmp/pygmalion-smoke-web.log 2>&1 &
WEB_PID=$!
sleep 2

CODE="$(curl -s -o /tmp/pygmalion-smoke-page.html -w '%{http_code}' "http://127.0.0.1:$WEB_PORT/")"
check "GET / 返回 200" "$CODE" "200"
grep -q 'id="name"' /tmp/pygmalion-smoke-page.html && ok "页面渲染正常" || bad "页面内容异常"

curl -sN "http://127.0.0.1:$WEB_PORT/api/stream" > /tmp/pygmalion-smoke-sse.txt 2>/dev/null &
sleep 1

CODE="$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$WEB_PORT/api/send" \
  -H 'Content-Type: application/json' -d '{"text":"我在做一个陪伴型机器人"}')"
check "POST /api/send 立即返回 202" "$CODE" "202"

CODE="$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$WEB_PORT/api/send" \
  -H 'Content-Type: application/json' -d '{"text":""}')"
check "空消息被拒绝" "$CODE" "400"

# ★ 轮询而不是固定 sleep：回复生成 + 打字延迟在机器忙时会超过 4 秒，
#   固定等待会让这条稳定偶发失败（实测约 1/3）。
# ★ SSE 已删除（Cloudflare 隧道会缓冲 event-stream，公网不流），
#   现在消息一律走 /api/since 轮询。这里验证轮询链路。
SINCE_FILE=/tmp/pygmalion-smoke-since.json
for _ in $(seq 1 100); do
  curl -s "http://127.0.0.1:$WEB_PORT/api/since?after=0" -o "$SINCE_FILE" 2>/dev/null
  python3 -c "
import json,sys
d=json.load(open('$SINCE_FILE'))
n=sum(1 for m in d.get('messages',[]) if not m['self'])
sys.exit(0 if n>0 else 1)" 2>/dev/null && break
  sleep 0.25
done
python3 - <<'EOF' && ok "轮询拿到用户消息" || bad "轮询没拿到用户消息"
import json,sys
d=json.load(open('/tmp/pygmalion-smoke-since.json'))
sys.exit(0 if any(not m['self'] for m in d.get('messages',[])) else 1)
EOF

# 她可能选择沉默（基准概率 10%）：沉默时没有她的消息，但用户那条必须在。
# 两种都说明链路通了，不能只认她的消息 —— 否则这条会稳定偶发失败。
python3 - <<'EOF' && ok "轮询链路完整（含她是否回复）" || bad "轮询链路没有内容"
import json,sys
d=json.load(open('/tmp/pygmalion-smoke-since.json'))
ms=d.get('messages',[])
sys.exit(0 if len(ms)>0 else 1)
EOF

# ★ 忙时发送：她还在回上一条时，新消息不能被拒绝（原来是 409"她还在说上一条"），
#   两条连发都必须 202，并且两条都要进聊天记录、轮询能拿到。
CODE_A="$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$WEB_PORT/api/send" \
  -H 'Content-Type: application/json' -d '{"text":"排队测试第一条"}')"
CODE_B="$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$WEB_PORT/api/send" \
  -H 'Content-Type: application/json' -d '{"text":"排队测试第二条"}')"
check "忙时第一条仍被接受" "$CODE_A" "202"
check "忙时第二条仍被接受" "$CODE_B" "202"
for _ in $(seq 1 100); do
  curl -s "http://127.0.0.1:$WEB_PORT/api/since?after=0" -o "$SINCE_FILE" 2>/dev/null
  python3 -c "
import json,sys
d=json.load(open('$SINCE_FILE'))
texts=[m.get('text','') for m in d.get('messages',[])]
sys.exit(0 if '排队测试第一条' in texts and '排队测试第二条' in texts else 1)" 2>/dev/null && break
  sleep 0.25
done
python3 - <<'EOF' && ok "忙时连发的两条都进了记录" || bad "忙时连发的两条没都进记录"
import json,sys
d=json.load(open('/tmp/pygmalion-smoke-since.json'))
texts=[m.get('text','') for m in d.get('messages',[])]
sys.exit(0 if '排队测试第一条' in texts and '排队测试第二条' in texts else 1)
EOF

# ★ 图片消息：文件落盘 + 视觉转述（mock 返回固定描述"一只猫"）。
#   deepseek-flash 原生视觉；这里验证整条链路（202 → 图片入记录 → 文件可访问 → 转述进她上下文）。
PNG_B64="iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
CODE="$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$WEB_PORT/api/send" \
  -H 'Content-Type: application/json' \
  -d "{\"text\":\"\",\"clientId\":\"img-1\",\"image\":{\"dataUrl\":\"data:image/png;base64,$PNG_B64\",\"name\":\"cat.png\"}}")"
check "发图片立即返回 202" "$CODE" "202"

CODE="$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$WEB_PORT/api/send" \
  -H 'Content-Type: application/json' \
  -d '{"text":"","clientId":"img-bad","image":{"dataUrl":"data:text/plain;base64,aGk="}}')"
check "非图片 dataURL 被拒绝" "$CODE" "400"

for _ in $(seq 1 100); do
  curl -s "http://127.0.0.1:$WEB_PORT/api/since?after=0" -o "$SINCE_FILE" 2>/dev/null
  python3 -c "
import json,sys
d=json.load(open('$SINCE_FILE'))
sys.exit(0 if any(m.get('type')=='image' for m in d.get('messages',[])) else 1)" 2>/dev/null && break
  sleep 0.25
done
python3 - <<'EOF' && ok "轮询能拿到图片消息" || bad "轮询没拿到图片消息"
import json,sys
d=json.load(open('/tmp/pygmalion-smoke-since.json'))
sys.exit(0 if any(m.get('type')=='image' for m in d.get('messages',[])) else 1)
EOF

# 图片文件落盘且能访问
IMG="$(python3 -c "
import json
d=json.load(open('/tmp/pygmalion-smoke-since.json'))
for m in d['messages']:
    if m.get('type')=='image': print(m['text']); break
")"
if [ -n "$IMG" ]; then
  CODE="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$WEB_PORT/$IMG")"
  check "图片文件可访问" "$CODE" "200"
else
  bad "图片文件可访问" "没拿到图片路径"
fi

# 视觉转述调用发生了，且转述文字进了她的上下文（她可能选择沉默，不强求回复）
for _ in $(seq 1 100); do
  grep -q "vision" /tmp/pygmalion-smoke-mock.log 2>/dev/null && break
  sleep 0.25
done
grep -q "vision" /tmp/pygmalion-smoke-mock.log && ok "图片转述调用发生了" || bad "图片转述调用没发生"
# ★ 概念提取请求一定发生（vision-concepts 的 system 特征串进 dump）。
#   不再用 chat dump 断言"转述进上下文"：她可能选择沉默（10%），
#   沉默时没有 chat 请求、dump 里自然没有 herView —— 那不该算失败。
for _ in $(seq 1 100); do
  grep -rq "他刚刚在聊天里发给你一张图" "$DUMP" 2>/dev/null && break
  sleep 0.25
done
grep -rq "他刚刚在聊天里发给你一张图" "$DUMP" 2>/dev/null \
  && ok "图像概念提取调用发生了" || bad "图像概念提取调用没发生"

# ★ 图像记忆（docs/feature-image-memory.md）：发图后 memories 表应有
#   kind='image' 主行（caption 带主语）+ kind='image-detail' 概念行；原图不进记忆。
SMOKE_MEM_DB="$TEST_DATA_ROOT/personas/${SMOKE_PERSONA}/memory/memories.sqlite3"
for _ in $(seq 1 100); do
  python3 - "$SMOKE_MEM_DB" <<'PYEOF' 2>/dev/null && break
import sqlite3,sys
db=sqlite3.connect(sys.argv[1])
rows=db.execute("SELECT kind,text FROM memories").fetchall()
images=[r for r in rows if r[0]=="image"]
details=[r for r in rows if r[0]=="image-detail"]
sys.exit(0 if images and details and "一只猫" in images[0][1] and any("猫" in d[1] for d in details) else 1)
PYEOF
  sleep 0.25
done
python3 - "$SMOKE_MEM_DB" <<'PYEOF' && ok "图像记忆落库（主行+概念行）" || bad "图像记忆没落库"
import sqlite3,sys
db=sqlite3.connect(sys.argv[1])
rows=db.execute("SELECT kind,text FROM memories").fetchall()
images=[r for r in rows if r[0]=="image"]
details=[r for r in rows if r[0]=="image-detail"]
sys.exit(0 if images and details and "一只猫" in images[0][1] and any("猫" in d[1] for d in details) else 1)
PYEOF

# ★ 回想接口：按消息 id 找回图像记忆。冒烟环境没有 GEN_*/EMBED_*，
#   只文字回想（无图、无还原度），caption 与存活概念必须回来。
RECALL="$(curl -s -X POST "http://127.0.0.1:$WEB_PORT/api/recall-image" \
  -H 'Content-Type: application/json' -d '{"messageId":"img-1"}')"
echo "$RECALL" | python3 -c "
import json,sys
d=json.load(sys.stdin)
sys.exit(0 if isinstance(d.get('caption'),str) and '猫' in d['caption']
  and isinstance(d.get('details'),list) and len(d['details'])>0 and d.get('image') is None else 1)" \
  && ok "回想接口返回文字记忆" || bad "回想接口异常：$RECALL"

CODE="$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$WEB_PORT/api/recall-image" \
  -H 'Content-Type: application/json' -d '{"messageId":"img-nope"}')"
check "回想不存在的图得到 404" "$CODE" "404"

# ★ 要素级（docs §11）：检测 → 裁剪 → 裁片 embedding → image-element 行 → 图查要素。
#   冒烟图 1×1 PNG + mock 框占满整图 + PYGMALION_TEST_IMAGE_EMBED=1 的确定性伪向量。
for _ in $(seq 1 100); do
  python3 - "$SMOKE_MEM_DB" <<'PYEOF' 2>/dev/null && break
import sqlite3,sys
db=sqlite3.connect(sys.argv[1])
rows=db.execute("SELECT kind,text,meta FROM memories").fetchall()
els=[r for r in rows if r[0]=="image-element"]
sys.exit(0 if els and els[0][1]=="猫" and "box" in (els[0][2] or "") else 1)
PYEOF
  sleep 0.25
done
python3 - "$SMOKE_MEM_DB" <<'PYEOF' && ok "要素行落库（label+box）" || bad "要素行没落库"
import sqlite3,sys
db=sqlite3.connect(sys.argv[1])
rows=db.execute("SELECT kind,text,meta FROM memories").fetchall()
els=[r for r in rows if r[0]=="image-element"]
sys.exit(0 if els and els[0][1]=="猫" and "box" in (els[0][2] or "") else 1)
PYEOF

FIND="$(curl -s -X POST "http://127.0.0.1:$WEB_PORT/api/find-similar" \
  -H 'Content-Type: application/json' -d '{"messageId":"img-1"}')"
echo "$FIND" | python3 -c "
import json,sys
d=json.load(sys.stdin)
ms=d.get('matches') or []
sys.exit(0 if len(ms)>0 and '猫' in (ms[0].get('label') or '') and ms[0].get('sim',0)>=0.9 else 1)" \
  && ok "图查要素命中（同要素、相似度≥0.9）" || bad "图查要素没命中：$FIND"

CODE="$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$WEB_PORT/api/find-similar" \
  -H 'Content-Type: application/json' -d '{"messageId":"img-nope"}')"
check "查不存在的图消息得到 404" "$CODE" "404"

# 状态接口正常
curl -s "http://127.0.0.1:$WEB_PORT/api/state" | grep -q '"state"' && ok "状态接口正常" || bad "状态接口异常"

# 删除记忆（用户纠正她记错的东西）
FACT_ID="$(curl -s "http://127.0.0.1:$WEB_PORT/api/state" | python3 -c "
import json,sys
m = json.load(sys.stdin)['memory']
print(m[0]['id'] if m else '')")"
COUNT_BEFORE="$(curl -s "http://127.0.0.1:$WEB_PORT/api/state" | python3 -c "
import json,sys; print(len(json.load(sys.stdin)['memory']))")"
if [ -n "$FACT_ID" ]; then
  CODE="$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$WEB_PORT/api/forget" \
    -H 'Content-Type: application/json' -d "{\"id\":\"$FACT_ID\"}")"
  check "删除一条记忆" "$CODE" "200"
  LEFT="$(curl -s "http://127.0.0.1:$WEB_PORT/api/state" | python3 -c "
import json,sys; print(len(json.load(sys.stdin)['memory']))")"
  check "删除后少一条" "$LEFT" "$((COUNT_BEFORE - 1))"
  CODE="$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$WEB_PORT/api/forget" \
    -H 'Content-Type: application/json' -d '{"id":"不存在的id"}')"
  check "删除不存在的返回 404" "$CODE" "404"
else
  bad "拿不到事实 id，无法测试删除"
fi

# ★ 像（Avatar）两条要求：
#   1. 同一个像内切换人格 → 记忆不换（连贯）
#   2. 新建像 → 人格和记忆都独立
AVATARS_JSON="$(curl -s "http://127.0.0.1:$WEB_PORT/api/avatars")"
echo "$AVATARS_JSON" | grep -q '"avatars"' && ok "像列表接口正常" || bad "像列表接口正常" "$(echo "$AVATARS_JSON" | head -c 120)"

# 先往默认像里留一条记忆（异步抽取，轮询等它落盘）
curl -s -o /dev/null -X POST "http://127.0.0.1:$WEB_PORT/api/send" \
  -H 'Content-Type: application/json' -d '{"text":"我叫Giaken，养了一只叫团子的猫"}'
for _ in $(seq 1 60); do
  curl -s "http://127.0.0.1:$WEB_PORT/api/state" | grep -q "团子" && break
  sleep 0.25
done
curl -s "http://127.0.0.1:$WEB_PORT/api/state" | grep -q "团子" && ok "默认像里有记忆（团子）" || bad "默认像里有记忆" "state 里没有团子"

# 要求 2：新增像 —— 运行进程必须真切换过去，记忆是全新的（没有旧像的团子）
CREATE_JSON="$(curl -s -X POST "http://127.0.0.1:$WEB_PORT/api/avatars/create" \
  -H 'Content-Type: application/json' -d '{"name":"测试像"}')"
echo "$CREATE_JSON" | grep -q '"ok":true' && ok "新增像返回 ok" || bad "新增像返回 ok" "$(echo "$CREATE_JSON" | head -c 120)"
NEW_AVATAR_ID="$(echo "$CREATE_JSON" | python3 -c "import json,sys;print(json.load(sys.stdin).get('avatarId',''))")"
for _ in $(seq 1 60); do
  ST="$(curl -s "http://127.0.0.1:$WEB_PORT/api/state")"
  echo "$ST" | grep -q "团子" || break
  sleep 0.25
done
echo "$ST" | grep -q "团子" && bad "新像记忆独立（旧像的团子不该在）" "state 里有团子" || ok "新像记忆独立（旧像的团子不在）"

# 切回默认像：旧像的记忆必须还在（两个像互不污染）
CODE="$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$WEB_PORT/api/avatars/switch" \
  -H 'Content-Type: application/json' -d "{\"avatarId\":\"$SMOKE_PERSONA\",\"personaId\":\"$SMOKE_PERSONA\"}")"
check "切回默认像返回 200" "$CODE" "200"
for _ in $(seq 1 60); do
  curl -s "http://127.0.0.1:$WEB_PORT/api/state" | grep -q "团子" && break
  sleep 0.25
done
curl -s "http://127.0.0.1:$WEB_PORT/api/state" | grep -q "团子" && ok "切回后旧像记忆还在（像间独立）" || bad "切回后旧像记忆还在" "state 里没有团子"

# 要求 1：同一个像内切换人格 —— 记忆必须连贯
ALT_PERSONA="_smoke_alt"
ALT_DIR="$TEST_DATA_ROOT/personas/$ALT_PERSONA"
rm -rf "$ALT_DIR"
node --experimental-strip-types src/new-persona.ts "$ALT_PERSONA" --seed=9 --force > /dev/null 2>&1
CODE="$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$WEB_PORT/api/avatars/add-persona" \
  -H 'Content-Type: application/json' -d "{\"personaId\":\"$ALT_PERSONA\"}")"
check "把备用人格挂进默认像" "$CODE" "200"

CODE="$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$WEB_PORT/api/avatars/switch" \
  -H 'Content-Type: application/json' -d "{\"personaId\":\"$ALT_PERSONA\"}")"
check "像内切换人格返回 200" "$CODE" "200"
for _ in $(seq 1 60); do
  curl -s "http://127.0.0.1:$WEB_PORT/api/avatars" | grep -q "\"personaId\":\"$ALT_PERSONA\"" && break
  sleep 0.25
done
curl -s "http://127.0.0.1:$WEB_PORT/api/state" | grep -q "团子" && ok "换人格后记忆连贯（团子还在）" || bad "换人格后记忆连贯" "state 里没有团子"

# 换人格后她还能正常跑
CODE="$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$WEB_PORT/api/send" \
  -H 'Content-Type: application/json' -d '{"text":"在吗"}')"
check "换人格后发消息仍 202" "$CODE" "202"

# 人设面板的「本像内新增人格」：生成 + 切换，记忆仍连贯
CREATE_P_JSON="$(curl -s -X POST "http://127.0.0.1:$WEB_PORT/api/personas/create" \
  -H 'Content-Type: application/json' -d '{"name":"新人格"}')"
echo "$CREATE_P_JSON" | grep -q '"ok":true' && ok "本像内新增人格返回 ok" || bad "本像内新增人格返回 ok" "$(echo "$CREATE_P_JSON" | head -c 120)"
NEW_P_ID="$(echo "$CREATE_P_JSON" | python3 -c "import json,sys;print(json.load(sys.stdin).get('persona',{}).get('id',''))")"
for _ in $(seq 1 60); do
  curl -s "http://127.0.0.1:$WEB_PORT/api/avatars" | grep -q "\"personaId\":\"$NEW_P_ID\"" && break
  sleep 0.25
done
curl -s "http://127.0.0.1:$WEB_PORT/api/state" | grep -q "团子" && ok "新增人格后记忆连贯（团子还在）" || bad "新增人格后记忆连贯" "state 里没有团子"
curl -s "http://127.0.0.1:$WEB_PORT/api/personas" | grep -q '"typeLabel"' && ok "人格列表带设定摘要（typeLabel）" || bad "人格列表带设定摘要" "没有 typeLabel"

# 自定义人设：自己选设定（名字/标签/作息/性格分/情绪基线）
CUSTOM_JSON="$(curl -s -X POST "http://127.0.0.1:$WEB_PORT/api/personas/custom" \
  -H 'Content-Type: application/json' \
  -d '{"name":"自定义","typeLabel":"理智型","chronotype":"night","traits":{"extraversion":20,"openness":50,"agreeableness":30,"conscientiousness":90},"moodBaseline":0.2}')"
echo "$CUSTOM_JSON" | grep -q '"ok":true' && ok "自定义人设返回 ok" || bad "自定义人设返回 ok" "$(echo "$CUSTOM_JSON" | head -c 120)"
echo "$CUSTOM_JSON" | grep -q '"extraversion":20' && ok "自定义的性格分生效" || bad "自定义的性格分生效" "$(echo "$CUSTOM_JSON" | head -c 200)"
echo "$CUSTOM_JSON" | grep -q '"chronotype":"夜型"' && ok "自定义的作息生效" || bad "自定义的作息生效" "$(echo "$CUSTOM_JSON" | head -c 200)"
CUSTOM_ID="$(echo "$CUSTOM_JSON" | python3 -c "import json,sys;print(json.load(sys.stdin).get('persona',{}).get('id',''))")"
curl -s "http://127.0.0.1:$WEB_PORT/api/state" | grep -q "团子" && ok "自定义人格后记忆连贯（团子还在）" || bad "自定义人格后记忆连贯" "state 里没有团子"

# 改现有人格的设定
UPDATE_JSON="$(curl -s -X POST "http://127.0.0.1:$WEB_PORT/api/personas/update" \
  -H 'Content-Type: application/json' \
  -d "{\"id\":\"$CUSTOM_ID\",\"name\":\"自定义2\",\"chronotype\":\"morning\"}")"
echo "$UPDATE_JSON" | grep -q '"displayName":"自定义2"' && ok "改设定生效（改名）" || bad "改设定生效（改名）" "$(echo "$UPDATE_JSON" | head -c 200)"
echo "$UPDATE_JSON" | grep -q '"chronotype":"晨型"' && ok "改设定生效（作息）" || bad "改设定生效（作息）" "$(echo "$UPDATE_JSON" | head -c 200)"

# MBTI 与大五联动：字母 → 典型分；两者不可能打架
MBTI_JSON="$(curl -s -X POST "http://127.0.0.1:$WEB_PORT/api/personas/custom" \
  -H 'Content-Type: application/json' -d '{"name":"MBTI型","mbti":"ENFJ"}')"
echo "$MBTI_JSON" | grep -q '"typeLabel":"ENFJ"' && ok "MBTI 字母成为类型标签" || bad "MBTI 字母成为类型标签" "$(echo "$MBTI_JSON" | head -c 200)"
echo "$MBTI_JSON" | grep -q '"extraversion":67' && ok "E → 外向典型分 67" || bad "E → 外向典型分 67" "$(echo "$MBTI_JSON" | head -c 200)"
CODE="$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$WEB_PORT/api/personas/custom" \
  -H 'Content-Type: application/json' -d '{"name":"坏字母","mbti":"EEEE"}')"
check "维度错位的四字母被拒绝" "$CODE" "400"
rm -rf "$ALT_DIR"

kill $WEB_PID 2>/dev/null
wait $WEB_PID 2>/dev/null


echo
echo "── 10. 新建人格可直接运行（回归守卫）──"
# 回归：loadBehavior 曾在缺 behavior.json 时抛 ENOENT，
# 而 new-persona 不创建该文件 —— 等于每个新生人格一启动就崩。
NEW_PERSONA="_smoke_new"
NEW_DIR="$TEST_DATA_ROOT/personas/$NEW_PERSONA"
rm -rf "$NEW_DIR"
node --experimental-strip-types src/new-persona.ts "$NEW_PERSONA" --seed=7 --force > /dev/null 2>&1
if [ -f "$NEW_DIR/config.json" ]; then ok "新人格生成成功"; else bad "新人格没生成"; fi
NEW_OUT="$(printf '你好\n/exit\n' | \
  PYGMALION_PERSONA="$NEW_PERSONA" \
  LLM_BASE_URL=http://127.0.0.1:8899/v1 LLM_API_KEY=test LLM_MODEL=mock PYGMALION_DELAY=0 \
  node --experimental-strip-types src/index.ts 2>&1)"
echo "$NEW_OUT" | grep -q "致命错误" && bad "新生人格启动即崩" || ok "新生人格能启动"
echo "$NEW_OUT" | grep -q "已保存" && ok "新生人格能落盘" || bad "新生人格没有落盘"

echo
echo "── 11. 人格之间记忆互不污染 ──"
# 往 A 里记一件事，B 里不能出现
printf '我叫Giaken，养了一只叫团子的猫\n/exit\n' | \
  PYGMALION_PERSONA="$SMOKE_PERSONA" \
  LLM_BASE_URL=http://127.0.0.1:8899/v1 LLM_API_KEY=test LLM_MODEL=mock PYGMALION_DELAY=0 \
  node --experimental-strip-types src/index.ts > /dev/null 2>&1
A_HAS="$(mem_grep "$MEM" 团子)"; A_HAS="${A_HAS:-0}"
B_HAS="$(mem_grep "$NEW_DIR/memory" 团子)"; B_HAS="${B_HAS:-0}"
check "A 人格记住了团子" "$A_HAS" "1"
check "B 人格没有串味" "$B_HAS" "0"
rm -rf "$NEW_DIR"


echo
echo "── 12. 不回复时也不能丢抽取（三条丢失路径）──"
# 这三个 bug 都藏了两轮才被发现，而且都伪装成"测试偶发失败"。
# 共同形状：提前返回之前忘了把该做的事做完。
LOSS_PERSONA="_smoke_loss"
LOSS_DIR="$TEST_DATA_ROOT/personas/$LOSS_PERSONA"
LOSS_MEM="$LOSS_DIR/memory"
rm -rf "$LOSS_DIR"
node --experimental-strip-types src/new-persona.ts "$LOSS_PERSONA" --seed=3 --force > /dev/null 2>&1

# 路径 A：她选择沉默
printf '我叫Giaken，养了一只叫团子的猫\n/exit\n' | \
  PYGMALION_PERSONA="$LOSS_PERSONA" PYGMALION_FORCE_SILENCE=1 \
  LLM_BASE_URL=http://127.0.0.1:8899/v1 LLM_API_KEY=test LLM_MODEL=mock PYGMALION_DELAY=0 \
  node --experimental-strip-types src/index.ts > /dev/null 2>&1
A="$(mem_grep "$LOSS_MEM" 团子)"; A="${A:-0}"
check "沉默时仍然抽取了记忆" "$A" "1"

# 路径 B：模型返回空字符串
rm -rf "$LOSS_PERSONA/memory"
printf '我叫Giaken，养了一只叫团子的猫 __EMPTY__\n/exit\n' | \
  PYGMALION_PERSONA="$LOSS_PERSONA" \
  LLM_BASE_URL=http://127.0.0.1:8899/v1 LLM_API_KEY=test LLM_MODEL=mock PYGMALION_DELAY=0 \
  node --experimental-strip-types src/index.ts > /dev/null 2>&1
B="$(mem_grep "$LOSS_MEM" 团子)"; B="${B:-0}"
check "模型返回空时仍然抽取" "$B" "1"
rm -rf "$LOSS_DIR"

echo
echo "── 13. 到点的余念进资料块，不再强制发送（回归守卫）──"
# ★ 2026-12 重新定义：余念 = 资料，不是强制发言。
#   到点的念头写进本轮资料块（"你之前留在心里的事"），由模型自然决定提不提，
#   绝不整轮劫持用户消息（旧机制实测答非所问："报名考驾照" → 回一条旧念头）。
SPILL_PERSONA="_smoke_spill"
SPILL_DIR="$TEST_DATA_ROOT/personas/$SPILL_PERSONA"
rm -rf "$SPILL_DIR"
node --experimental-strip-types src/new-persona.ts "$SPILL_PERSONA" --seed=4 --force > /dev/null 2>&1
# ★ new-persona 不建 memory/ 目录 —— 不先建目录，下面写 mind.json 会静默失败
mkdir -p "$SPILL_DIR/memory"
SPILL_TEXT="你说一开始是她主动的，可你只记得自己搞砸了"
MEM="$SPILL_DIR/memory" python3 - "$SPILL_TEXT" <<'EOF'
import json, os, sys, datetime
p = os.path.join(os.environ["MEM"], "mind.json")
m = json.load(open(p)) if os.path.exists(p) else {"lastTick": "", "thoughts": []}
# ★ mind.json 的时间字段是 ISO 字符串；且必须基于 PYGMALION_NOW 锚点 ——
#   session 用的是锚点时钟，拿真实时间会永远"没到点"（docs/virgo-afterthought.md 的坑 1）。
anchor = datetime.datetime.fromisoformat(os.environ["PYGMALION_NOW"])
iso = lambda dt: dt.isoformat()
def thought(i, text):
    return {"id": f"smoke-spill-{i}", "text": text, "source": "测试",
            "createdAt": iso(anchor - datetime.timedelta(hours=1)),
            "dueAt": iso(anchor - datetime.timedelta(minutes=30))}
m["thoughts"] = [
    thought(1, sys.argv[1]),
    thought(2, "第二条念头：他昨天说的那件事我还没放下"),
]
json.dump(m, open(p, "w"), ensure_ascii=False)
EOF
# 两句、两条念头：她可能采样到沉默（10%），两条念头保证至少有一轮带资料块
printf '在吗 我今天有点累\n再聊会吧\n/exit\n' | \
  PYGMALION_PERSONA="$SPILL_PERSONA" \
  LLM_BASE_URL=http://127.0.0.1:8899/v1 LLM_API_KEY=test LLM_MODEL=mock PYGMALION_DELAY=0 \
  node --experimental-strip-types src/index.ts > /dev/null 2>&1
# 断言：念头进了本轮资料块（system），而不是被她"发出来"当回复
FOUND="$(grep -l '你之前留在心里的事' "$DUMP"/*.txt 2>/dev/null || true)"
if [ -n "$FOUND" ]; then ok "到点的余念出现在本轮资料块"; else bad "到点的余念出现在本轮资料块" "dump 里没有资料块标记"; fi
if [ -n "$FOUND" ] && grep -q "$SPILL_TEXT" $FOUND 2>/dev/null; then
  ok "念头原文在资料块里"
else
  bad "念头原文在资料块里" "找不到原文"
fi
rm -rf "$SPILL_DIR"

echo
echo "── 14. 生活时刻：B 站浏览留下印象（回归守卫）──"
# ★ 她在赛博空间的"今天"：定时只读 B 站热门 → LLM 压成印象 → 落盘。
#   BILI_API_BASE 指到 mock（离线），PYGMALION_BROWSE_ON_BOOT=1 启动即浏览一次。
BROWSE_PERSONA="_smoke_browse"
BROWSE_DIR="$TEST_DATA_ROOT/personas/$BROWSE_PERSONA"
rm -rf "$BROWSE_DIR"
node --experimental-strip-types src/new-persona.ts "$BROWSE_PERSONA" --seed=5 --force > /dev/null 2>&1
mkdir -p "$BROWSE_DIR/memory"
PYGMALION_PERSONA="$BROWSE_PERSONA" \
  LLM_BASE_URL=http://127.0.0.1:8899/v1 LLM_API_KEY=test LLM_MODEL=mock \
  PYGMALION_PORT=$((WEB_PORT + 3)) PYGMALION_DELAY=0 \
  PYGMALION_BROWSE_ON_BOOT=1 BILI_API_BASE=http://127.0.0.1:8899 \
  node --experimental-strip-types src/server.ts > /tmp/pygmalion-smoke-browse.log 2>&1 &
BROWSE_PID=$!
for _ in $(seq 1 40); do
  [ -s "$BROWSE_DIR/memory/impressions.jsonl" ] && break
  sleep 0.5
done
check "浏览后留下印象" "$(grep -c . "$BROWSE_DIR/memory/impressions.jsonl" 2>/dev/null || echo 0)" "1"
grep -q "怀念小时候的游戏" "$BROWSE_DIR/memory/impressions.jsonl" 2>/dev/null \
  && ok "印象内容正确（有损摘要）" || bad "印象内容正确" "没找到 mock 印象"
grep -q "你在外面看了一圈" "$DUMP"/*.txt 2>/dev/null \
  && ok "浏览走了独立的 LLM 压缩调用" || bad "浏览走了独立的 LLM 压缩调用" "dump 里没有浏览 prompt"
# ★ 2026-12 用户拍板：浏览也要有记忆 —— 见闻进 memories.sqlite3（source=browse）
check "浏览后留下记忆（sqlite）" "$(python3 - "$BROWSE_DIR/memory" <<'EOF'
import sqlite3, sys
db = sqlite3.connect(sys.argv[1] + "/memories.sqlite3")
print(db.execute("SELECT COUNT(*) FROM memories WHERE kind='fact' AND source='browse'").fetchone()[0])
EOF
)" "1"
kill $BROWSE_PID 2>/dev/null; wait $BROWSE_PID 2>/dev/null
rm -rf "$BROWSE_DIR"

echo
echo "── 15. 数据工具：备份 / 审计 / 重建（回归守卫）──"
# ★ 对应 docs/plan-multi-contact.md §3.5：备份旧库 → 从头刷聊天记录 →
#   按新规则重新生成（主语/她的发言/贪婪密度/角色与时间）。
REBUILD_PERSONA="_smoke_data"
REBUILD_DIR="$TEST_DATA_ROOT/personas/$REBUILD_PERSONA"
REBUILD_CHAT="$REBUILD_DIR/chatlog.sqlite3"
REBUILD_MEM="$REBUILD_DIR/memory/memories.sqlite3"
rm -rf "$REBUILD_DIR" "$TEST_DATA_ROOT/backups"

node --experimental-strip-types src/new-persona.ts "$REBUILD_PERSONA" --seed=1 --force > /dev/null 2>&1
printf '你好\n我叫Giaken，养了一只叫团子的猫\n/exit\n' | \
  PYGMALION_PERSONA="$REBUILD_PERSONA" CHATLOG_DB="$REBUILD_CHAT" \
  LLM_BASE_URL=http://127.0.0.1:8899/v1 LLM_API_KEY=test LLM_MODEL=mock PYGMALION_DELAY=0 \
  node --experimental-strip-types src/index.ts > /dev/null 2>&1

# 注入一条 30 天前的旧消息（用 ChatLog API，绕开 CLI sqlite3 的 FTS 限制）
OLD_MS=$(( $(date +%s) * 1000 - 30*86400*1000 ))
OLD_MS="$OLD_MS" CHATLOG_DB="$REBUILD_CHAT" node --experimental-strip-types -e "
import { ChatLog } from './src/chatlog/index.ts';
const log = ChatLog.open(process.env.CHATLOG_DB);
const p = log.upsertParticipant({ handle: 'chen' });
log.appendMessage({ conversationId: 'main', senderId: p.id, content: '我三十天前住在上海', createdAt: Number(process.env.OLD_MS) });
log.close();
" > /dev/null 2>&1

# 审计（只读）
AUDIT_OUT="$(PYGMALION_TEST=1 PYGMALION_PERSONA="$REBUILD_PERSONA" CHATLOG_DB="$REBUILD_CHAT" \
  node --no-warnings --experimental-strip-types scripts/data-audit.ts 2>/dev/null)"
echo "$AUDIT_OUT" | grep -q "事实总数" && ok "审计能读事实数" || bad "审计能读事实数" "$(echo "$AUDIT_OUT" | head -3)"

# 重建（写库前自动备份）
PYGMALION_TEST=1 PYGMALION_PERSONA="$REBUILD_PERSONA" CHATLOG_DB="$REBUILD_CHAT" \
  LLM_BASE_URL=http://127.0.0.1:8899/v1 LLM_API_KEY=test LLM_MODEL=mock \
  node --no-warnings --experimental-strip-types scripts/data-rebuild.ts --yes --fresh > /tmp/pygmalion-smoke-rebuild.log 2>&1
[ $? -eq 0 ] && ok "重建跑通" || bad "重建跑通" "$(tail -3 /tmp/pygmalion-smoke-rebuild.log)"
ls "$TEST_DATA_ROOT/backups" > /dev/null 2>&1 && ok "重建前自动备份了" || bad "重建前自动备份了" "没有 backups 目录"

# 旧消息的原始时间戳要进入记忆（角色与时间规则）
python3 - "$OLD_MS" "$REBUILD_MEM" <<'PYEOF' && ok "旧消息时间戳进入记忆" || bad "旧消息时间戳进入记忆" "没查到"
import sqlite3, sys
old_ms = int(sys.argv[1]); path = sys.argv[2]
rows = sqlite3.connect(path).execute(
    "SELECT text, created_at FROM memories WHERE kind='fact' AND superseded_by IS NULL AND text LIKE '%上海%'"
).fetchall()
sys.exit(0 if any(abs(r[1] - old_ms/1000) < 5 for r in rows) else 1)
PYEOF

# ★ 记忆 → 状态：重建后在意话题（cares）要从新记忆重新推导，通道不能断
python3 - "$REBUILD_DIR/memory/affect.json" <<'PYEOF' && ok "重建后在意话题从记忆重算" || bad "重建后在意话题从记忆重算" "cares 为空"
import json, sys
a = json.load(open(sys.argv[1]))
sys.exit(0 if len(a.get("cares", [])) > 0 else 1)
PYEOF

# ★ 重建后必须还能跑起来：用重建后的记忆开一轮对话
REBUILD_RUN="$(printf '在吗\n/exit\n' | \
  PYGMALION_PERSONA="$REBUILD_PERSONA" CHATLOG_DB="$REBUILD_CHAT" \
  LLM_BASE_URL=http://127.0.0.1:8899/v1 LLM_API_KEY=test LLM_MODEL=mock PYGMALION_DELAY=0 \
  node --experimental-strip-types src/index.ts 2>&1)"
echo "$REBUILD_RUN" | grep -q "已保存" && ok "重建后她能正常跑起来" || bad "重建后她能正常跑起来" "$(echo "$REBUILD_RUN" | tail -2)"

# 显式备份一次，检查 manifest 完整
PYGMALION_TEST=1 PYGMALION_PERSONA="$REBUILD_PERSONA" CHATLOG_DB="$REBUILD_CHAT" \
  node --no-warnings --experimental-strip-types scripts/data-backup.ts > /dev/null 2>&1
python3 - "$TEST_DATA_ROOT" <<'PYEOF' && ok "备份 manifest 完整" || bad "备份 manifest 完整" "manifest 缺字段"
import json, sys, glob, os
root = sys.argv[1]
files = sorted(glob.glob(root + "/backups/*/manifest.json"))
m = json.load(open(files[-1]))
sys.exit(0 if ("files" in m and "chatlog" in m and len(m["files"]) >= 2) else 1)
PYEOF
rm -rf "$REBUILD_DIR" "$TEST_DATA_ROOT/backups"

echo
echo "── 16. 测试隔离 ──"
REAL_DATA_AFTER="$(cd "$REAL_DATA" 2>/dev/null && find . -type f | sort | xargs shasum 2>/dev/null | shasum | cut -d' ' -f1)"
# ★ 字节一致只在"你本机的服务没在跑"时才有意义 —— 服务自己会正常保存状态，
#   拿它当污染证据会误伤（实测过）。
#   服务在跑时改用污染检测：查真实记忆里有没有混进 mock 的假信息。
if lsof -nP -iTCP:8787 -sTCP:LISTEN >/dev/null 2>&1; then
  echo "  （本机服务在运行，跳过字节比对，改为污染检测）"
  if node --no-warnings --experimental-strip-types scripts/check-memory.ts >/tmp/pygmalion-smoke-memory.txt 2>&1; then
    ok "真实记忆里没有 mock 测试数据"
  else
    bad "真实记忆里发现 mock 测试数据" "$(tail -3 /tmp/pygmalion-smoke-memory.txt)"
  fi
else
  check "真实数据目录一个字节都没变" "$REAL_DATA_AFTER" "$REAL_DATA_BEFORE"
fi
rm -rf "$SMOKE_DIR"


echo
echo "── 17. 镜子模式（mode: mira）──"
# 回归守卫：web 端 Mira 是后加的，之前完全没有测试覆盖。
# 注意：第 12 节已经把 $SMOKE_PERSONA 删了，这里必须重建。

TMP_CORPUS="/tmp/pygmalion-smoke-corpus.jsonl"
rm -rf "$SMOKE_DIR"
node --experimental-strip-types src/new-persona.ts "$SMOKE_PERSONA" --seed=1 --force > /dev/null 2>&1

python3 - "$TMP_CORPUS" <<'PYEOF'
import json, sys
lines = []
msgs = ["这个 api 的端口配错了 我看下日志", "嗯 那就先这样吧",
        "你说这个模型跑起来要多久", "我下午试了一下 感觉还行"]
for i in range(40):
    lines.append(json.dumps({"type": "user/message",
        "data": {"content": [{"type": "text", "text": msgs[i % len(msgs)]}]}}, ensure_ascii=False))
open(sys.argv[1], "w", encoding="utf-8").write("\n".join(lines))
PYEOF
if [ -s "$TMP_CORPUS" ]; then ok "临时语料已生成"; else bad "临时语料生成失败"; fi

# (a) 语料缺失 → 必须明确拒绝，不能静默失败
PYGMALION_PERSONA="$SMOKE_PERSONA" \
  LLM_BASE_URL=http://127.0.0.1:8899/v1 LLM_API_KEY=test LLM_MODEL=mock \
  PYGMALION_PORT=$((WEB_PORT + 1)) PYGMALION_DELAY=0 MIRA_CORPUS=/nonexistent.jsonl \
  node --experimental-strip-types src/server.ts > /tmp/pygmalion-smoke-mira-a.log 2>&1 &
MIRA_A=$!
sleep 2
NOCORPUS="$(curl -s -X POST "http://127.0.0.1:$((WEB_PORT + 1))/api/send" \
  -H 'Content-Type: application/json' -d '{"text":"你好","mode":"mira"}')"
echo "$NOCORPUS" | grep -q '"ok":false' && ok "无语料时明确拒绝" || bad "无语料时没有明确拒绝 ($NOCORPUS)"
echo "$NOCORPUS" | grep -q "语料" && ok "提示里说明了原因" || bad "提示里没说原因"
kill $MIRA_A 2>/dev/null; wait $MIRA_A 2>/dev/null

# (b) 有语料 → SSE 收到带 mira 标记的消息
PYGMALION_PERSONA="$SMOKE_PERSONA" \
  LLM_BASE_URL=http://127.0.0.1:8899/v1 LLM_API_KEY=test LLM_MODEL=mock \
  PYGMALION_PORT=$((WEB_PORT + 2)) PYGMALION_DELAY=0 MIRA_CORPUS="$TMP_CORPUS" \
  node --experimental-strip-types src/server.ts > /tmp/pygmalion-smoke-mira-b.log 2>&1 &
MIRA_B=$!
sleep 2
CODE="$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$((WEB_PORT + 2))/api/send" \
  -H 'Content-Type: application/json' -d '{"text":"今天有点累","mode":"mira"}')"
check "镜子模式返回 202" "$CODE" "202"
# ★ 镜子和她是两间房：镜子的记录在 conv=mirror，不进 main
for _ in $(seq 1 60); do
  N=$(curl -s "http://127.0.0.1:$((WEB_PORT + 2))/api/since?after=0&conv=mirror" | python3 -c "import json,sys;print(sum(1 for m in json.load(sys.stdin).get('messages',[]) if m['self']))" 2>/dev/null || echo 0)
  [ "$N" -ge 1 ] && break
  sleep 0.25
done
[ "$N" -ge 1 ] && ok "镜子模式下能通过轮询拿到她的消息（conv=mirror）" || bad "镜子模式轮询没拿到消息"
# ★ 注意：这里必须用不转义的 heredoc，让 $((WEB_PORT + 2)) 先被 shell 展开
python3 - <<EOF && ok "镜子的对话不进她的记录（conv=main 看不到）" || bad "镜子的对话混进了她的记录"
import json, sys, urllib.request
d = json.load(urllib.request.urlopen("http://127.0.0.1:$((WEB_PORT + 2))/api/since?after=0"))
texts = [m.get("text", "") for m in d.get("messages", [])]
sys.exit(0 if not any("今天有点累" in t for t in texts) else 1)
EOF
kill $MIRA_B 2>/dev/null; wait $MIRA_B 2>/dev/null
rm -f "$TMP_CORPUS"

echo "── 18. 类型安全 ──"
if pnpm typecheck > /dev/null 2>&1; then ok "tsc 无错误"; else bad "tsc 报错"; fi

echo
echo "════════════════════════════"
echo "  通过 $PASS · 失败 $FAIL"
echo "════════════════════════════"
[ "$FAIL" -eq 0 ]
