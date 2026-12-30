/**
 * Binding a Sentry installation to this workspace at the relay. The relay only
 * buffers issue webhooks for an installation that is registered, so without
 * this the worker sees Sentry events on its next poll instead of at once.
 */

import {
  connectRequest,
  ensureRelayToken,
  loadRelayState,
  refreshWorkerOwned,
  relayResponseError,
  saveRelayState,
  workerFields,
} from "./state";
import type { RelayConnectDeps, RelayRegistration } from "./state";

const NOT_VERIFIED = "sentry_installation_not_verified";
const OWNED_BY_OTHER_ACCOUNT = "sentry_installation_owned_by_other_account";

/** What registering needs beyond the installation. */
export interface SentryRegisterOptions extends RelayConnectDeps {
  workingDir: string;
  relayUrl: string;
  /** The DevIntern session token. */
  accessToken: string;
  /** `--takeover`: move an installation another DevIntern account connected. */
  takeover?: boolean;
  team?: string;
}

/** The installation to bind. */
export interface SentryRegisterTarget {
  installationId: string;
  orgSlug: string;
}

/** The relay refused or failed the registration. */
export class SentryRegistrationError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = "SentryRegistrationError";
  }
}

async function registrationFailure(response: Response): Promise<SentryRegistrationError> {
  const body = (await response
    .clone()
    .json()
    .catch(() => null)) as { code?: unknown; error?: unknown } | null;
  const code = typeof body?.code === "string" ? body.code : undefined;
  const error = typeof body?.error === "string" ? body.error : undefined;
  if (response.status === 403 && error === NOT_VERIFIED) {
    return new SentryRegistrationError(
      "This DevIntern account did not install this Sentry integration, so the relay will not " +
        "route its events here. Run `devintern worker connect sentry` to install it from this account",
      NOT_VERIFIED,
    );
  }
  if (response.status === 409 && code === OWNED_BY_OTHER_ACCOUNT) {
    return new SentryRegistrationError(
      "This Sentry installation is already connected to another DevIntern account. " +
        "Run `devintern worker connect sentry --takeover` to move it to this account",
      OWNED_BY_OTHER_ACCOUNT,
    );
  }
  const fallback = await relayResponseError(response);
  return new SentryRegistrationError(fallback.message, code ?? error);
}

/** The registration key the relay uses for the Sentry source (`sentry`, in current relays). */
function sourceKey(registrations: RelayRegistration[]): string {
  return (
    registrations.find((entry) => entry.kind === "source" && /^sentry/.test(entry.key))?.key ??
    "sentry"
  );
}

/**
 * Remember a Sentry registration the relay made, here or during the code
 * exchange, so this workspace's worker claims the source on startup.
 *
 * @throws {Error} When this workspace has no relay pairing to record it in
 */
export function recordSentryRegistration(
  registrations: RelayRegistration[],
  workingDir: string,
  team?: string,
): void {
  const state = loadRelayState(workingDir);
  if (!state) throw new Error("This workspace is not paired with the relay");
  const source = sourceKey(registrations);
  const sources = (state.sources ?? []).filter(
    (entry) => !(entry.source === source && (entry.team ?? "") === (team ?? "")),
  );
  sources.push({ source, ...(team ? { team } : {}) });
  saveRelayState(
    refreshWorkerOwned({ ...state, registrations, sources }, registrations),
    workingDir,
  );
}

/** Forget the source all Sentry installations share, once the last one is gone. */
export function forgetSentryRegistration(workingDir: string): void {
  const state = loadRelayState(workingDir);
  if (!state) return;
  const sources = (state.sources ?? []).filter((entry) => !/^sentry/.test(entry.source));
  const owned = (state.worker?.owned ?? []).filter(
    (ref) => !(ref.kind === "source" && /^sentry/.test(ref.key)),
  );
  if (
    sources.length === (state.sources ?? []).length &&
    owned.length === (state.worker?.owned ?? []).length
  ) {
    return;
  }
  saveRelayState(
    { ...state, sources, ...(state.worker ? { worker: { ...state.worker, owned } } : {}) },
    workingDir,
  );
}

/**
 * Register the installation with the relay and remember the source, so this
 * workspace's worker claims it on startup.
 *
 * @throws {SentryRegistrationError} When the relay refuses or fails the request
 */
export async function registerSentryApp(
  target: SentryRegisterTarget,
  options: SentryRegisterOptions,
): Promise<void> {
  const deps: RelayConnectDeps = {
    workingDir: options.workingDir,
    relayUrl: options.relayUrl.replace(/\/+$/, ""),
    fetchImpl: options.fetchImpl,
  };
  const { state } = await ensureRelayToken(options.accessToken, deps);
  const workerId = options.workerId ?? state.worker?.workerId;
  const response = await connectRequest(
    options.accessToken,
    {
      action: "register-sentry-app",
      installationId: target.installationId,
      orgSlug: target.orgSlug,
      ...(options.team ? { team: options.team } : {}),
      ...workerFields({ workerId, takeover: options.takeover }),
    },
    deps,
  );
  if (!response.ok) throw await registrationFailure(response);
  const data = (await response.json().catch(() => null)) as {
    installationId?: unknown;
    registrations?: RelayRegistration[];
  } | null;
  if (typeof data?.installationId !== "string" || !Array.isArray(data.registrations)) {
    throw new SentryRegistrationError("The relay returned an invalid Sentry registration");
  }
  recordSentryRegistration(data.registrations, options.workingDir, options.team);
}
