import { runScript } from "./lib/common.mjs";
import { statusMain } from "./lib/read.mjs";
runScript(() => statusMain(process.argv.slice(2)));
