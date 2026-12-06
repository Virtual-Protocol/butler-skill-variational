import { runScript } from "./lib/common.mjs";
import { venueReadMain } from "./lib/read.mjs";
runScript(() => venueReadMain(process.argv.slice(2)));
