import { runScript } from "./lib/common.mjs";
import { keyCreateMain } from "./lib/keys.mjs";
runScript(() => keyCreateMain(process.argv.slice(2)));
