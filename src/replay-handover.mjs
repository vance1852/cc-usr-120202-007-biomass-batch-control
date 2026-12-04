import process from "node:process";
import fs from "node:fs";
import { replayBranch } from "./service/scenario-replay.mjs";

const path = process.argv[2] ?? new URL("../handover-scenario.json", import.meta.url);
const scenario = JSON.parse(fs.readFileSync(path, "utf8"));

let failed = 0;
for (let i = 0; i < scenario.branches.length; i += 1) {
  const report = replayBranch(scenario, i);
  console.log(`\n=== 分支 ${i + 1}：${report.expected} ===`);
  for (const assertion of report.assertions) {
    const mark = assertion.pass ? "PASS" : "FAIL";
    if (!assertion.pass) failed += 1;
    console.log(`  [${mark}] ${assertion.name}${assertion.pass ? "" : ` — ${JSON.stringify(assertion.detail)}`}`);
  }
  console.log(
    `  实际交接 ${report.ledgers.actualHandover.length} 笔 / 拟办改派 ${report.ledgers.dispatch.length} 条 / 账面移动 ${report.ledgers.bookMoves.length} 条`,
  );
}

if (failed) {
  console.error(`\n回放失败：${failed} 条断言未通过`);
  process.exit(1);
}
console.log("\n两分支回放全部通过");
