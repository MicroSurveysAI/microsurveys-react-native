//
// client.ts
//
// `MicroSurveysClient` — the public facade, mirroring iOS `MicroSurveysSDK`. It
// owns the config cache, identity store, trigger-state store, API client, and
// trigger engine, and turns engine "present" signals into a single active
// survey at a time (the provider's overlay renders it). No UI here; storage and
// the foreground signal are passed in by `MicroSurveys`.
//

import { ApiClient, PENDING_PAGE_SIZE } from "./apiClient";
import type { ImpressionInput } from "./apiClient";
import { uuid } from "./storage";
import type { PendingEvent } from "./apiClient";
import { ConfigStore, TriggerStateStore } from "./persistence";
import { IdentityStore } from "./identity";
import type { AnalyticsIdentity } from "./identity";
import type { KeyValueStorage } from "./storage";
import { TriggerEngine } from "./triggerEngine";
import { EventCounter, MAX_NAMES } from "./eventCounter";
import { debugKey, debugProperties } from "./debug";
import type { Decision } from "./triggerEngine";
import { SDK_VERSION } from "./version";
import { deviceLanguages, localizeSurvey } from "./localize";
import { normalizeLanguage } from "./locale";
import { endUserIdOf } from "./types";
import type { DeviceContext, Identity, ProjectTheme, Survey, SurveyResult, Trigger } from "./types";

/** Default API base. Override via `apiBaseURL` for self-hosted deployments. */
const DEFAULT_BASE_URL = "https://console.microsurveys.ai";
/** How long a cached config is treated as fresh for foreground refresh. */
const DEFAULT_CONFIG_TTL_MS = 30 * 60 * 1000;
/** How often counted events are uploaded while event signals are on. */
const EVENT_COUNTS_INTERVAL_MS = 60 * 1000;
/** Server events mailbox (API-CONTRACT §6). Follow-up checks after each start or
 *  foreground: Amplitude streams within about 60 s, so these catch an event that
 *  happened just before the app opened. */
const PENDING_FOLLOW_UPS_MS = [30 * 1000, 90 * 1000];
/** Regular check while the app stays in the foreground. */
const PENDING_INTERVAL_MS = 5 * 60 * 1000;
/** Faster check while a sequence waits on a server event as its next step. */
const PENDING_WAITING_INTERVAL_MS = 60 * 1000;
/** Stop the faster check this long after the waiting sequence started. */
const PENDING_WAITING_MAX_SECONDS = 3 * 60 * 60;

export interface CreateClientOptions {
  apiKey: string;
  /** Override for self-hosted deployments. Defaults to https://console.microsurveys.ai. */
  apiBaseURL?: string;
  /** Foreground-refresh freshness window in ms. Defaults to 30 min. */
  configTTLms?: number;
  /** Auto-refresh config on tab foreground (visibilitychange). Default true. */
  refreshOnForeground?: boolean;
  /** This device's platform for survey targeting ("ios" | "android"). */
  platform: string;
  /** The OS version, sent with responses. */
  osVersion?: string;
  /** The host app's version, sent with responses so results can be compared
   *  across releases. */
  appVersion?: string;
  /** Where config, identity, trigger state and the outbox persist. Must already
   *  hold its data when the client is created. */
  storage: KeyValueStorage;
  /** Subscribes to "app came to the foreground"; returns an unsubscribe. */
  subscribeForeground: (onForeground: () => void) => () => void;
  /** Subscribes to "app went to the background"; returns an unsubscribe. Used
   *  to upload event counts before the app may be suspended, and to stop the
   *  server events mailbox timers. */
  subscribeBackground?: (onBackground: () => void) => () => void;
  /** The device's languages, most preferred first. Defaults to the one `Intl`
   *  resolves to. */
  deviceLanguages?: () => string[];
}

/** A survey the host should present. Call `shown` once it is on screen (this
 *  sends the impression), then `close` once when the UI goes away (completed,
 *  partial, or dismissed). Both are safe to call more than once. */
