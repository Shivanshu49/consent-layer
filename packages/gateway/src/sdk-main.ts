#!/usr/bin/env node
/** The SDKs' command in a checkout. The npm package has it as `consent-layer guard`. */
import { guardCommand } from "./sdk.js";

await guardCommand(process.argv.slice(2));
