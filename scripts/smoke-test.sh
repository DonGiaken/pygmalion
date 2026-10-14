#!/usr/bin/env bash
#
# 端到端冒烟测试。不需要 API key —— 用 scripts/mock-llm.mjs 冒充接口。
#
# 用法：bash scripts/smoke-test.sh
#
# ★ 用独立人格目录 _smoke，不会碰 virgo/memory 里的真实记忆。

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# ★ 用独立的人格目录 —— 绝不碰 virgo/memory（那是真实记忆）
SMOKE_PERSONA="_smoke"
MEM="$SMOKE_PERSONA/memory"
DUMP="/tmp/pygmalion-smoke"
PASS=0
FAIL=0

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

# 记下真实记忆的指纹，结束时校验没被碰过
VIRGO_FACTS_BEFORE="$(cat virgo/memory/facts.jsonl 2>/dev/null | shasum | cut -d' ' -f1)"

# 准备隔离的测试人格
rm -rf "$SMOKE_PERSONA" "$DUMP"
mkdir -p "$SMOKE_PERSONA" "$DUMP"
cp virgo/config.json virgo/persona.md "$SMOKE_PERSONA"/

echo "启动 mock 服务…"
MOCK_DUMP_DIR="$DUMP" node scripts/mock-llm.mjs > /tmp/pygmalion-smoke-mock.log 2>&1 &
MOCK_PID=$!
trap 'kill $MOCK_PID 2>/dev/null; rm -rf "$SMOKE_PERSONA"' EXIT
sleep 1.2

echo
echo "── 1. 首次对话：记忆抽取与落盘 ──"
run_chat '你好\n我叫Giaken，养了一只叫团子的猫\n我是做产品的，最近老失眠\n/exit\n' > /dev/null
check "抽取到 3 条事实" "$(grep -c . "$MEM/facts.jsonl" 2>/dev/null || echo 0)" "3"
check "自我描述已生成" "$([ -s "$MEM/self_narrative.md" ] && echo yes || echo no)" "yes"
check "首次对话不扣情绪（bug 回归）" "$(jsonval "round(a['mood'],3)")" "0.075"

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
check "退缩每轮只降约 0.12" "$(jsonval "round(a['withdrawal'],2)")" "0.32"

echo
echo "── 7. 遗忘机制：旧的不重要记忆被归档 ──"
MEM="$MEM" python3 - <<'EOF'
import json, datetime, os
p = os.path.join(os.environ["MEM"], "facts.jsonl")
old = (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=400)).isoformat().replace("+00:00", "Z")
rows = [json.loads(l) for l in open(p) if l.strip()]
for r in rows:
    if r["text"] == "养了一只叫团子的猫":
        r["updatedAt"] = old
        r["importance"] = 0.05
open(p, "w").write("\n".join(json.dumps(r) for r in rows) + "\n")
EOF
run_chat '/exit\n' > /dev/null
[ -f "$MEM/facts.archive.jsonl" ] && ok "已归档（而非删除）" || bad "没有归档文件"
check "归档后剩余 2 条" "$(grep -c . "$MEM/facts.jsonl")" "2"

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
echo "── 9. 网页版（HTTP + SSE） ──"
WEB_PORT=8799
PYGMALION_PERSONA="$SMOKE_PERSONA" \
  LLM_BASE_URL=http://127.0.0.1:8899/v1 LLM_API_KEY=test LLM_MODEL=mock \
  PYGMALION_PORT=$WEB_PORT PYGMALION_DELAY=0 \
  node --experimental-strip-types src/server.ts > /tmp/pygmalion-smoke-web.log 2>&1 &
WEB_PID=$!
sleep 2

CODE="$(curl -s -o /tmp/pygmalion-smoke-page.html -w '%{http_code}' "http://127.0.0.1:$WEB_PORT/")"
check "GET / 返回 200" "$CODE" "200"
grep -q "virgo" /tmp/pygmalion-smoke-page.html && ok "页面渲染正常" || bad "页面内容异常"

curl -sN "http://127.0.0.1:$WEB_PORT/api/stream" > /tmp/pygmalion-smoke-sse.txt 2>/dev/null &
sleep 1

CODE="$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$WEB_PORT/api/send" \
  -H 'Content-Type: application/json' -d '{"text":"我在做一个陪伴型机器人"}')"
check "POST /api/send 立即返回 202" "$CODE" "202"

CODE="$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$WEB_PORT/api/send" \
  -H 'Content-Type: application/json' -d '{"text":""}')"
check "空消息被拒绝" "$CODE" "400"

sleep 4
grep -q "event: ready" /tmp/pygmalion-smoke-sse.txt && ok "SSE 推送 ready" || bad "SSE 没有 ready"
grep -q "event: message" /tmp/pygmalion-smoke-sse.txt && ok "SSE 推送 message" || bad "SSE 没有 message"
grep -q "event: memory" /tmp/pygmalion-smoke-sse.txt && ok "SSE 推送 memory（抽取后补推）" || bad "SSE 没有 memory"

kill $WEB_PID 2>/dev/null
wait $WEB_PID 2>/dev/null

echo
echo "── 10. 测试隔离 ──"
VIRGO_FACTS_AFTER="$(cat virgo/memory/facts.jsonl 2>/dev/null | shasum | cut -d' ' -f1)"
check "没有污染 virgo/memory" "$VIRGO_FACTS_AFTER" "$VIRGO_FACTS_BEFORE"
rm -rf "$SMOKE_PERSONA"

echo
echo "── 11. 类型安全 ──"
if pnpm typecheck > /dev/null 2>&1; then ok "tsc 无错误"; else bad "tsc 报错"; fi

echo
echo "════════════════════════════"
echo "  通过 $PASS · 失败 $FAIL"
echo "════════════════════════════"
[ "$FAIL" -eq 0 ]