export interface ActiveSurvey {
  /** The survey as configured (source text). Show it localized for
   *  `preferredLanguages` (`SurveyModal` and `<MicroSurvey>` do). */
  survey: Survey;
  /** The trigger that fired; null for an inline survey. */
  trigger: Trigger | null;
  /** The user's languages for this showing, most preferred first: the
   *  `setLocale` value, else the device's. Read once, so what's shown and what's
   *  reported (`surveyLanguage`) agree. */
  preferredLanguages: readonly string[];
  /** The survey is on screen: queues its impression (`dismissed: false`). */
  shown(): void;
  /** The survey went away. A dismissal re-sends the impression with
   *  `dismissed: true`; answers are sent as a response. Without a result (the
   *  survey never got to show), nothing more is sent. If `shown` was never
   *  called, the impression is sent now, with the final `dismissed`. */
  close(result?: SurveyResult | null): void;
}

type PresentListener = (active: ActiveSurvey) => void;
type ConfigListener = () => void;

interface Presentation {
  survey: Survey;
  trigger: Trigger | null;
  identity: Identity;
  /** The user's languages, read when the survey was handed to the host. */
  preferred: readonly string[];
  /** The language the survey is shown in (API-CONTRACT §Languages). */
  language: string | null;
  /** The impression's clientId, made when the survey is handed to the host. */
  impressionId: string;
  /** When the survey was handed to the host; the impression's time if the host
   *  never reports it shown. */
  presentedAt: Date;
  /** The impression as queued when the survey appeared; re-sent on dismissal. */
  impression: ImpressionInput | null;
  closed: boolean;
}

export class MicroSurveysClient {
  private readonly api: ApiClient;
  private readonly configStore: ConfigStore;
  private readonly identityStore: IdentityStore;
  private readonly triggerStateStore: TriggerStateStore;
  private readonly engine: TriggerEngine;
  private readonly configTTLms: number;
  private readonly refreshOnForeground: boolean;
  private readonly platform: string;
  private readonly osVersion: string | undefined;
  private readonly appVersion: string | undefined;
  private readonly subscribeForeground: (onForeground: () => void) => () => void;
  private readonly subscribeBackground: ((onBackground: () => void) => () => void) | undefined;
  private readonly deviceLanguages: () => string[];
  private readonly eventCounter = new EventCounter();
  private eventCountsTimer: ReturnType<typeof setInterval> | null = null;
  /** Decisions collected while one event is processed, for the live debugger. */
  private collecting: Decision[] | null = null;
  private unsubscribeBackground: (() => void) | null = null;
  /** Mailbox timers, cleared on background and stop. */
  private pendingTimers: ReturnType<typeof setTimeout>[] = [];
  private pendingIntervals: ReturnType<typeof setInterval>[] = [];
  private pendingInFlight = false;

  private readonly presentListeners = new Set<PresentListener>();
  private readonly configListeners = new Set<ConfigListener>();
  private active: Presentation | null = null;
  private started = false;
  /** The app's own language choice (`setLocale`); null follows the device. */
  private localeOverride: string | null = null;
  private unsubscribeForeground: (() => void) | null = null;

  constructor(opts: CreateClientOptions) {
    const kv = opts.storage;
    this.configStore = new ConfigStore(kv);
    this.identityStore = new IdentityStore(kv);
    this.triggerStateStore = new TriggerStateStore(kv);
    this.api = new ApiClient(opts.apiKey, opts.apiBaseURL ?? DEFAULT_BASE_URL, kv);
    this.configTTLms = opts.configTTLms ?? DEFAULT_CONFIG_TTL_MS;
    this.refreshOnForeground = opts.refreshOnForeground ?? true;
    this.platform = opts.platform;
    this.osVersion = opts.osVersion;
    this.appVersion = opts.appVersion;
    this.subscribeForeground = opts.subscribeForeground;
    this.subscribeBackground = opts.subscribeBackground;
    this.deviceLanguages = opts.deviceLanguages ?? deviceLanguages;
    this.engine = new TriggerEngine({
      store: this.triggerStateStore,
      surveysProvider: () => this.configStore.surveys,
      identityProvider: () => this.identityStore.snapshot(),
      onPresent: (survey, trigger, identity) => this.handlePresent(survey, trigger, identity),
      platform: opts.platform,
      onDecision: (d) => this.handleDecision(d),
    });
  }

