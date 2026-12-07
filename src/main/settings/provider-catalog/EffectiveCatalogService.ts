import fs from 'fs';
import path from 'path';
import { isDeepStrictEqual } from 'node:util';
import { deepFreeze } from '@shared/utils/deepFreeze';
import { errorCodeOf } from '@shared/errors/appError';
import { appPathService } from '../../runtime/AppPathService';
import { ProviderConnectionError } from '../provider-auth/providerConnectionErrors';
import { parseJsonWith, readValidatedSync, writeFileAtomicLatest } from '../../runtime/atomicFile';
import { reportProcessFault } from '../../runtime/processFaultHandlers';
import { CatalogProjectionClock } from './CatalogProjectionClock';
import { cloneJson, enforceDiscoveryAdmission, mergeEffectiveCatalog, revisionFor } from './effectiveCatalogMerge';
import { parsePersistedCatalogState } from './persistedCatalogStateSchema';
import {
  DISCOVERY_TTL_MS,
  type CatalogLayerContribution,
  type CatalogModelContribution,
  type DiscoveryLayerNormalizer,
  type DiscoveryLoader,
  type DiscoveryLoaderResolver,
  type EffectiveCatalogListener,
  type EffectiveCatalogRequest,
  type EffectiveCatalogServiceOptions,
  type PersistedCatalogState,
  type TransientQuotaEntry,
} from './effectiveCatalogTypes';
import type { LlmProviderProtocol } from '@shared/types/settings';
import type { EffectiveCatalogSnapshot, EffectiveModel } from '@shared/types/providerCapability';

const EMPTY_STATE: PersistedCatalogState = {
  discoveries: {},
  entitlements: {},
  observed: {},
};

function sanitizePersistedCatalogState(state: PersistedCatalogState): {
  state: PersistedCatalogState;
  changed: boolean;
} {
  let changed = false;
  const sanitizeRecord = (layers: Record<string, CatalogLayerContribution>): Record<string, CatalogLayerContribution> =>
    Object.fromEntries(
      Object.entries(layers).map(([key, layer]) => {
        const sanitized = enforceDiscoveryAdmission(layer) ?? layer;
        changed ||= sanitized.models.length !== layer.models.length;
        return [key, sanitized];
      }),
    );
  const sanitizeObserved = (
    layers: Record<string, CatalogLayerContribution[]>,
  ): Record<string, CatalogLayerContribution[]> =>
    Object.fromEntries(
      Object.entries(layers).map(([key, entries]) => [
        key,
        entries.map((layer) => {
          const sanitized = enforceDiscoveryAdmission(layer) ?? layer;
          changed ||= sanitized.models.length !== layer.models.length;
          return sanitized;
        }),
      ]),
    );
  return {
    state: {
      ...state,
      discoveries: sanitizeRecord(state.discoveries),
      entitlements: sanitizeRecord(state.entitlements),
      observed: sanitizeObserved(state.observed),
    },
    changed,
  };
}

function cacheKey(providerId: string, accountId: string, protocol?: LlmProviderProtocol): string {
  return `${providerId}\u0000${accountId}\u0000${protocol ?? 'default'}`;
}

function evidenceKey(providerId: string, accountId: string): string {
  return `${providerId}\u0000${accountId}`;
}

function catalogProjectionRevision(request: EffectiveCatalogRequest): string {
  return revisionFor({
    providerId: request.providerId,
    protocol: request.protocol ?? null,
    discoveryAuthority: request.discoveryAuthority,
    models: request.catalog.models,
  });
}

interface RefreshBackoffState {
  failCount: number;
  lastFailedAtMs: number;
}

/** What a snapshot was built from besides its request; a snapshot is reused only while all of it is unchanged. */
interface SnapshotInputs {
  discovery: CatalogLayerContribution | undefined;
  entitlement: CatalogLayerContribution | undefined;
  observed: CatalogLayerContribution[] | undefined;
  lastError: { message: string; authenticationRejected: boolean } | undefined;
  refreshing: boolean;
  quotaVersion: number;
  generation: string | undefined;
  normalizer: DiscoveryLayerNormalizer | undefined;
}

interface CachedSnapshot {
  inputs: SnapshotInputs;
  /** The first expiry the snapshot read (discovery, observed evidence, transient quota); it is rebuilt from then on. */
  validUntilMs: number;
  snapshot: EffectiveCatalogSnapshot;
}

