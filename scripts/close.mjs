import { runScript } from "./lib/common.mjs";
import { closeMain } from "./lib/trade.mjs";
runScript(() => closeMain(process.argv.slice(2)));