  // ── Lifecycle ────────────────────────────────────────────────────────────────

  /** Flush any queued ingest, refresh config, wire the foreground refresh
   *  (optional) and the server events mailbox checks. Safe to call once early. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.api.resumeRetry();
    void this.api.flush();
    // Check the server events mailbox once the config says whether there is one.
    void this.refreshConfig().then(() => {
      if (this.started) this.startPendingChecks();
    });
    // Always subscribed: the mailbox is checked on every foreground, whatever the
    // config TTL, and even when `refreshOnForeground` is off.
    this.unsubscribeForeground = this.subscribeForeground(() => {
      // Send ingest queued while offline or in the background.
      void this.api.flush();
      if (this.refreshOnForeground) this.refreshConfigIfStale();
      this.startPendingChecks();
    });
    // The app may be suspended or killed in the background: send what was counted first.
    this.unsubscribeBackground =
      this.subscribeBackground?.(() => {
        this.flushEventCounts();
        this.stopPendingChecks();
      }) ?? null;
    this.eventCountsTimer = setInterval(() => this.flushEventCounts(), EVENT_COUNTS_INTERVAL_MS);
  }

  /** Tear down listeners + pending timers. */
  stop(): void {
    this.engine.stop();
    this.flushEventCounts();
    if (this.eventCountsTimer) clearInterval(this.eventCountsTimer);
    this.eventCountsTimer = null;
    this.stopPendingChecks();
    this.unsubscribeBackground?.();
    this.unsubscribeBackground = null;
    this.unsubscribeForeground?.();
    this.unsubscribeForeground = null;
    // Queued entries stay in the outbox for the next start.
    this.api.cancelRetry();
    this.started = false;
  }

  /** Force an ETag-aware config refresh; keeps the cache on failure. */
  async refreshConfig(): Promise<void> {
    try {
      const result = await this.api.fetchConfig(this.configStore.etag);
      if (result.kind === "config") {
        this.configStore.save(result.rawText, result.etag);
        this.configListeners.forEach((l) => l());
      }
    } catch {
      // Keep the cached config; the SDK still works offline.
    }
  }

  /** Refresh only when the cache is missing or older than the TTL. */
  refreshConfigIfStale(): void {
    const storedAt = this.configStore.storedAt;
    if (storedAt !== null && Date.now() - storedAt < this.configTTLms) return;
    void this.refreshConfig();
  }

  // ── Identity + events ────────────────────────────────────────────────────────

  identify(userId: string | null | undefined, properties?: Record<string, unknown>): void {
    this.identityStore.setUser(userId, properties);
  }

  // ── Language ─────────────────────────────────────────────────────────────────

  /** The language surveys are shown in when the app picks it itself (an in-app
   *  language setting): a BCP 47 tag such as "pt-BR". null or blank goes back to
   *  the device's language. Only surveys with translations change; the rest
   *  show as written. See API-CONTRACT §Languages. */
  setLocale(tag: string | null | undefined): void {
    const trimmed = typeof tag === "string" ? tag.trim() : "";
    this.localeOverride = trimmed || null;
  }

  /** The user's languages, most preferred first: the `setLocale` value, else the device's. */
  preferredLanguages(): string[] {
    return this.localeOverride ? [this.localeOverride] : this.deviceLanguages();
  }

  track(name: string, properties: Record<string, unknown> = {}): void {
    if (this.configStore.eventSignals) {
      this.eventCounter.record(name, properties);
      if (this.eventCounter.size >= MAX_NAMES) this.flushEventCounts();
    }
    this.processEvent(name, properties);
  }

