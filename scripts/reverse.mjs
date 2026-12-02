import { runScript } from "./lib/common.mjs";
import { reverseMain } from "./lib/trade.mjs";
runScript(() => reverseMain(process.argv.slice(2)));