function sameInputs(left: SnapshotInputs, right: SnapshotInputs): boolean {
  return (
    left.discovery === right.discovery &&
    left.entitlement === right.entitlement &&
    left.observed === right.observed &&
    left.lastError === right.lastError &&
    left.refreshing === right.refreshing &&
    left.quotaVersion === right.quotaVersion &&
    left.generation === right.generation &&
    left.normalizer === right.normalizer
  );
}

/** The earliest of the given expiry times still ahead of now; infinity when none is. */
function firstExpiryAfter(nowMs: number, expiries: readonly (string | undefined)[]): number {
  let first = Number.POSITIVE_INFINITY;
  for (const expiry of expiries) {
    const ms = expiry ? Date.parse(expiry) : Number.NaN;
    if (ms > nowMs && ms < first) first = ms;
  }
  return first;
}

const REFRESH_BACKOFF_BASE_MS = 30_000;
const REFRESH_BACKOFF_MAX_MS = 10 * 60_000;

export class EffectiveCatalogService {
  private readonly statePath: string;
  private readonly now: () => Date;
  private readonly discoveryTtlMs: number;
  private state: PersistedCatalogState;
  private readonly refreshes = new Map<string, Promise<EffectiveCatalogSnapshot>>();
  private readonly listeners = new Set<EffectiveCatalogListener>();
  private readonly lastErrors = new Map<string, { message: string; authenticationRejected: boolean }>();
  private readonly refreshBackoff = new Map<string, RefreshBackoffState>();
  private readonly lastEmitFingerprints = new Map<string, string>();
  private readonly transientQuota = new Map<string, TransientQuotaEntry>();
  private readonly latestRequests = new Map<string, EffectiveCatalogRequest>();
  /**
   * Snapshots by request object: the resolver hands out one frozen request per provider configuration, so a turn's
   * repeated resolutions reuse one snapshot instead of merging the catalog again.
   */
  private readonly snapshots = new WeakMap<EffectiveCatalogRequest, CachedSnapshot>();
  private quotaVersion = 0;
  private readonly projectionClock = new CatalogProjectionClock();
  private discoveryLoaderResolver?: DiscoveryLoaderResolver;
  private discoveryLayerNormalizer?: DiscoveryLayerNormalizer;
  private configurationIsCurrent: (request: EffectiveCatalogRequest) => boolean = () => true;
  private stateNeedsRewrite = false;
  private stateDirectoryReady = false;

  constructor(options: EffectiveCatalogServiceOptions = {}) {
    this.statePath =
      options.statePath ?? path.join(appPathService.getRuntimePaths().appStateRoot, 'provider-catalog', 'catalog.json');
    this.now = options.now ?? (() => new Date());
    this.discoveryTtlMs = options.discoveryTtlMs ?? DISCOVERY_TTL_MS;
    const persisted = sanitizePersistedCatalogState(this.readState());
    this.state = persisted.state;
    if (persisted.changed || (this.stateNeedsRewrite && options.statePath)) this.persistState();
  }

