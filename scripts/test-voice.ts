/**
 * MiniMax 语音层与音色注册表单元测试（不联网）。
 *
 * 用法：pnpm mira voicetest
 * 测试模式由 scripts/mira.ts 强制设置；这里再兜底一次，避免直接运行碰到真实数据。
 */

process.env["PYGMALION_TEST"] = "1";

let pass = 0;
let fail = 0;
const ok = (name: string) => { pass++; console.log(`  ✓ ${name}`); };
const bad = (name: string, detail: string) => { fail++; console.log(`  ✗ ${name} — ${detail}`); };

const voice = await import("../modules/agent/voice.ts");
const registry = await import("../modules/shared/registry.ts");

// ── 纯函数 ────────────────────────────────────────────────
console.log("\n── 音色参数校验 ──");
{
  const options28 = voice.emotionOptionsForModel("speech-2.8-hd").map((o) => o.value);
  const options26 = voice.emotionOptionsForModel("speech-2.6-hd").map((o) => o.value);
  if (options28.includes("fluent") && !options28.includes("whisper")) ok("2.8 支持 fluent、不支持 whisper");
  else bad("2.8 情绪集合", JSON.stringify(options28));
  if (options26.includes("whisper")) ok("2.6 支持 whisper");
  else bad("2.6 情绪集合", JSON.stringify(options26));

  const style = voice.normalizeVoiceStyle(
    {
      emotion: "calm",
      speed: 9,
      vol: 99,
      pitch: -99,
      voiceModify: { pitch: 200, intensity: -300, timbre: 12 },
      textNormalizationMode: "quality",
    },
    "speech-2.8-hd",
  );
  if (style.speed === 2 && style.vol === 10 && style.pitch === -12) ok("音色参数按接口范围裁剪");
  else bad("音色参数裁剪", JSON.stringify(style));
  if (style.voiceModify?.pitch === 100 && style.voiceModify?.intensity === -100) {
    ok("voice_modify 参数按范围裁剪");
  } else bad("voice_modify 裁剪", JSON.stringify(style.voiceModify));

  let rejected = false;
  try {
    voice.normalizeVoiceStyle({ emotion: "whisper" }, "speech-2.8-hd");
  } catch (error) {
    rejected = error instanceof Error && error.message.includes("不支持情绪");
  }
  if (rejected) ok("2.8 拒绝 whisper");
  else bad("2.8 拒绝 whisper", "没有抛错");
}

console.log("\n── 文本清理与提示词 ──");
{
  const spoken = voice.cleanForSpeech("**你好**，[看她](https://x.test)！\n- 第一句\n`code` 和 (laughs)");
  if (spoken.includes("你好") && spoken.includes("看她") && !spoken.includes("**") && !spoken.includes("https://")) {
    ok("朗读前去掉常见 Markdown");
  } else bad("朗读前清理 Markdown", spoken);
  if (spoken.includes("(laughs)")) ok("保留 MiniMax 语气词标签");
  else bad("保留语气词标签", spoken);

  const prompt = voice.buildVoiceDesignPrompt("male", "低沉冷静的播音员");
  if (prompt.startsWith("男声。") && prompt.includes("低沉冷静")) ok("声音设计提示词带性别");
  else bad("声音设计提示词", prompt);
}

