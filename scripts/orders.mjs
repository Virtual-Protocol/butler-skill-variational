import { runScript } from "./lib/common.mjs";
import { ordersMain } from "./lib/read.mjs";
runScript(() => ordersMain(process.argv.slice(2)));
