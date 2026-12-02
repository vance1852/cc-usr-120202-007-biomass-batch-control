import process from "node:process";
import { checkScenario, loadScenario } from "./scenario-validator.mjs";

const input = process.argv[2];
if (!input) {
  console.error("用法：node src/check-scenario.mjs <scenario.json>");
  process.exit(2);
}
const errors = checkScenario(loadScenario(input));
if (errors.length) {
  for (const error of errors) console.error(error);
  process.exit(1);
}
console.log("合成资料结构有效");
