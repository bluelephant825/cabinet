import { getOrCreateDaemonToken } from "@/lib/agents/daemon-auth";
import { CabinetCoreClient, getRustCoreUrl } from "./client";

/**
 * Server-side helper returning an authenticated `CabinetCoreClient` when
 * `CABINET_RUST_CORE_URL` is configured, or `null` when running legacy-only.
 */
export async function getRustCoreClient(
  timeoutMs = 5_000,
): Promise<CabinetCoreClient | null> {
  const baseUrl = getRustCoreUrl();
  if (!baseUrl) return null;
  const token = await getOrCreateDaemonToken();
  return new CabinetCoreClient({ baseUrl, token, timeoutMs });
}
