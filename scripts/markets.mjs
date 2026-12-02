import { runScript } from "./lib/common.mjs";
import { marketsMain } from "./lib/read.mjs";
runScript(() => marketsMain(process.argv.slice(2)));
