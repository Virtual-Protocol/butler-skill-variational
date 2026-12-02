import { runScript } from "./lib/common.mjs";
import { accountMain } from "./lib/read.mjs";
runScript(() => accountMain(process.argv.slice(2)));