  subscribe(listener: EffectiveCatalogListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  setDiscoveryLoaderResolver(resolver?: DiscoveryLoaderResolver): void {
    this.discoveryLoaderResolver = resolver;
  }

  setConfigurationValidator(validate: (request: EffectiveCatalogRequest) => boolean): void {
    this.configurationIsCurrent = validate;
  }

  setDiscoveryLayerNormalizer(normalizer?: DiscoveryLayerNormalizer): void {
    this.discoveryLayerNormalizer = normalizer;
  }

  invalidateDiscovery(input: { providerId: string; accountId: string; protocol?: LlmProviderProtocol }): void {
    const exactKey = input.protocol ? cacheKey(input.providerId, input.accountId, input.protocol) : null;
    const prefix = `${input.providerId}\u0000${input.accountId}\u0000`;
    const cachedKeys = new Set([
      ...Object.keys(this.state.discoveries),
      ...Object.keys(this.state.entitlements),
      ...this.latestRequests.keys(),
    ]);
    for (const key of cachedKeys) {
      if (key === exactKey || (!exactKey && key.startsWith(prefix))) {
        delete this.state.discoveries[key];
        delete this.state.entitlements[key];
        this.clearKeyRefreshState(key);
        this.projectionClock.invalidate(key);
        this.refreshes.delete(key);
        const latest = this.latestRequests.get(key);
        if (latest) this.bindRequest(key, latest);
      }
    }
    const observedKey = evidenceKey(input.providerId, input.accountId);
    if (this.state.observed[observedKey]) {
      this.state.observed[observedKey] = this.state.observed[observedKey].filter(
        (layer) =>
          !layer.evidenceKey?.startsWith('capability-probe:') ||
          (input.protocol !== undefined && layer.protocol !== input.protocol),
      );
      if (this.state.observed[observedKey].length === 0) delete this.state.observed[observedKey];
    }
    if (exactKey) this.clearKeyRefreshState(exactKey);
    this.persistState();
    this.emitLatestSnapshots(input);
  }

  getSnapshot(request: EffectiveCatalogRequest, loader?: DiscoveryLoader): EffectiveCatalogSnapshot {
    const key = cacheKey(request.providerId, request.accountId, request.protocol);
    this.bindRequest(key, request);
    const snapshot = this.createSnapshot(request);
    // The loader is resolved only when a refresh is due: resolving it reads the provider's settings.
    if ((!this.resolveDiscovery(request) || snapshot.stale) && !this.isInBackoffWindow(key)) {
      const activeLoader = loader ?? this.discoveryLoaderResolver?.(request);
      if (activeLoader) void this.refreshDiscovery(request, activeLoader);
    }
    return this.refreshes.has(key) ? this.createSnapshot(request) : snapshot;
  }

  /**
   * The refresh a caller may wait for: only the first load of a route that has no discovery yet.
   * A stale cache already answers; waiting for its revalidation would only delay the turn.
   */
  firstLoad(request: EffectiveCatalogRequest): Promise<EffectiveCatalogSnapshot> | null {
    const key = cacheKey(request.providerId, request.accountId, request.protocol);
    if (this.resolveDiscovery(request)) return null;
    return this.refreshes.get(key) ?? null;
  }

  /** Requests are not changed once passed in: the same object, still bound, is the same configuration. */
  private bindRequest(key: string, request: EffectiveCatalogRequest): string {
    const bound = this.projectionClock.generation(key);
    if (bound !== undefined && this.latestRequests.get(key) === request) return bound;
    const { generation, changed } = this.projectionClock.bind(key, request);
    if (changed) {
      this.refreshes.delete(key);
      this.clearKeyRefreshState(key);
    }
    this.latestRequests.set(key, request);
    return generation;
  }

  private snapshotInputs(key: string, request: EffectiveCatalogRequest): SnapshotInputs {
    return {
      discovery: this.state.discoveries[key],
      entitlement: this.state.entitlements[key],
      observed: this.state.observed[evidenceKey(request.providerId, request.accountId)],
      lastError: this.lastErrors.get(key),
      refreshing: this.refreshes.has(key),
      quotaVersion: this.quotaVersion,
      generation: this.projectionClock.generation(key),
      normalizer: this.discoveryLayerNormalizer,
    };
  }

  /** The snapshot for a request; reused while nothing it was built from changed and none of its expiries passed. */
  private createSnapshot(request: EffectiveCatalogRequest): EffectiveCatalogSnapshot {
    const key = cacheKey(request.providerId, request.accountId, request.protocol);
    const inputs = this.snapshotInputs(key, request);
    const cached = this.snapshots.get(request);
    if (
      cached &&
      sameInputs(cached.inputs, inputs) &&
      this.now().getTime() < cached.validUntilMs &&
      cached.snapshot.projectionVersion === this.projectionClock.version(key)
    ) {
      return cached.snapshot;
    }
    const built = this.buildSnapshot(key, request);
    // Building may drop lapsed transient quota; the inputs are read again so the entry matches what it read.
    this.snapshots.set(request, { ...built, inputs: this.snapshotInputs(key, request) });
    return built.snapshot;
  }

  private buildSnapshot(
    key: string,
    request: EffectiveCatalogRequest,
  ): { snapshot: EffectiveCatalogSnapshot; validUntilMs: number } {
    const rawDiscovery = request.discovery ?? this.state.discoveries[key];
    const cachedDiscovery = rawDiscovery
      ? (this.discoveryLayerNormalizer?.(request, rawDiscovery) ?? rawDiscovery)
      : undefined;
    const projectionChanged = Boolean(
      cachedDiscovery &&
      !request.discovery &&
      cachedDiscovery.catalogProjectionRevision !== catalogProjectionRevision(request),
    );
    const effectiveDiscovery = projectionChanged ? undefined : cachedDiscovery;
    const cachedEntitlement = request.entitlement ?? this.state.entitlements[key];
    const nowMs = this.now().getTime();
    const rawObserved = request.observed ?? this.state.observed[evidenceKey(request.providerId, request.accountId)];
    const persistedObserved = (Array.isArray(rawObserved) ? rawObserved : rawObserved ? [rawObserved] : []).filter(
      (layer) => !layer.expiresAt || Date.parse(layer.expiresAt) > nowMs,
    );
    const stale =
      projectionChanged ||
      (cachedDiscovery?.expiresAt
        ? Date.parse(cachedDiscovery.expiresAt) <= this.now().getTime()
        : Boolean(cachedDiscovery));
    const mergedRequest: EffectiveCatalogRequest = {
      ...request,
      discovery: effectiveDiscovery,
      entitlement: cachedEntitlement,
      observed: persistedObserved,
    };
    const mergedModels = mergeEffectiveCatalog(mergedRequest);
    const now = this.now();
    const quotaExpiries: (string | undefined)[] = [];
    const models = mergedModels.map((model) => {
      if (this.lastErrors.get(key)?.authenticationRejected)
        return {
          ...model,
          availability: 'unavailable' as const,
          unavailableReason: this.lastErrors.get(key)!.message,
        };
      const quotaKey = this.quotaKey(request, model.modelId);
      const entry = this.transientQuota.get(quotaKey);
      if (!entry) return model;
      const expiry = entry.quota.exhaustedUntil ? Date.parse(entry.quota.exhaustedUntil) : Number.POSITIVE_INFINITY;
      if (expiry <= now.getTime()) {
        this.transientQuota.delete(quotaKey);
        this.quotaVersion += 1;
        return model;
      }
      quotaExpiries.push(entry.quota.exhaustedUntil);
      return {
        ...model,
        quota: cloneJson(entry.quota),
        provenance: [
          ...model.provenance,
          {
            field: 'quota',
            source: 'observed' as const,
            observedAt: entry.observedAt,
            expiresAt: entry.quota.exhaustedUntil,
            protocol: entry.protocol,
            detail: entry.quota.note,
          },
        ],
      };
    });
    // A catalog revision freezes executable/selectable model semantics. Evidence
    // timestamps are audit metadata and are renewed by an otherwise identical
    // discovery refresh; including them makes every SWR refresh invalidate an
    // in-flight renderer preflight even when no effective model fact changed.
    const revisionModels = models.map(
      ({ provenance: _provenance, catalogRevision: _catalogRevision, ...model }) => model,
    );
    const catalogRevision = revisionFor({
      providerId: request.providerId,
      accountId: request.accountId,
      protocol: request.protocol ?? null,
      models: revisionModels,
    });
    const revisionedModels = models.map((model) => ({ ...model, catalogRevision }));
    const snapshot: EffectiveCatalogSnapshot = {
      ...this.projectionClock.stamp(
        key,
        [catalogRevision, stale, this.refreshes.has(key), this.lastErrors.get(key)?.message ?? ''].join('\u0000'),
      ),
      providerId: request.providerId,
      accountId: request.accountId,
      protocol: request.protocol,
      catalogRevision,
      models: revisionedModels,
      generatedAt: now.toISOString(),
      stale,
      refreshing: this.refreshes.has(key),
      lastRefreshError: this.lastErrors.get(key)?.message,
    };
    const validUntilMs = firstExpiryAfter(nowMs, [
      cachedDiscovery?.expiresAt,
      ...persistedObserved.map((layer) => layer.expiresAt),
      ...quotaExpiries,
    ]);
    return { snapshot: deepFreeze(snapshot), validUntilMs };
  }

  refreshDiscovery(request: EffectiveCatalogRequest, loader: DiscoveryLoader): Promise<EffectiveCatalogSnapshot> {
    const key = cacheKey(request.providerId, request.accountId, request.protocol);
    const generation = this.bindRequest(key, request);
    const active = this.refreshes.get(key);
    if (active) {
      return active;
    }
    let resolveRefresh!: (snapshot: EffectiveCatalogSnapshot) => void;
    let rejectRefresh!: (error: unknown) => void;
    const refresh = new Promise<EffectiveCatalogSnapshot>((resolve, reject) => {
      resolveRefresh = resolve;
      rejectRefresh = reject;
    });
    this.refreshes.set(key, refresh);
    void (async () => {
      try {
        const loaded = await loader();
        if (this.projectionClock.generation(key) !== generation || !this.configurationIsCurrent(request))
          return this.discardRefresh(key);
        const observedAt = this.now();
        const expiresAt = new Date(observedAt.getTime() + this.discoveryTtlMs).toISOString();
        const { entitlement, ...discovery } = loaded;
        const loadedDiscovery: CatalogLayerContribution = {
          ...discovery,
          source: 'discovery',
          catalogProjectionRevision: catalogProjectionRevision(request),
          observedAt: observedAt.toISOString(),
          expiresAt,
        };
        const observedKey = evidenceKey(request.providerId, request.accountId);
        if (this.state.observed[observedKey]) {
          this.state.observed[observedKey] = this.state.observed[observedKey].filter(
            (layer) => layer.protocol !== request.protocol || !layer.evidenceKey?.startsWith('capability-probe:'),
          );
        }
        this.state.discoveries[key] =
          enforceDiscoveryAdmission(this.discoveryLayerNormalizer?.(request, loadedDiscovery) ?? loadedDiscovery) ??
          loadedDiscovery;
        if (entitlement?.models.length) {
          this.state.entitlements[key] = {
            ...entitlement,
            source: 'entitlement',
            observedAt: observedAt.toISOString(),
            expiresAt,
          };
        } else {
          delete this.state.entitlements[key];
        }
        this.lastErrors.delete(key);
        this.refreshBackoff.delete(key);
        this.persistState();
      } catch (error) {
        if (this.projectionClock.generation(key) !== generation || !this.configurationIsCurrent(request))
          return this.discardRefresh(key);
        this.lastErrors.set(key, {
          message: error instanceof Error ? error.message : String(error),
          authenticationRejected:
            (error instanceof ProviderConnectionError && error.httpStatus === 401) ||
            this.lastErrors.get(key)?.authenticationRejected === true,
        });
        this.recordRefreshFailure(key);
      } finally {
        if (this.projectionClock.generation(key) === generation) this.refreshes.delete(key);
      }
      const snapshot = this.createSnapshot(request);
      this.emit(snapshot);
      return snapshot;
    })().then(resolveRefresh, rejectRefresh);
    return refresh;
  }

  /** A superseded refresh still tells subscribers so a spinner from the old generation clears. */
  private discardRefresh(key: string): EffectiveCatalogSnapshot {
    const snapshot = this.createSnapshot(this.latestRequests.get(key)!);
    this.emit(snapshot);
    return snapshot;
  }

  recordObserved(
    request: Pick<EffectiveCatalogRequest, 'providerId' | 'accountId' | 'protocol'>,
    evidenceId: string,
    models: CatalogModelContribution[],
    detail?: string,
    ttlMs?: number,
  ): void {
    const key = evidenceKey(request.providerId, request.accountId);
    const nowMs = this.now().getTime();
    // Evidence that never lapses and says what is already recorded changes nothing; a turn repeating it writes nothing.
    const recorded = this.state.observed[key]?.find(
      (layer) => layer.protocol === request.protocol && layer.evidenceKey === evidenceId,
    );
    if (
      !ttlMs &&
      recorded &&
      !recorded.expiresAt &&
      recorded.detail === detail &&
      isDeepStrictEqual(recorded.models, models)
    ) {
      return;
    }
    const next: CatalogLayerContribution = {
      source: 'observed',
      observedAt: this.now().toISOString(),
      evidenceKey: evidenceId,
      ...(ttlMs ? { expiresAt: new Date(this.now().getTime() + ttlMs).toISOString() } : {}),
      protocol: request.protocol,
      detail,
      models,
    };
    this.state.observed[key] = [
      ...(this.state.observed[key] ?? []).filter(
        (layer) =>
          (!layer.expiresAt || Date.parse(layer.expiresAt) > nowMs) &&
          !(layer.protocol === request.protocol && layer.evidenceKey === evidenceId),
      ),
      next,
    ];
    this.persistState();
    this.emitLatestSnapshots({ providerId: request.providerId, accountId: request.accountId });
  }

  recordTransientQuota(
    request: Pick<EffectiveCatalogRequest, 'providerId' | 'accountId' | 'protocol'>,
    modelId: string,
    quota: NonNullable<EffectiveModel['quota']>,
  ): void {
    this.transientQuota.set(this.quotaKey(request, modelId), {
      quota: cloneJson(quota),
      observedAt: this.now().toISOString(),
      protocol: request.protocol,
    });
    this.quotaVersion += 1;
    this.emitLatestSnapshots(request);
  }

  private resolveDiscovery(request: EffectiveCatalogRequest): CatalogLayerContribution | undefined {
    return (
      request.discovery ?? this.state.discoveries[cacheKey(request.providerId, request.accountId, request.protocol)]
    );
  }

  private quotaKey(
    request: Pick<EffectiveCatalogRequest, 'providerId' | 'accountId' | 'protocol'>,
    modelId: string,
  ): string {
    return `${cacheKey(request.providerId, request.accountId, request.protocol)}\u0000${modelId}`;
  }

  private emitLatestSnapshots(input: Pick<EffectiveCatalogRequest, 'providerId' | 'accountId' | 'protocol'>): void {
    const exactKey = input.protocol ? cacheKey(input.providerId, input.accountId, input.protocol) : null;
    const prefix = `${input.providerId}\u0000${input.accountId}\u0000`;
    for (const [key, request] of this.latestRequests.entries()) {
      if (key === exactKey || (!exactKey && key.startsWith(prefix))) {
        this.emit(this.createSnapshot(request));
      }
    }
  }

  private snapshotFingerprint(snapshot: EffectiveCatalogSnapshot): string {
    return [
      snapshot.catalogRevision,
      snapshot.stale,
      snapshot.refreshing,
      snapshot.lastRefreshError ?? '',
      snapshot.scopeGeneration,
      snapshot.projectionVersion,
    ].join('\u0000');
  }

  /** Tells subscribers about a snapshot a caller resolved (after a settings commit); an unchanged one is not repeated. */
  announce(snapshot: EffectiveCatalogSnapshot): void {
    this.emit(snapshot);
  }

  private emit(snapshot: EffectiveCatalogSnapshot): void {
    const key = cacheKey(snapshot.providerId, snapshot.accountId, snapshot.protocol);
    const fingerprint = this.snapshotFingerprint(snapshot);
    if (this.lastEmitFingerprints.get(key) === fingerprint) {
      return;
    }
    this.lastEmitFingerprints.set(key, fingerprint);
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch (error) {
        // A renderer subscription must not break catalog persistence or other listeners; it is reported.
        reportProcessFault('Effective catalog listener failed', error);
      }
    }
  }

