import { runScript } from "./lib/common.mjs";
import { limitMain } from "./lib/trade.mjs";
runScript(() => limitMain(process.argv.slice(2)));
