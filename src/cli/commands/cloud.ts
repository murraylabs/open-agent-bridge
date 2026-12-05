import type { Command } from "commander";
import {
  cloudLogin,
  cloudLogout,
  cloudStatus,
  DEFAULT_CLOUD_URL,
} from "../../cloud/login.js";
export function registerCloudCommand(program: Command) {
  const cloud = program
    .command("cloud")
    .description("Pair this computer with Agent Deck (optional)");
  const run = (fn: () => Promise<void>) =>
    fn().catch((error) => {
      console.error(
        error instanceof Error ? error.message : "Cloud request failed",
      );
      process.exitCode = 1;
    });
  cloud
    .command("login")
    .description("Sign in and pair this gateway computer")
    .option("--url <url>", "Cloud service HTTPS origin", DEFAULT_CLOUD_URL)
    .option("--name <name>", "Display name (defaults to hostname)")
    .option("--no-open", "Print pairing link without opening the browser")
    .action((options) => run(() => cloudLogin(options)));
  cloud
    .command("status")
    .description("Check saved cloud credentials")
    .action(() => run(cloudStatus));
  cloud
    .command("logout")
    .description("Revoke this gateway's cloud credential and remove it locally")
    .action(() => run(cloudLogout));
}
