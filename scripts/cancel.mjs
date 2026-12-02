import { runScript } from "./lib/common.mjs";
import { cancelMain } from "./lib/trade.mjs";
runScript(() => cancelMain(process.argv.slice(2)));