// ── 供应商请求（mock fetch） ───────────────────────────────
console.log("\n── MiniMax 请求形状 ──");
{
  process.env["MINIMAX_API_KEY"] = "test-key";
  process.env["MINIMAX_BASE_URL"] = "https://voice.test";
  let designBody: Record<string, unknown> = {};
  let cloneBody = "";
  let ttsBody: Record<string, unknown> = {};

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body;
    if (url.endsWith("/v1/voice_design")) {
      designBody = JSON.parse(String(body)) as Record<string, unknown>;
      return new Response(JSON.stringify({
        voice_id: "ttv-test",
        trial_audio: "ff00",
        base_resp: { status_code: 0, status_msg: "success" },
      }), { status: 200 });
    }
    if (url.endsWith("/v1/files/upload")) {
      return new Response(
        '{"file":{"file_id":123456789012345680,"bytes":1},"base_resp":{"status_code":0,"status_msg":"success"}}',
        { status: 200 },
      );
    }
    if (url.endsWith("/v1/voice_clone")) {
      cloneBody = String(body);
      return new Response('{"demo_audio":"","base_resp":{"status_code":0,"status_msg":"success"}}', { status: 200 });
    }
    if (url.endsWith("/v1/t2a_v2")) {
      ttsBody = JSON.parse(String(body)) as Record<string, unknown>;
      return new Response(JSON.stringify({
        data: { audio: "ff00" },
        base_resp: { status_code: 0, status_msg: "success" },
      }), { status: 200 });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;

  const designed = await voice.designMiniMaxVoice({
    prompt: "女声。冷静",
    previewText: "你好",
    providerVoiceId: "pyg_test",
  });
  if (designed.voiceId === "ttv-test" && designBody["prompt"] === "女声。冷静" && designBody["preview_text"] === "你好") {
    ok("音色设计请求字段正确");
  } else bad("音色设计请求", JSON.stringify({ designed, designBody }));

  const fileId = await voice.uploadMiniMaxSample({
    buffer: Buffer.from("fake-audio"),
    filename: "sample.wav",
    mime: "audio/wav",
  });
  if (fileId === "123456789012345680") ok("大整数 file_id 保持十进制原文");
  else bad("大整数 file_id", fileId);

  await voice.cloneMiniMaxVoice({ fileId, providerVoiceId: "pyg_test" });
  if (cloneBody.includes('"file_id":123456789012345680') && cloneBody.includes('"voice_id":"pyg_test"')) {
    ok("复刻请求未把 file_id 四舍五入");
  } else bad("复刻请求", cloneBody);

  const audio = await voice.synthesizeMiniMaxSpeech({
    text: "你好",
    providerVoiceId: "pyg_test",
    model: "speech-2.8-hd",
    style: { emotion: "calm", speed: 1, voiceModify: { pitch: 25, timbre: -10 } },
  });
  const voiceSetting = ttsBody["voice_setting"] as Record<string, unknown>;
  if (audio.equals(Buffer.from([0xff, 0x00])) && voiceSetting["emotion"] === "calm") {
    ok("TTS 请求携带情绪并返回音频");
  } else bad("TTS 请求/返回", JSON.stringify({ ttsBody, audio: audio.toString("hex") }));
  const modify = ttsBody["voice_modify"] as Record<string, unknown>;
  if (modify?.["pitch"] === 25 && modify?.["timbre"] === -10) ok("TTS 请求携带 voice_modify");
  else bad("TTS voice_modify", JSON.stringify(modify));
}

// ── 音色库 ────────────────────────────────────────────────
console.log("\n── 音色库与人格绑定 ──");
{
  registry.resetRegistry();
  const created = registry.createVoice({
    id: "v_test",
    name: "测试音色",
    gender: "female",
    source: "design",
    provider: "minimax",
    providerVoiceId: "pyg_test",
    model: "speech-2.8-hd",
    description: "冷静",
    previewText: "你好",
    styleJson: "{}",
  });
  if (created.id === "v_test" && registry.listVoices().length === 1) ok("创建并列出音色");
  else bad("创建音色", JSON.stringify(registry.listVoices()));

  const updated = registry.updateVoiceStyle("v_test", '{"emotion":"calm"}');
  if (updated?.styleJson === '{"emotion":"calm"}') ok("更新音色微调");
  else bad("更新音色微调", JSON.stringify(updated));

  const renamed = registry.updateVoiceDefinition("v_test", {
    name: "改名音色",
    gender: "female",
    description: "新描述",
    previewText: "新试听",
  });
  if (renamed?.name === "改名音色" && renamed.providerVoiceId === "pyg_test") ok("编辑音色定义不改变 provider voice");
  else bad("编辑音色定义", JSON.stringify(renamed));
  if (registry.listVoices().length === 1) ok("编辑音色不新增第二条记录");
  else bad("编辑音色不新增记录", JSON.stringify(registry.listVoices()));

  registry.setPersonaVoiceId("virgo", "v_test");
  if (registry.getPersonaVoiceId("virgo") === "v_test") ok("人格绑定音色");
  else bad("人格绑定音色", String(registry.getPersonaVoiceId("virgo")));
  registry.setPersonaVoiceId("virgo", null);
  if (registry.getPersonaVoiceId("virgo") === null) ok("取消人格绑定");
  else bad("取消人格绑定", String(registry.getPersonaVoiceId("virgo")));

  const deleted = registry.deleteVoice("v_test");
  if (deleted?.id === "v_test" && registry.getVoice("v_test") === null) ok("删除音色记录");
  else bad("删除音色记录", JSON.stringify(deleted));

  registry.resetRegistry();
}

// ── 余额不足提示 ────────────────────────────────────────────
console.log("\n── 余额不足错误要可读 ──");
{
  process.env["MINIMAX_API_KEY"] = "test-key";
  process.env["MINIMAX_BASE_URL"] = "https://voice.test";
  globalThis.fetch = (async () => new Response(JSON.stringify({
    base_resp: { status_code: 1008, status_msg: "insufficient balance" },
  }), { status: 200 })) as typeof fetch;
  let message = "";
  try {
    await voice.synthesizeMiniMaxSpeech({
      text: "你好",
      providerVoiceId: "pyg_test",
      model: "speech-2.8-hd",
      style: {},
    });
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  if (message.includes("余额不足") && message.includes("insufficient balance")) {
    ok("1008 余额不足给出明确提示");
  } else bad("1008 提示", message);
}

console.log(`\n════════════════════════════`);
console.log(`  通过 ${pass} · 失败 ${fail}`);
if (fail > 0) process.exitCode = 1;

export {};
