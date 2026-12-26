/**
 * 存量记忆 scope 迁移：旧「人格:会话」级 scope → 像级 scope（avatar:<像id>）。
 *
 * 定稿规则（plan-avatar-chat.md §1.5-2）：同一个像的所有会话共用长期记忆池。
 * ★ 全部下推数据库执行（数据库纪律）：binding/evidence/episode 用 MERGE 改
 * data.scopeId（数据不出库，不拉向量）；relation 只取轻量字段（不含向量），
 * id 由 scope 派生，按 memoryIdentity 重算后 DELETE 旧 + UPSERT 新。
 *
 * 用法：
 *   node --env-file=.env --experimental-strip-types scripts/migrate-avatar-scope.ts            # dry-run
 *   node --env-file=.env --experimental-strip-types scripts/migrate-avatar-scope.ts --yes      # 实际写入
 */
import { Surreal } from "surrealdb";
import { listAvatars } from "../modules/shared/registry.ts";
import { personaMemoryDir } from "../modules/shared/paths.ts";
import { avatarMemoryScope, CANONICAL_SCOPE_ID, memoryIdentity } from "../modules/agent/memory/repository.ts";
import { resolveRemoteOptions } from "../modules/agent/memory/surreal.ts";
import { createMemoryRepository } from "../modules/agent/memory/surreal.ts";

console.log("[migrate] 启动", new Date().toISOString());
const yes = process.argv.includes("--yes");

interface RelationRow { id: string; scopeId: string; fromTable: string; from: string; toTable: string; to: string; kind: string; }

async function main(): Promise<void> {
  console.log("[migrate] main 开始", new Date().toISOString());
  const avatars = listAvatars();
  console.log("[migrate] avatars 读取完成:", avatars.map(a=>a.id).join(","));
  console.log(`像：${avatars.map((a) => a.id).join("、") || "（无）"}  ${yes ? "实际写入" : "DRY-RUN（只统计）"}`);
  let total = 0;

  for (const avatar of avatars) {
    const repository = createMemoryRepository(personaMemoryDir(avatar.id));
    const storeId = repository.storeId;
    const scope = avatarMemoryScope(avatar.id);
    const options = resolveRemoteOptions(storeId, process.env);
    const db = new Surreal();
    await db.connect(options.url);
    await db.signin({ namespace: options.namespace, database: options.database, username: options.username, password: options.password });
    await db.use({ namespace: options.namespace, database: options.database });
    try {
      let changed = 0;
      // 1) binding / evidence / episode：只改 data.scopeId。
      //    ★ 分批 UPDATE（每批 500）：一次 UPDATE 全表会整批物化在数据库内存里，
      //      实测把 512m 上限的库容器打 OOM 重启（数据库纪律：写路径分批）。
      for (const table of ["pyg_memory_v1_binding", "pyg_memory_v1_evidence", "pyg_memory_v1_episode"]) {
        if (!yes) {
          const countSql = `SELECT count() FROM ${table} WHERE storeId = $sid AND data.scopeId NOT IN [$canonical, $scope] GROUP ALL;`;
          const [rows] = await db.query(countSql, { sid: storeId, scope, canonical: CANONICAL_SCOPE_ID }).collect();
          const count = Number((rows as Array<{ count: number }>)?.[0]?.count ?? 0);
          if (count > 0) console.log(`  ${avatar.id} ${table}：${count} 条（DRY-RUN）`);
          changed += count;
          continue;
        }
        for (;;) {
          const sql = `UPDATE ${table} SET data.scopeId = $scope WHERE storeId = $sid AND data.scopeId NOT IN [$canonical, $scope] LIMIT 500 RETURN count();`;
          const params = { sid: storeId, scope, canonical: CANONICAL_SCOPE_ID };
          const [rows] = await db.query(sql, params).collect();
          const count = Number((rows as Array<{ count: number }>)?.[0]?.count ?? 0);
          if (count <= 0) break;
          changed += count;
          console.log(`  ${avatar.id} ${table}：+${count} 条`);
        }
      }
      // 2) relation：只取轻量字段（不含向量），重算 scope 派生的 id
      const relationRows: RelationRow[] = [];
      for (let start = 0; ; start += 500) {
        const sql = `SELECT sourceId, data.scopeId, data.fromTable, data.from, data.toTable, data.to, data.kind FROM pyg_memory_v1_relation WHERE storeId = $sid AND data.scopeId NOT IN [$canonical, $scope] LIMIT 500 START ${start};`;
        const [rows] = await db.query(sql, { sid: storeId, scope, canonical: CANONICAL_SCOPE_ID }).collect();
        const list = rows as unknown as Array<{ sourceId: string; data: RelationRow }>;
        if (!Array.isArray(list) || list.length === 0) break;
        for (const row of list) relationRows.push({ ...row.data, id: row.sourceId });
        if (list.length < 500) break;
      }
      if (relationRows.length > 0) {
        console.log(`  ${avatar.id} relation：${relationRows.length} 条需改写（${yes ? "写入" : "DRY-RUN"}）`);
        changed += relationRows.length;
        if (yes) {
          for (let i = 0; i < relationRows.length; i += 100) {
            const batch = relationRows.slice(i, i + 100);
            const statements: string[] = [];
            const params: Record<string, unknown> = {};
            batch.forEach((row, j) => {
              const newId = memoryIdentity([scope, row.fromTable, row.from, row.toTable, row.to, row.kind]);
              if (newId !== row.id) {
                statements.push(`DELETE pyg_memory_v1_relation WHERE storeId = $sid AND sourceId = $old${j};`);
                params[`old${j}`] = row.id;
              }
              statements.push(
                `UPSERT pyg_memory_v1_relation CONTENT { storeId: $sid, sourceId: $new${j}, data: $data${j} } WHERE storeId = $sid AND sourceId = $new${j};`,
              );
              params[`new${j}`] = newId;
              params[`data${j}`] = { ...row, scopeId: scope };
            });
            await db.query(statements.join("\n"), { sid: storeId, ...params }).collect();
          }
        }
      }
      total += changed;
    } finally {
      await db.close();
    }
  }
  console.log(`\n合计改写 ${total} 条。${yes ? "迁移完成。" : "（未写入，加 --yes 执行）"}`);
}

main().catch((error: unknown) => {
  console.error(`[迁移失败] ${(error as Error).message}`);
  process.exitCode = 1;
});
