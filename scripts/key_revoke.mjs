import { runScript } from "./lib/common.mjs";
import { keyRevokeMain } from "./lib/keys.mjs";
runScript(() => keyRevokeMain(process.argv.slice(2)));
