export type PlaybackStatus = 'PLAYING' | 'PAUSED';

export type SyncReason =
  | 'JOIN'
  | 'PERIODIC'
  | 'REQUEST_SYNC'
  | 'PLAY'
  | 'PAUSE'
  | 'SEEK'
  | 'RATE_CHANGE'
  | 'VIDEO_CHANGE';

export interface SyncStateMessage {
  type: 'SYNC_STATE';
  roomId: string;
  videoId: string;
  videoUrl?: string;
  status: PlaybackStatus;
  videoTime: number;
  lastUpdatedAt: number;
  serverTime: number;
  playbackRate: number;
  version: number;
  forceSync: boolean;
  reason: SyncReason;
}

export interface TimestampedSyncState {
  state: SyncStateMessage;
  receivedAtPerfMs: number;
  latencyMs: number;
}

export type DriftDecision =
  | { kind: 'NONE'; targetRate: number }
  | { kind: 'ADJUST_RATE'; targetRate: number }
  | { kind: 'HARD_SEEK'; targetTime: number; targetRate: number };

export const SMALL_DRIFT_TOLERANCE_SEC = 0.5;
export const HARD_SEEK_DRIFT_THRESHOLD_SEC = 2.0;
export const FORCE_SYNC_SEEK_TOLERANCE_SEC = 0.35;
export const SOFT_CATCHUP_DELTA = 0.05;
export const MAX_ONE_WAY_LATENCY_MS = 1500;

export function clampPlaybackRate(rate: number): number {
  if (!Number.isFinite(rate)) return 1;
  return Math.max(0.25, Math.min(2.0, rate));
}

export function isSyncStateMessage(value: unknown): value is SyncStateMessage {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.type === 'SYNC_STATE' &&
    typeof candidate.videoId === 'string' &&
    (candidate.status === 'PLAYING' || candidate.status === 'PAUSED') &&
    typeof candidate.videoTime === 'number' &&
    typeof candidate.playbackRate === 'number'
  );
}

/**
 * Calculates the exact expected playback position in seconds at `nowPerfMs`,
 * accounting for elapsed local monotonic time since receipt plus estimated one-way latency.
 */
export function computeExpectedTime(
  snapshot: TimestampedSyncState,
  nowPerfMs: number = performance.now()
): number {
  const { state, receivedAtPerfMs, latencyMs } = snapshot;
  const baseTime = Math.max(0, state.videoTime);
  if (state.status !== 'PLAYING') {
    return baseTime;
  }
  const safeLatencyMs = Math.max(0, Math.min(latencyMs, MAX_ONE_WAY_LATENCY_MS));
  const elapsedSec = Math.max(0, (nowPerfMs - receivedAtPerfMs + safeLatencyMs) / 1000);
  return Math.max(0, baseTime + elapsedSec * clampPlaybackRate(state.playbackRate));
}

/**
 * Decides how to reconcile the local player with the authoritative room state:
 * - Explicit events (`forceSync`): seek immediately when outside tight tolerance.
 * - Periodic sync with drift < 0.5s: ignore and restore normal playback rate.
 * - Periodic sync with 0.5s <= drift <= 2.0s while PLAYING: nudge playbackRate smoothly (+/- 5%).
 * - Periodic sync with drift > 2.0s: perform immediate hard seek.
 */
export function evaluateDrift(params: {
  currentTime: number;
  expectedTime: number;
  status: PlaybackStatus;
  baseRate: number;
  forceSync: boolean;
  reason: SyncReason;
}): DriftDecision {
  const { currentTime, expectedTime, status, forceSync, reason } = params;
  const baseRate = clampPlaybackRate(params.baseRate);
  const signedDrift = currentTime - expectedTime; // > 0 ahead, < 0 behind
  const absDrift = Math.abs(signedDrift);

  if (forceSync) {
    if (
      reason === 'SEEK' ||
      reason === 'VIDEO_CHANGE' ||
      reason === 'JOIN' ||
      absDrift > FORCE_SYNC_SEEK_TOLERANCE_SEC
    ) {
      return { kind: 'HARD_SEEK', targetTime: expectedTime, targetRate: baseRate };
    }
    return { kind: 'NONE', targetRate: baseRate };
  }

  if (status === 'PAUSED') {
    if (absDrift > SMALL_DRIFT_TOLERANCE_SEC) {
      return { kind: 'HARD_SEEK', targetTime: expectedTime, targetRate: baseRate };
    }
    return { kind: 'NONE', targetRate: baseRate };
  }

  if (absDrift > HARD_SEEK_DRIFT_THRESHOLD_SEC) {
    return { kind: 'HARD_SEEK', targetTime: expectedTime, targetRate: baseRate };
  }

  if (absDrift >= SMALL_DRIFT_TOLERANCE_SEC) {
    const multiplier = signedDrift < 0 ? 1 + SOFT_CATCHUP_DELTA : 1 - SOFT_CATCHUP_DELTA;
    const adjusted = Number(clampPlaybackRate(baseRate * multiplier).toFixed(2));
    return { kind: 'ADJUST_RATE', targetRate: adjusted };
  }

  return { kind: 'NONE', targetRate: baseRate };
}