  /** Runs one event through the engine, reporting to the live debugger on test
   *  devices. `occurredAt` (ms epoch) is set for a replayed server event. */
  private processEvent(name: string, properties: Record<string, unknown>, occurredAt?: number): void {
    const eventT = occurredAt === undefined ? undefined : occurredAt / 1000;
    if (!this.isDebugDevice()) {
      this.engine.process(name, properties, eventT);
      return;
    }
    this.collecting = [];
    try {
      this.engine.process(name, properties, eventT);
    } finally {
      const decisions = this.collecting;
      this.collecting = null;
      this.sendDebug(name, debugProperties(properties), decisions, occurredAt);
    }
  }

  // ── Server events mailbox ────────────────────────────────────────────────────

  /** Checks now, then 30 s and 90 s later, every 5 minutes, and every 60 s while
   *  a sequence waits on a server event. Restarts the schedule; no-op unless the
   *  config has `pendingEvents`. */
  private startPendingChecks(): void {
    this.stopPendingChecks();
    if (!this.configStore.pendingEvents) return;
    void this.checkPending();
    for (const ms of PENDING_FOLLOW_UPS_MS) {
      this.pendingTimers.push(setTimeout(() => void this.checkPending(), ms));
    }
    this.pendingIntervals.push(
      setInterval(() => void this.checkPending(), PENDING_INTERVAL_MS),
      setInterval(() => {
        if (this.isWaitingOnServerEvent()) void this.checkPending();
      }, PENDING_WAITING_INTERVAL_MS),
    );
  }

  private stopPendingChecks(): void {
    for (const t of this.pendingTimers) clearTimeout(t);
    for (const t of this.pendingIntervals) clearInterval(t);
    this.pendingTimers = [];
    this.pendingIntervals = [];
  }

  /** Fetches and replays this user's waiting server events. One request at a
   *  time; a full page is followed by one more call. Failures are silent: the
   *  next scheduled check retries. */
  private async checkPending(): Promise<void> {
    if (this.pendingInFlight || !this.configStore.pendingEvents) return;
    const identity = this.identityStore.snapshot();
    const userId = identity.amplitudeUserId ?? identity.hostUserId ?? null;
    const deviceId = identity.amplitudeDeviceId ?? null;
    if (!userId && !deviceId) return;
    this.pendingInFlight = true;
    try {
      for (let call = 0; call < 2; call++) {
        const events = await this.api.fetchPending({ userId, deviceId });
        this.replayPending(events);
        if (events.length < PENDING_PAGE_SIZE) break;
      }
    } catch {
      // Offline or server trouble: the next scheduled check retries.
    } finally {
      this.pendingInFlight = false;
    }
  }

  /** Replays server events like `track`, oldest first, at the time each one
   *  happened. Not counted in event signals: the app didn't send them. */
  private replayPending(events: PendingEvent[]): void {
    const timed = events.map((e) => ({ e, at: Date.parse(e.occurredAt) }));
    timed.sort((a, b) => a.at - b.at);
    for (const { e, at } of timed) this.processEvent(e.name, e.properties, at);
  }

  /** True while a SEQUENCE trigger for the current user has started and its next
   *  step's event arrives by server stream, up to 3 hours after it started. */
  private isWaitingOnServerEvent(): boolean {
    const serverEvents = this.configStore.serverEvents;
    if (serverEvents.length === 0) return false;
    const state = this.triggerStateStore.load(endUserIdOf(this.identityStore.snapshot()));
    const nowT = Date.now() / 1000;
    for (const survey of this.configStore.surveys) {
      for (const trigger of survey.triggers ?? []) {
        if (trigger.type !== "SEQUENCE") continue;
        const record = state.triggers[trigger.id];
        if (!record || record.stepIndex <= 0 || record.startedAt === null) continue;
        if (nowT - record.startedAt > PENDING_WAITING_MAX_SECONDS) continue;
        const steps = [...trigger.steps].sort((a, b) => a.order - b.order);
        const next = steps[Math.min(record.stepIndex, steps.length - 1)];
        if (next && serverEvents.includes(next.event)) return true;
      }
    }
    return false;
  }

