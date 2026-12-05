import { chmod, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir, hostname, platform } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
export const DEFAULT_CLOUD_URL =
  "https://agent-deck-control.agent-deck-murraylabs.workers.dev";
const deviceSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1).max(80),
  platform: z.string().max(40),
  expires: z.number().positive(),
  status: z.literal("paired"),
});
const credentialsSchema = z.object({
  serviceUrl: z.string().url(),
  token: z.string().regex(/^[a-f0-9]{64}$/),
  device: deviceSchema,
});
export type CloudCredentials = z.infer<typeof credentialsSchema>;
export const cloudFile = () =>
  join(homedir(), ".open-agent-bridge", "cloud.json");
export function cloudOrigin(value: string): string {
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    throw new Error(
      "Cloud URL must be an HTTPS origin without a path, credentials, query or fragment",
    );
  return url.origin;
}
export async function readCredentials(
  file = cloudFile(),
): Promise<CloudCredentials | null> {
  try {
    const c = credentialsSchema.parse(JSON.parse(await readFile(file, "utf8")));
    cloudOrigin(c.serviceUrl);
    return c;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(
      "Cannot read cloud login file; check its contents and permissions",
    );
  }
}
export async function saveCredentials(
  value: CloudCredentials,
  file = cloudFile(),
) {
  const c = credentialsSchema.parse(value);
  cloudOrigin(c.serviceUrl);
  await writeFile(file, JSON.stringify(c, null, 2) + "\n", {
    mode: 0o600,
    flag: "wx",
  });
  if (process.platform !== "win32") await chmod(file, 0o600);
}
class CloudHttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
async function call(
  origin: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const r = await fetch(origin + path, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      ...headers,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
    redirect: "error",
  });
  if (!r.ok) {
    let message = `Cloud service returned ${r.status}`;
    try {
      const d = (await r.json()) as { error?: unknown };
      if (typeof d.error === "string") message = d.error.slice(0, 300);
    } catch {}
    throw new CloudHttpError(r.status, message);
  }
  return r.status === 204 ? null : await r.json();
}
function deviceHeaders(c: CloudCredentials) {
  return { Authorization: `Bearer ${c.token}`, "X-Device-ID": c.device.id };
}
function openBrowser(url: string) {
  let command: string, args: string[];
  if (platform() === "win32") {
    command = "rundll32.exe";
    args = ["url.dll,FileProtocolHandler", url];
  } else if (existsSync("/mnt/c/Windows/System32/rundll32.exe")) {
    command = "/mnt/c/Windows/System32/rundll32.exe";
    args = ["url.dll,FileProtocolHandler", url];
  } else {
    command = platform() === "darwin" ? "open" : "xdg-open";
    args = [url];
  }
  execFile(command, args, { windowsHide: true }, (error) => {
    if (error)
      console.error(
        "Could not open your browser. Open the link above manually.",
      );
  });
}
export async function cloudLogin(options: {
  url: string;
  name?: string;
  open: boolean;
}) {
  const serviceUrl = cloudOrigin(options.url);
  if (await readCredentials())
    throw new Error(
      "This computer already has a cloud login. Use 'oab cloud status' or 'oab cloud logout' first.",
    );
  await mkdir(join(homedir(), ".open-agent-bridge"), {
    recursive: true,
    mode: 0o700,
  });
  const deviceSecret = randomBytes(32).toString("hex");
  const start = z
    .object({
      pairId: z.string().uuid(),
      code: z.string().regex(/^[A-F0-9]{8}$/),
      expires: z.number(),
    })
    .parse(
      await call(serviceUrl, "/api/pairing/start", {
        deviceSecret,
        name: options.name ?? hostname(),
        platform: platform(),
      }),
    );
  const url = new URL(serviceUrl);
  url.searchParams.set("pair", start.pairId);
  console.log(
    `Pairing code: ${start.code}\nConfirm this code in your browser:\n${url.href}\nWaiting for approval (up to 10 minutes)…`,
  );
  if (options.open) openBrowser(url.href);
  // Use elapsed local time, not a comparison against the service's wall clock.
  const deadline = performance.now() + 600000;
  while (performance.now() < deadline) {
    await delay(3000);
    const result = (await call(
      serviceUrl,
      "/api/pairing/poll",
      { pairId: start.pairId },
      { Authorization: `Bearer ${deviceSecret}` },
    )) as { status?: string };
    if (result.status === "pending") continue;
    const data = z
      .object({
        status: z.literal("paired"),
        token: z.string().regex(/^[a-f0-9]{64}$/),
        device: deviceSchema,
      })
      .parse(result);
    const credentials = { serviceUrl, token: data.token, device: data.device };
    try {
      await saveCredentials(credentials);
    } catch {
      await call(
        serviceUrl,
        "/api/device/logout",
        {},
        deviceHeaders(credentials),
      ).catch(() => {});
      throw new Error(
        "Could not save cloud credentials. Pairing was not saved; start again after checking file permissions.",
      );
    }
    console.log(
      `Paired ${data.device.name} with Agent Deck.\nCredentials saved in ${cloudFile()}\nRemote task execution is not connected yet.`,
    );
    return;
  }
  throw new Error("Pairing timed out. Run 'oab cloud login' to start again.");
}
export async function cloudStatus() {
  const c = await readCredentials();
  if (!c) {
    console.log("Not signed in to a cloud service.");
    return;
  }
  const result = (await call(
    c.serviceUrl,
    "/api/device/status",
    undefined,
    deviceHeaders(c),
  )) as { device: unknown };
  const d = deviceSchema.parse(result.device);
  console.log(
    `Paired: ${d.name}\nService: ${c.serviceUrl}\nCredential expires: ${new Date(d.expires).toISOString()}\nRemote task execution is not connected yet.`,
  );
}
export async function cloudLogout(file = cloudFile()) {
  const c = await readCredentials(file);
  if (!c) {
    console.log("Not signed in to a cloud service.");
    return;
  }
  try {
    await call(c.serviceUrl, "/api/device/logout", {}, deviceHeaders(c));
  } catch (error) {
    if (!(error instanceof CloudHttpError) || error.status !== 401) throw error;
  }
  await unlink(file);
  console.log("Gateway access revoked and local cloud credentials removed.");
}
