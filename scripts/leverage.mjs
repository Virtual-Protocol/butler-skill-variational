import { runScript } from "./lib/common.mjs";
import { leverageMain } from "./lib/trade.mjs";
runScript(() => leverageMain(process.argv.slice(2)));