  // ── Live debugger ────────────────────────────────────────────────────────────

  /** True when the dashboard picked the current user as a test device. */
  private isDebugDevice(): boolean {
    const users = this.configStore.debugUsers;
    const projectId = this.configStore.projectId;
    if (users.length === 0 || !projectId) return false;
    return users.includes(debugKey(projectId, endUserIdOf(this.identityStore.snapshot())));
  }

  private handleDecision(d: Decision): void {
    if (this.collecting) this.collecting.push(d);
    // Made outside an event (a delayed survey's cap check at fire time): report on its own.
    else if (this.isDebugDevice()) this.sendDebug(null, {}, [d]);
  }

  /** `at` (ms epoch) defaults to now; a replayed server event passes its `occurredAt`. */
  private sendDebug(event: string | null, properties: Record<string, unknown>, decisions: Decision[], at?: number): void {
    const endUserId = endUserIdOf(this.identityStore.snapshot());
    this.api.recordDebug(
      { at: new Date(at ?? Date.now()).toISOString(), event, properties, decisions },
      endUserId,
      { ...this.deviceContext(), sdkVersion: SDK_VERSION },
    );
  }

  /** Uploads the events counted since the last upload (no-op when there are none). */
  flushEventCounts(): void {
    if (this.eventCounter.size === 0) return;
    this.api.recordEventCounts(this.eventCounter.drain(), { ...this.deviceContext(), sdkVersion: SDK_VERSION });
  }

  /** Merge identity forwarded by an analytics SDK (e.g. the Amplitude plugin).
   *  Its user/device id take precedence over `identify()` for `endUserId`. */
  updateAnalyticsIdentity(update: AnalyticsIdentity): void {
    this.identityStore.updateFromAnalytics(update);
  }

  // ── Config accessors (for inline rendering) ──────────────────────────────────

  getTheme(): ProjectTheme | null {
    return this.configStore.theme;
  }

  getSurvey(surveyId: string): Survey | undefined {
    return this.configStore.surveys.find((s) => s.id === surveyId);
  }

  /** Subscribe to config refreshes (e.g. to render an inline survey that wasn't
   *  cached yet). Returns an unsubscribe function. */
  onConfigChange(cb: ConfigListener): () => void {
    this.configListeners.add(cb);
    return () => this.configListeners.delete(cb);
  }

  // ── Presentation ─────────────────────────────────────────────────────────────

  /** Subscribe to auto-triggered surveys. Returns an unsubscribe function. If a
   *  survey is already active, the new subscriber is notified immediately. */
  onPresent(cb: PresentListener): () => void {
    this.presentListeners.add(cb);
    if (this.active && !this.active.closed) cb(this.toActiveSurvey(this.active));
    return () => this.presentListeners.delete(cb);
  }

  private handlePresent(survey: Survey, trigger: Trigger, identity: Identity): void {
    // One survey on screen at a time — drop while one is active.
    if (this.active && !this.active.closed) {
      this.handleDecision({ surveyId: survey.id, triggerId: trigger.id, reason: "another_survey_showing" });
      return;
    }
    this.handleDecision({ surveyId: survey.id, triggerId: trigger.id, reason: "shown" });
    const p = this.newPresentation(survey, trigger, identity);
    this.active = p;
    const active = this.toActiveSurvey(p);
    this.presentListeners.forEach((l) => l(active));
  }

  private newPresentation(survey: Survey, trigger: Trigger | null, identity: Identity, preferred?: readonly string[]): Presentation {
    const languages = preferred ?? this.preferredLanguages();
    return {
      survey,
      trigger,
      identity,
      preferred: languages,
      language: localizeSurvey(survey, languages).language,
      impressionId: uuid(),
      presentedAt: new Date(),
      impression: null,
      closed: false,
    };
  }

