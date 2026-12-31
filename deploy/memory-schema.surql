-- 记忆库 schema（官方 DDL，部署时经官方 CLI 一次性执行：deploy/memory-init.sh）。
-- 应用进程不做任何 DDL；表/索引变更只在这里改，然后重跑 deploy/memory-init.sh（幂等）。
-- 服务器版本：SurrealDB 4.1.0。
-- ★ 向量维度 4096 = Qwen3-VL-Embedding-8B 输出维度；HNSW 索引必须与查询向量一致。

DEFINE TABLE IF NOT EXISTS pyg_memory_v1_trace SCHEMALESS;
DEFINE TABLE IF NOT EXISTS pyg_memory_v1_evidence SCHEMALESS;
DEFINE TABLE IF NOT EXISTS pyg_memory_v1_episode SCHEMALESS;
DEFINE TABLE IF NOT EXISTS pyg_memory_v1_binding SCHEMALESS;
DEFINE TABLE IF NOT EXISTS pyg_memory_v1_relation SCHEMALESS;
DEFINE TABLE IF NOT EXISTS pyg_memory_v1_activation SCHEMALESS;
DEFINE TABLE IF NOT EXISTS pyg_memory_v1_link SCHEMALESS;
DEFINE TABLE IF NOT EXISTS pyg_memory_v1_owner SCHEMALESS;

-- owner 行每 store 唯一：CAS 首次提交的 INSERT 靠它兜底，并发首写不会产生重复 owner 行。
DEFINE INDEX IF NOT EXISTS memory_v1_owner_store_uidx ON pyg_memory_v1_owner FIELDS storeId UNIQUE;

-- 身份键 + keyset 分页键：每张表 (storeId, sourceId) 唯一组合索引。
-- UPSERT 的写入键就是 (storeId, sourceId)，UNIQUE 是它的官方 schema 化；
-- 组合索引前导前缀同时覆盖 WHERE storeId = $sid 过滤（官方指南：不保留冗余单字段索引）。
DEFINE INDEX IF NOT EXISTS memory_v1_trace_store_source_uidx ON pyg_memory_v1_trace FIELDS storeId, sourceId UNIQUE;
DEFINE INDEX IF NOT EXISTS memory_v1_evidence_store_source_uidx ON pyg_memory_v1_evidence FIELDS storeId, sourceId UNIQUE;
DEFINE INDEX IF NOT EXISTS memory_v1_episode_store_source_uidx ON pyg_memory_v1_episode FIELDS storeId, sourceId UNIQUE;
DEFINE INDEX IF NOT EXISTS memory_v1_binding_store_source_uidx ON pyg_memory_v1_binding FIELDS storeId, sourceId UNIQUE;
DEFINE INDEX IF NOT EXISTS memory_v1_relation_store_source_uidx ON pyg_memory_v1_relation FIELDS storeId, sourceId UNIQUE;
DEFINE INDEX IF NOT EXISTS memory_v1_activation_store_source_uidx ON pyg_memory_v1_activation FIELDS storeId, sourceId UNIQUE;
DEFINE INDEX IF NOT EXISTS memory_v1_link_store_source_uidx ON pyg_memory_v1_link FIELDS storeId, sourceId UNIQUE;

-- 历史单字段 storeId 索引已被上面的组合索引前导前缀覆盖，删除避免写放大。
-- ★ 两套历史命名都存在过：显式命名（..._store_idx）与旧版自动命名（<表名>_storeId），
--   实测线上库残留的是自动命名那套——都删掉。
REMOVE INDEX IF EXISTS memory_v1_trace_store_idx ON pyg_memory_v1_trace;
REMOVE INDEX IF EXISTS pyg_memory_v1_trace_storeId ON pyg_memory_v1_trace;
REMOVE INDEX IF EXISTS memory_v1_evidence_store_idx ON pyg_memory_v1_evidence;
REMOVE INDEX IF EXISTS pyg_memory_v1_evidence_storeId ON pyg_memory_v1_evidence;
REMOVE INDEX IF EXISTS memory_v1_episode_store_idx ON pyg_memory_v1_episode;
REMOVE INDEX IF EXISTS pyg_memory_v1_episode_storeId ON pyg_memory_v1_episode;
REMOVE INDEX IF EXISTS memory_v1_binding_store_idx ON pyg_memory_v1_binding;
REMOVE INDEX IF EXISTS pyg_memory_v1_binding_storeId ON pyg_memory_v1_binding;
REMOVE INDEX IF EXISTS memory_v1_relation_store_idx ON pyg_memory_v1_relation;
REMOVE INDEX IF EXISTS pyg_memory_v1_relation_storeId ON pyg_memory_v1_relation;
REMOVE INDEX IF EXISTS memory_v1_activation_store_idx ON pyg_memory_v1_activation;
REMOVE INDEX IF EXISTS pyg_memory_v1_activation_storeId ON pyg_memory_v1_activation;
REMOVE INDEX IF EXISTS memory_v1_link_store_idx ON pyg_memory_v1_link;
REMOVE INDEX IF EXISTS pyg_memory_v1_link_storeId ON pyg_memory_v1_link;

-- ★ 字段索引：没有它们，top-facts 的 ORDER BY data.importance 和
--   回填的 WHERE data.embeddingModel = NULL 每次全表读完整 data（含 30KB 向量）
--   再排序/过滤 —— 服务器实测一条 state 轮询吃满 CPU（2026-12-29）。
DEFINE INDEX IF NOT EXISTS trace_importance_idx ON pyg_memory_v1_trace FIELDS data.importance;
DEFINE INDEX IF NOT EXISTS trace_embedding_model_idx ON pyg_memory_v1_trace FIELDS data.embeddingModel;
DEFINE INDEX IF NOT EXISTS trace_kind_idx ON pyg_memory_v1_trace FIELDS data.kind;
-- 写路径去重（matchFactsByTexts 的 data.text IN $texts 等值查找）：
-- 没有它，每次 addFacts 都要读全店所有 fact 整条记录（含向量）再比对文本。
DEFINE INDEX IF NOT EXISTS trace_text_idx ON pyg_memory_v1_trace FIELDS data.text;
-- 遗忘候选（forgetCandidates 的 data.updatedAt < $cutoff 过滤）。
DEFINE INDEX IF NOT EXISTS trace_updated_at_idx ON pyg_memory_v1_trace FIELDS data.updatedAt;
-- 图一跳（relatedIds 的 data.from IN / data.to IN）：
-- 没有它，每次联想扩散都按 storeId 扫全店 relation 表（每轮扩散调 2 次）。
DEFINE INDEX IF NOT EXISTS relation_from_idx ON pyg_memory_v1_relation FIELDS data.from;
DEFINE INDEX IF NOT EXISTS relation_to_idx ON pyg_memory_v1_relation FIELDS data.to;

-- 向量检索索引（KNN 在数据库端跑，禁止把候选集拉到 Node 再过滤）。
DEFINE INDEX IF NOT EXISTS trace_embedding_hnsw ON pyg_memory_v1_trace FIELDS data.embedding HNSW DIMENSION 4096 DIST COSINE TYPE F32 EFC 150 M 12 M0 24;
