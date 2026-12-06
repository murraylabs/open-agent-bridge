import type { AcpProvider } from "../acp/types.js";
import type { AcpClient, ModelList } from "./acp-client.js";
import type { CatalogModel } from "./voice-router.js";

const TTL = 10 * 60_000;
const ERROR_TTL = 60_000;

/** Cached model discovery. Each probe starts a provider process, so share and limit them. */
export class VoiceCatalog {
  private cache = new Map<AcpProvider, { list?: ModelList; expires: number }>();
  private pending = new Map<AcpProvider, Promise<void>>();
  constructor(
    private client: Pick<AcpClient, "models">,
    readonly providers: readonly AcpProvider[],
    private cwd: string,
    private signal?: AbortSignal,
  ) {}
  models(): CatalogModel[] {
    return this.providers.flatMap((provider) =>
      (this.cache.get(provider)?.list?.availableModels ?? [])
        .filter(
          (m) => typeof m.modelId === "string" && typeof m.name === "string",
        )
        .map((m) => ({ provider, modelId: m.modelId, name: m.name })),
    );
  }
  /**
   * Whether each provider's model list negotiation is running, worked or failed. This says
   * nothing about whether the provider's model would answer a request.
   */
  status(): { provider: AcpProvider; state: "checking" | "available" | "unavailable" }[] {
    return this.providers.map((provider) => {
      const entry = this.cache.get(provider);
      const state = entry?.list
        ? "available"
        : entry && !this.pending.has(provider)
          ? "unavailable"
          : "checking";
      return { provider, state };
    });
  }
  /** Start discovery for every provider without waiting for it. */
  refresh() {
    void this.ensureAll();
  }
  ensure(provider: AcpProvider) {
    if ((this.cache.get(provider)?.expires ?? 0) > Date.now())
      return Promise.resolve();
    let pending = this.pending.get(provider);
    if (!pending) {
      pending = this.client
        .models(provider, this.cwd, this.signal)
        .then(
          (list) => {
            this.cache.set(provider, { list, expires: Date.now() + TTL });
          },
          () => {
            this.cache.set(provider, { expires: Date.now() + ERROR_TTL });
          },
        )
        .finally(() => this.pending.delete(provider));
      this.pending.set(provider, pending);
    }
    return pending;
  }
  /** Wait for probes until satisfied or aborted. Shared probes keep running for later use. */
  discover(
    providers: readonly AcpProvider[],
    signal: AbortSignal,
    satisfied: () => boolean = () => false,
  ) {
    return new Promise<void>((resolve) => {
      const queue = [...providers];
      let done = false;
      const finish = () => {
        done = true;
        signal.removeEventListener("abort", finish);
        resolve();
      };
      if (signal.aborted || satisfied()) return finish();
      signal.addEventListener("abort", finish, { once: true });
      const worker = async () => {
        for (let p = queue.shift(); p && !done; p = queue.shift()) {
          await this.ensure(p);
          if (satisfied()) finish();
        }
      };
      void Promise.all([worker(), worker()]).then(finish);
    });
  }
  async ensureAll(progress?: () => void) {
    const queue = [...this.providers];
    const worker = async () => {
      for (let p = queue.shift(); p; p = queue.shift()) {
        if (this.signal?.aborted) return;
        await this.ensure(p);
        progress?.();
      }
    };
    await Promise.all([worker(), worker()]);
  }
}