  private toActiveSurvey(p: Presentation): ActiveSurvey {
    return {
      survey: p.survey,
      trigger: p.trigger,
      preferredLanguages: p.preferred,
      shown: () => this.markShown(p),
      close: (result?: SurveyResult | null) => {
        if (p.closed) return;
        p.closed = true;
        if (this.active === p) this.active = null;
        if (result) this.recordOutcome(p, result);
      },
    };
  }

  /** Queues the impression the moment the survey is on screen, so it counts even
   *  if the app is killed before the survey closes. */
  private markShown(p: Presentation): void {
    if (p.impression || p.closed) return;
    p.impression = {
      clientId: p.impressionId,
      surveyId: p.survey.id,
      triggerId: p.trigger?.id ?? null,
      endUserId: endUserIdOf(p.identity),
      shownAt: new Date(),
      dismissed: false,
      context: this.deviceContext(p),
    };
    this.api.recordImpression(p.impression);
  }

  /** An **inline** `<MicroSurvey>` (no trigger, no gate, not "the" active survey).
   *  Call `shown` when it renders and `close` with its outcome. `preferred`
   *  defaults to `preferredLanguages()`. */
  presentInline(survey: Survey, preferred?: readonly string[]): ActiveSurvey {
    return this.toActiveSurvey(this.newPresentation(survey, null, this.identityStore.snapshot(), preferred));
  }

  /** Records the outcome of an inline survey in one go, at close. Prefer
   *  `presentInline`, which sends the impression when the survey appears. */
  recordInline(survey: Survey, result: SurveyResult, shownAt: Date): void {
    const p = this.newPresentation(survey, null, this.identityStore.snapshot());
    p.presentedAt = shownAt;
    p.closed = true;
    this.recordOutcome(p, result);
  }

  private recordOutcome(p: Presentation, result: SurveyResult): void {
    let impression = p.impression;
    if (!impression) {
      // Never reported shown: send the impression now, with the final `dismissed`.
      impression = {
        clientId: p.impressionId,
        surveyId: p.survey.id,
        triggerId: p.trigger?.id ?? null,
        endUserId: endUserIdOf(p.identity),
        shownAt: p.presentedAt,
        dismissed: result.dismissed,
        context: this.deviceContext(p),
      };
      this.api.recordImpression(impression);
    } else if (result.dismissed) {
      // Already sent as shown: the same impression again, now dismissed. The
      // server updates the one it has (same clientId).
      this.api.recordImpression({ ...impression, dismissed: true });
    }
    // A pure dismissal (no answers) is an impression, NOT a response — don't
    // inflate the response count. Partial multi-step answers still count.
    if (result.completed || result.answers.length > 0) {
      this.api.recordResponse({
        surveyId: p.survey.id,
        endUserId: impression.endUserId,
        completed: result.completed,
        submittedAt: new Date(),
        userProps: p.identity.userProperties,
        impressionId: p.impressionId,
        triggerId: p.trigger?.id ?? null,
        context: impression.context,
        answers: result.answers,
      });
    }
  }

  /** Where this showing happened. Outside a showing the language is read at
   *  record time: the user can change it while the app runs. A showing reports
   *  the languages it was shown for, and the language it was shown in. */
  private deviceContext(p?: Presentation): DeviceContext {
    const preferred = p?.preferred ?? this.preferredLanguages();
    const context: DeviceContext = { platform: this.platform, appVersion: this.appVersion, osVersion: this.osVersion, locale: preferred[0] };
    // Only the app knows its own language on React Native: when it told us.
    const appLanguage = this.localeOverride ? normalizeLanguage(this.localeOverride) : null;
    if (appLanguage) context.appLanguage = appLanguage;
    if (p?.language) context.surveyLanguage = p.language;
    return context;
  }
}

/** Creates and returns a `MicroSurveysClient`. Call `start()` to begin. */
export function createClient(opts: CreateClientOptions): MicroSurveysClient {
  return new MicroSurveysClient(opts);
}
