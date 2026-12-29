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

-- storeId 索引：查询收窄的关键（多像共用物理表）。
DEFINE INDEX IF NOT EXISTS memory_v1_trace_store_idx ON pyg_memory_v1_trace FIELDS storeId;
DEFINE INDEX IF NOT EXISTS memory_v1_evidence_store_idx ON pyg_memory_v1_evidence FIELDS storeId;
DEFINE INDEX IF NOT EXISTS memory_v1_episode_store_idx ON pyg_memory_v1_episode FIELDS storeId;
DEFINE INDEX IF NOT EXISTS memory_v1_binding_store_idx ON pyg_memory_v1_binding FIELDS storeId;
DEFINE INDEX IF NOT EXISTS memory_v1_relation_store_idx ON pyg_memory_v1_relation FIELDS storeId;
DEFINE INDEX IF NOT EXISTS memory_v1_activation_store_idx ON pyg_memory_v1_activation FIELDS storeId;
DEFINE INDEX IF NOT EXISTS memory_v1_link_store_idx ON pyg_memory_v1_link FIELDS storeId;

-- ★ 字段索引：没有它们，top-facts 的 ORDER BY data.importance 和
--   回填的 WHERE data.embeddingModel = NULL 每次全表读完整 data（含 30KB 向量）
--   再排序/过滤 —— 服务器实测一条 state 轮询吃满 CPU（2026-12-29）。
DEFINE INDEX IF NOT EXISTS trace_importance_idx ON pyg_memory_v1_trace FIELDS data.importance;
DEFINE INDEX IF NOT EXISTS trace_embedding_model_idx ON pyg_memory_v1_trace FIELDS data.embeddingModel;
DEFINE INDEX IF NOT EXISTS trace_kind_idx ON pyg_memory_v1_trace FIELDS data.kind;

-- 向量检索索引（KNN 在数据库端跑，禁止把候选集拉到 Node 再过滤）。
DEFINE INDEX IF NOT EXISTS trace_embedding_hnsw ON pyg_memory_v1_trace FIELDS data.embedding HNSW DIMENSION 4096 DIST COSINE TYPE F32 EFC 150 M 12 M0 24;