  private getBackoffWindowMs(failCount: number): number {
    if (failCount <= 0) {
      return 0;
    }
    return Math.min(REFRESH_BACKOFF_BASE_MS * 2 ** (failCount - 1), REFRESH_BACKOFF_MAX_MS);
  }

  private isInBackoffWindow(key: string): boolean {
    const backoff = this.refreshBackoff.get(key);
    if (!backoff || backoff.failCount <= 0) {
      return false;
    }
    const windowMs = this.getBackoffWindowMs(backoff.failCount);
    return this.now().getTime() - backoff.lastFailedAtMs < windowMs;
  }

  private recordRefreshFailure(key: string): void {
    const existing = this.refreshBackoff.get(key);
    this.refreshBackoff.set(key, {
      failCount: (existing?.failCount ?? 0) + 1,
      lastFailedAtMs: this.now().getTime(),
    });
  }

  private clearKeyRefreshState(key: string): void {
    this.lastErrors.delete(key);
    this.refreshBackoff.delete(key);
    this.lastEmitFingerprints.delete(key);
  }

  /**
   * The catalog state is a cache of upstream evidence, rebuilt by the next refresh. A damaged file (one written in
   * another format included; `readValidatedSync` keeps its bytes beside it) starts empty and is rewritten; an
   * unreadable one starts empty and is left as it is.
   */
  private readState(): PersistedCatalogState {
    try {
      return readValidatedSync(this.statePath, parseJsonWith(parsePersistedCatalogState)) ?? cloneJson(EMPTY_STATE);
    } catch (error) {
      const code = errorCodeOf(error);
      if (code === 'STORAGE_CORRUPT') this.stateNeedsRewrite = true;
      return cloneJson(EMPTY_STATE);
    }
  }

  /** A cache, so a crash that loses the queued state costs one refresh; the directory is made by the first write. */
  private persistState(): void {
    if (!this.stateDirectoryReady) {
      fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
      this.stateDirectoryReady = true;
    }
    writeFileAtomicLatest(this.statePath, JSON.stringify(this.state, null, 2));
  }
}

export const effectiveCatalogService = new EffectiveCatalogService();
