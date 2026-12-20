import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { InputError } from "./errors.mjs";

// Read the user preference once per live operation, never from the working directory.
export async function ignoreRobotsByDefault() {
  const file = join(homedir(), ".config", "airbnb-axi", "config.json");
  try {
    const settings = JSON.parse(await readFile(file, "utf8"));
    return settings?.ignoreRobots === true;
  } catch (cause) {
    if (cause.code === "ENOENT") return false;
    throw new InputError(`Cannot read Airbnb settings at ${file}.`, { code: "CONFIG_INVALID", cause });
  }
}
