import { join } from "node:path";
import { getDefaultConfig } from "expo/metro-config";

// The protocol and the texts come from the checkout around this folder, which has packages and a
// lockfile of its own.
const root = join(import.meta.dirname, "..", "..");
const config = getDefaultConfig(import.meta.dirname);
config.watchFolders = [
  join(root, "packages", "core"),
  join(root, "apps", "web"),
  join(root, "node_modules"),
];

export default config;
