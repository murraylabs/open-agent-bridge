import { homedir } from "node:os";
import { join } from "node:path";
import { loadEnvFile } from "node:process";

// Load before command modules evaluate environment-based defaults. Existing
// environment variables (including explicit --env-file values) take precedence.
try {
  loadEnvFile(join(homedir(), ".open-agent-bridge", ".env"));
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
    // Do not include file contents or parser error details in startup output.
    throw new Error("Could not load ~/.open-agent-bridge/.env; check the file and its permissions.");
  }
}
