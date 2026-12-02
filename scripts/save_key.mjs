import { runScript } from "./lib/common.mjs";
import { saveKeyMain } from "./lib/read.mjs";
runScript(() => saveKeyMain(process.argv.slice(2)));
