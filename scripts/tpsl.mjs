import { runScript } from "./lib/common.mjs";
import { tpslMain } from "./lib/trade.mjs";
runScript(() => tpslMain(process.argv.slice(2)));
