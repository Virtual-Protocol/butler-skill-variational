import { runScript } from "./lib/common.mjs";
import { openMain } from "./lib/trade.mjs";
runScript(() => openMain(process.argv.slice(2)));
