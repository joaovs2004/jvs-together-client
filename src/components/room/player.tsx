import { useCallback, useEffect, useRef, useState } from 'react';
import { ReadyState } from 'react-use-websocket';
import { useWebSocketContext } from '@/websocket-context';
import {
  clampPlaybackRate,
  computeExpectedTime,
  evaluateDrift,
  isSyncStateMessage,
  PlaybackStatus,
  TimestampedSyncState,
} from '@/lib/sync';

interface YouTubeVideoLoadOptions {
  videoId: string;
  startSeconds?: number;
}

interface YouTubePlayerInstance {
  loadVideoById: (options: string | YouTubeVideoLoadOptions) => void;
  cueVideoById: (options: string | YouTubeVideoLoadOptions) => void;
  playVideo: () => void;
  pauseVideo: () => void;
  seekTo: (seconds: number, allowSeekAhead?: boolean) => void;
  setPlaybackRate: (rate: number) => void;
  getCurrentTime: () => number;
  getDuration: () => number;
  getPlayerState: () => number;
  getPlaybackRate: () => number;
  mute: () => void;
  unMute: () => void;
  isMuted: () => boolean;
  destroy: () => void;
}

interface YouTubeApi {
  Player: new (
    element: HTMLElement,
    options: {
      videoId: string;
      playerVars: Record<string, string | number>;
      events: {
        onReady: (event: { target: YouTubePlayerInstance }) => void;
        onStateChange: (event: { target: YouTubePlayerInstance; data: number }) => void;
      };
    }
  ) => YouTubePlayerInstance;
  PlayerState: {
    UNSTARTED: number;
    ENDED: number;
    PLAYING: number;
    PAUSED: number;
    BUFFERING: number;
    CUED: number;
  };
}

interface PendingPausedSeek {
  videoId: string;
  targetTime: number;
  wasMuted: boolean;
}

declare global {
  interface Window {
    YT?: YouTubeApi;
    onYouTubeIframeAPIReady?: () => void;
  }
}

const YT_STATE = {
  UNSTARTED: -1,
  ENDED: 0,
  PLAYING: 1,
  PAUSED: 2,
  BUFFERING: 3,
  CUED: 5,
} as const;

const INITIAL_VIDEO_ID = 'LXb3EKWsInQ';
const SOFT_CATCHUP_RESET_MS = 2800;
const BUFFER_REALIGN_DRIFT_SEC = 0.75;
const BUFFER_REALIGN_DURATION_MS = 800;
const BUFFER_REQUEST_SYNC_DURATION_MS = 3000;
const PAUSED_SEEK_FALLBACK_TIMEOUT_MS = 3500;
const ENDED_END_TOLERANCE_SEC = 1.5;

function loadYouTubeApi(): Promise<YouTubeApi> {
  if (window.YT && typeof window.YT.Player === 'function') {
    return Promise.resolve(window.YT);
  }
  return new Promise((resolve) => {
    const previousCallback = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      previousCallback?.();
      if (window.YT) resolve(window.YT);
    };
    if (!document.querySelector('script[src="https://www.youtube.com/iframe_api"]')) {
      const script = document.createElement('script');
      script.src = 'https://www.youtube.com/iframe_api';
      document.head.appendChild(script);
    }
  });
}

function safeCurrentTime(player: YouTubePlayerInstance): number {
  try {
    const t = player.getCurrentTime();
    return Number.isFinite(t) ? Math.max(0, t) : 0;
  } catch {
    return 0;
  }
}

function safeDuration(player: YouTubePlayerInstance): number {
  try {
    const d = player.getDuration();
    return Number.isFinite(d) && d > 0 ? d : 0;
  } catch {
    return 0;
  }
}

function safePlayerState(player: YouTubePlayerInstance): number {
  try {
    return player.getPlayerState();
  } catch {
    return YT_STATE.UNSTARTED;
  }
}

function safePlaybackRate(player: YouTubePlayerInstance): number {
  try {
    const rate = player.getPlaybackRate();
    return Number.isFinite(rate) && rate > 0 ? rate : 1;
  } catch {
    return 1;
  }
}

function safeIsMuted(player: YouTubePlayerInstance): boolean {
  try {
    return player.isMuted();
  } catch {
    return false;
  }
}

function safeMute(player: YouTubePlayerInstance): void {
  try {
    player.mute();
  } catch {
    // Ignore iframe mute errors
  }
}

function safeUnMute(player: YouTubePlayerInstance): void {
  try {
    player.unMute();
  } catch {
    // Ignore iframe unmute errors
  }
}

export default function Player({ room_id }: { room_id: string }) {
  const mountRef = useRef<HTMLDivElement>(null);
  const playerRef = useRef<YouTubePlayerInstance | null>(null);
  const readyRef = useRef(false);

  const currentVideoIdRef = useRef(INITIAL_VIDEO_ID);
  const latestSyncRef = useRef<TimestampedSyncState | null>(null);
  const lastAppliedVersionRef = useRef(-1);

  // Programmatic event suppression guards to prevent WebSocket echo loops
  const isApplyingRemoteRef = useRef(false);
  const suppressPlayPauseUntilRef = useRef(0);
  const suppressSeekUntilRef = useRef(0);
  const suppressRateUntilRef = useRef(0);

  // Muted load-and-pause tracker so late-joiners jump visually to the exact paused timestamp
  const pendingPausedSeekRef = useRef<PendingPausedSeek | null>(null);
  const pendingPausedSeekTimerRef = useRef<number | null>(null);
  const lastEndedPauseSentAtRef = useRef(0);

  // Authoritative expectation and local playback telemetry
  const expectedStatusRef = useRef<PlaybackStatus>('PAUSED');
  const baseRateRef = useRef(1);
  const activeCatchupRateRef = useRef<number | null>(null);
  const catchupResetTimerRef = useRef<number | null>(null);
  const lastTimeRef = useRef(0);
  const lastSamplePerfRef = useRef(performance.now());
  const lastPlayerStateRef = useRef<number>(YT_STATE.UNSTARTED);

  // Buffering tracking
  const bufferingStartedAtRef = useRef<number | null>(null);
  const bufferingStartVideoTimeRef = useRef(0);

  const [isReady, setIsReady] = useState(false);

  const { sendMessage, readyState, subscribe, getLatestSyncState, getLatencyMs } =
    useWebSocketContext();

  const clearCatchupTimer = useCallback(() => {
    if (catchupResetTimerRef.current !== null) {
      window.clearTimeout(catchupResetTimerRef.current);
      catchupResetTimerRef.current = null;
    }
  }, []);

  const clearPendingPausedSeekTimer = useCallback(() => {
    if (pendingPausedSeekTimerRef.current !== null) {
      window.clearTimeout(pendingPausedSeekTimerRef.current);
      pendingPausedSeekTimerRef.current = null;
    }
  }, []);

  const cancelPendingPausedSeek = useCallback(
    (player?: YouTubePlayerInstance | null) => {
      clearPendingPausedSeekTimer();
      const pending = pendingPausedSeekRef.current;
      pendingPausedSeekRef.current = null;
      if (pending && !pending.wasMuted) {
        const target = player ?? playerRef.current;
        if (target) safeUnMute(target);
      }
    },
    [clearPendingPausedSeekTimer]
  );

  const setPlayerRateSafely = useCallback(
    (player: YouTubePlayerInstance, rate: number, isCatchup: boolean) => {
      const clamped = clampPlaybackRate(rate);
      const current = safePlaybackRate(player);
      if (Math.abs(current - clamped) < 0.01) {
        if (!isCatchup) activeCatchupRateRef.current = null;
        return;
      }

      suppressRateUntilRef.current = performance.now() + 1400;
      player.setPlaybackRate(clamped);

      if (isCatchup) {
        // Verify YouTube did not snap our subtle 5% catch-up to a jarring discrete step (e.g. 1.25x).
        const applied = safePlaybackRate(player);
        if (Math.abs(applied - clamped) > 0.12) {
          suppressRateUntilRef.current = performance.now() + 1400;
          player.setPlaybackRate(baseRateRef.current);
          activeCatchupRateRef.current = null;
          clearCatchupTimer();
          return;
        }
        activeCatchupRateRef.current = applied;
        clearCatchupTimer();
        catchupResetTimerRef.current = window.setTimeout(() => {
          catchupResetTimerRef.current = null;
          activeCatchupRateRef.current = null;
          const activePlayer = playerRef.current;
          if (!readyRef.current || !activePlayer) return;
          suppressRateUntilRef.current = performance.now() + 1200;
          activePlayer.setPlaybackRate(baseRateRef.current);
        }, SOFT_CATCHUP_RESET_MS);
      } else {
        activeCatchupRateRef.current = null;
        clearCatchupTimer();
      }
    },
    [clearCatchupTimer]
  );

  /**
   * Loads a video muted at `targetTime` so YouTube actually decodes the frame and updates
   * the visible timeline even under strict browser autoplay policies, then immediately pauses
   * and restores the previous mute state inside `onStateChange(PLAYING)`.
   */
  const loadAndPauseAt = useCallback(
    (
      player: YouTubePlayerInstance,
      targetVideoId: string,
      targetTime: number,
      targetRate: number
    ) => {
      const existing = pendingPausedSeekRef.current;
      if (
        existing &&
        existing.videoId === targetVideoId &&
        Math.abs(existing.targetTime - targetTime) < 0.75
      ) {
        return;
      }

      const wasMuted = existing ? existing.wasMuted : safeIsMuted(player);
      clearPendingPausedSeekTimer();
      pendingPausedSeekRef.current = {
        videoId: targetVideoId,
        targetTime,
        wasMuted,
      };

      const now = performance.now();
      suppressPlayPauseUntilRef.current = now + PAUSED_SEEK_FALLBACK_TIMEOUT_MS;
      suppressSeekUntilRef.current = now + PAUSED_SEEK_FALLBACK_TIMEOUT_MS;
      suppressRateUntilRef.current = now + 2000;

      if (!wasMuted) {
        safeMute(player);
      }

      player.loadVideoById({ videoId: targetVideoId, startSeconds: targetTime });
      if (Math.abs(safePlaybackRate(player) - targetRate) >= 0.01) {
        player.setPlaybackRate(targetRate);
      }

      lastTimeRef.current = targetTime;
      lastSamplePerfRef.current = now;

      pendingPausedSeekTimerRef.current = window.setTimeout(() => {
        pendingPausedSeekTimerRef.current = null;
        const pending = pendingPausedSeekRef.current;
        pendingPausedSeekRef.current = null;
        const activePlayer = playerRef.current;
        if (!pending || !activePlayer || !readyRef.current) return;

        isApplyingRemoteRef.current = true;
        try {
          if (expectedStatusRef.current === 'PAUSED') {
            suppressPlayPauseUntilRef.current = performance.now() + 1400;
            activePlayer.pauseVideo();
          }
          if (!pending.wasMuted) {
            safeUnMute(activePlayer);
          }
        } finally {
          isApplyingRemoteRef.current = false;
        }
      }, PAUSED_SEEK_FALLBACK_TIMEOUT_MS);
    },
    [clearPendingPausedSeekTimer]
  );

  const applySyncState = useCallback(
    (snapshot: TimestampedSyncState, forceOverride = false) => {
      const { state } = snapshot;

      const isResyncReason = state.reason === 'JOIN' || state.reason === 'REQUEST_SYNC';
      if (!forceOverride && !isResyncReason && state.version < lastAppliedVersionRef.current) {
        return;
      }

      latestSyncRef.current = snapshot;
      lastAppliedVersionRef.current = state.version;

      if (!state.videoId) {
        return;
      }

      const player = playerRef.current;
      if (!readyRef.current || !player) {
        return;
      }

      const now = performance.now();
      const expectedTime = computeExpectedTime(snapshot, now);
      const targetBaseRate = clampPlaybackRate(state.playbackRate);
      baseRateRef.current = targetBaseRate;
      expectedStatusRef.current = state.status;

      isApplyingRemoteRef.current = true;
      try {
        if (state.status === 'PLAYING' && pendingPausedSeekRef.current) {
          cancelPendingPausedSeek(player);
        }

        // 1. Video changed or initial room video differs from currently loaded video
        if (state.videoId !== currentVideoIdRef.current) {
          currentVideoIdRef.current = state.videoId;
          clearCatchupTimer();
          activeCatchupRateRef.current = null;
          bufferingStartedAtRef.current = null;

          if (state.status === 'PLAYING') {
            cancelPendingPausedSeek(player);
            suppressPlayPauseUntilRef.current = now + 2000;
            suppressSeekUntilRef.current = now + 2200;
            suppressRateUntilRef.current = now + 1800;
            player.loadVideoById({ videoId: state.videoId, startSeconds: expectedTime });
            if (Math.abs(safePlaybackRate(player) - targetBaseRate) >= 0.01) {
              player.setPlaybackRate(targetBaseRate);
            }
            lastTimeRef.current = expectedTime;
            lastSamplePerfRef.current = now;
          } else if (expectedTime > 0.5) {
            loadAndPauseAt(player, state.videoId, expectedTime, targetBaseRate);
          } else {
            cancelPendingPausedSeek(player);
            suppressPlayPauseUntilRef.current = now + 1800;
            suppressSeekUntilRef.current = now + 1800;
            suppressRateUntilRef.current = now + 1800;
            player.cueVideoById({ videoId: state.videoId, startSeconds: 0 });
            if (Math.abs(safePlaybackRate(player) - targetBaseRate) >= 0.01) {
              player.setPlaybackRate(targetBaseRate);
            }
            lastTimeRef.current = 0;
            lastSamplePerfRef.current = now;
          }
          return;
        }

        // 2. Same video: handle ENDED and unstarted/cued paused states before general drift logic
        const currentTime = safeCurrentTime(player);
        const duration = safeDuration(player);
        const playerState = safePlayerState(player);
        const isNotStartedYet = playerState === YT_STATE.UNSTARTED || playerState === YT_STATE.CUED;

        // Prevent replay-to-0:00 and play/pause loops when the video has already ended
        if (playerState === YT_STATE.ENDED) {
          const isAtEnd = duration > 0 && expectedTime >= duration - ENDED_END_TOLERANCE_SEC;
          if (isAtEnd) {
            if (state.status === 'PLAYING' && now - lastEndedPauseSentAtRef.current > 2000) {
              lastEndedPauseSentAtRef.current = now;
              expectedStatusRef.current = 'PAUSED';
              sendMessage(
                JSON.stringify({
                  type: 'PAUSE',
                  roomId: room_id,
                  videoId: currentVideoIdRef.current,
                  videoTime: duration,
                  ended: true,
                })
              );
            }
            lastTimeRef.current = duration || currentTime;
            lastSamplePerfRef.current = now;
            return;
          }

          // Room moved to an earlier position while this player was at ENDED
          if (state.status === 'PAUSED') {
            loadAndPauseAt(player, state.videoId, expectedTime, targetBaseRate);
            return;
          }
        }

        // If a paused load-and-seek is already in flight, let it complete unless target jumped significantly
        if (pendingPausedSeekRef.current && state.status === 'PAUSED') {
          if (Math.abs(pendingPausedSeekRef.current.targetTime - expectedTime) > 1.0) {
            loadAndPauseAt(player, state.videoId, expectedTime, targetBaseRate);
          }
          return;
        }

        // Late-join (or paused seek before first play) when player is still UNSTARTED/CUED
        if (state.status === 'PAUSED' && isNotStartedYet) {
          if (expectedTime > 0.5) {
            loadAndPauseAt(player, state.videoId, expectedTime, targetBaseRate);
          } else {
            setPlayerRateSafely(player, targetBaseRate, false);
          }
          return;
        }

        const clampedExpectedTime =
          duration > 0 ? Math.min(expectedTime, Math.max(0, duration - 0.1)) : expectedTime;

        const decision = evaluateDrift({
          currentTime,
          expectedTime: clampedExpectedTime,
          status: state.status,
          baseRate: targetBaseRate,
          forceSync: forceOverride || state.forceSync,
          reason: state.reason,
        });

        if (decision.kind === 'HARD_SEEK') {
          suppressSeekUntilRef.current = now + 1800;
          suppressPlayPauseUntilRef.current = now + 1400;
          player.seekTo(decision.targetTime, true);
          lastTimeRef.current = decision.targetTime;
          lastSamplePerfRef.current = now;
          setPlayerRateSafely(player, decision.targetRate, false);
        } else if (decision.kind === 'ADJUST_RATE') {
          setPlayerRateSafely(player, decision.targetRate, true);
        } else if (
          activeCatchupRateRef.current !== null ||
          Math.abs(safePlaybackRate(player) - decision.targetRate) >= 0.01
        ) {
          setPlayerRateSafely(player, decision.targetRate, false);
        }

        // 3. Enforce playback status (PLAYING vs PAUSED)
        if (state.status === 'PLAYING') {
          if (playerState !== YT_STATE.PLAYING && playerState !== YT_STATE.BUFFERING) {
            suppressPlayPauseUntilRef.current = now + 1500;
            player.playVideo();
          }
        } else if (
          decision.kind === 'HARD_SEEK' ||
          playerState === YT_STATE.PLAYING ||
          playerState === YT_STATE.BUFFERING
        ) {
          suppressPlayPauseUntilRef.current = now + 1500;
          player.pauseVideo();
        }
      } finally {
        isApplyingRemoteRef.current = false;
      }
    },
    [
      room_id,
      sendMessage,
      clearCatchupTimer,
      cancelPendingPausedSeek,
      loadAndPauseAt,
      setPlayerRateSafely,
    ]
  );

  // Reset version watermark on reconnect so fresh server state is always accepted
  useEffect(() => {
    if (readyState === ReadyState.OPEN) {
      lastAppliedVersionRef.current = -1;
    }
  }, [readyState]);

  // Subscribe to every incoming WebSocket message (immune to React batching drops)
  useEffect(() => {
    return subscribe((message, receivedAtPerfMs) => {
      if (isSyncStateMessage(message)) {
        applySyncState({
          state: message,
          receivedAtPerfMs,
          latencyMs: getLatencyMs(),
        });
      }
    });
  }, [subscribe, applySyncState, getLatencyMs]);

  // Mount YouTube IFrame Player
  useEffect(() => {
    let cancelled = false;

    loadYouTubeApi().then((api) => {
      if (cancelled || !mountRef.current) return;

      const pendingInitial = getLatestSyncState();
      const initialId = pendingInitial?.state.videoId || INITIAL_VIDEO_ID;
      currentVideoIdRef.current = initialId;

      const player = new api.Player(mountRef.current, {
        videoId: initialId,
        playerVars: {
          controls: 1,
          enablejsapi: 1,
          origin: window.location.origin,
          playsinline: 1,
        },
        events: {
          onReady: (event) => {
            if (cancelled) return;
            playerRef.current = event.target;
            readyRef.current = true;
            setIsReady(true);
            lastTimeRef.current = safeCurrentTime(event.target);
            lastSamplePerfRef.current = performance.now();

            const latest = latestSyncRef.current ?? getLatestSyncState();
            if (latest && latest.state.videoId) {
              applySyncState(latest, true);
            } else {
              sendMessage(JSON.stringify({ type: 'REQUEST_SYNC', roomId: room_id }));
            }
          },
          onStateChange: (event) => {
            const prevState = lastPlayerStateRef.current;
            const nextState = event.data;
            lastPlayerStateRef.current = nextState;

            if (isApplyingRemoteRef.current) {
              return;
            }

            const now = performance.now();
            const currentTime = safeCurrentTime(event.target);

            // Complete our muted load-and-pause seek as soon as YouTube renders the target frame
            if (pendingPausedSeekRef.current) {
              if (nextState === YT_STATE.PLAYING || nextState === YT_STATE.ENDED) {
                const pending = pendingPausedSeekRef.current;
                clearPendingPausedSeekTimer();
                pendingPausedSeekRef.current = null;

                isApplyingRemoteRef.current = true;
                try {
                  if (expectedStatusRef.current === 'PAUSED' && nextState === YT_STATE.PLAYING) {
                    suppressPlayPauseUntilRef.current = now + 1800;
                    suppressSeekUntilRef.current = now + 1800;
                    if (Math.abs(currentTime - pending.targetTime) > 0.75) {
                      event.target.seekTo(pending.targetTime, true);
                    }
                    event.target.pauseVideo();
                  }
                  lastTimeRef.current = nextState === YT_STATE.ENDED ? (safeDuration(event.target) || pending.targetTime) : pending.targetTime;
                  lastSamplePerfRef.current = now;
                  if (!pending.wasMuted) {
                    safeUnMute(event.target);
                  }
                } finally {
                  isApplyingRemoteRef.current = false;
                }
              }
              return;
            }

            // Track local buffering start without broadcasting spurious state changes
            if (nextState === YT_STATE.BUFFERING) {
              if (bufferingStartedAtRef.current === null) {
                bufferingStartedAtRef.current = now;
                bufferingStartVideoTimeRef.current = lastTimeRef.current;
              }
              return;
            }

            if (nextState === YT_STATE.PLAYING) {
              const wasBuffering =
                prevState === YT_STATE.BUFFERING && bufferingStartedAtRef.current !== null;
              const bufferDurationMs =
                bufferingStartedAtRef.current !== null ? now - bufferingStartedAtRef.current : 0;
              const preBufferVideoTime = bufferingStartVideoTimeRef.current;
              bufferingStartedAtRef.current = null;

              if (wasBuffering) {
                // Distinguish a user timeline scrub or replay (time jumped while buffering) from a network stall
                if (
                  now > suppressSeekUntilRef.current &&
                  Math.abs(currentTime - preBufferVideoTime) > 2.0
                ) {
                  lastTimeRef.current = currentTime;
                  lastSamplePerfRef.current = now;
                  suppressSeekUntilRef.current = now + 1000;
                  expectedStatusRef.current = 'PLAYING';
                  sendMessage(
                    JSON.stringify({
                      type: 'SEEK',
                      roomId: room_id,
                      videoId: currentVideoIdRef.current,
                      videoTime: currentTime,
                      status: 'PLAYING',
                    })
                  );
                  return;
                }

                // Network stall recovery: realign to the latest authoritative SYNC_STATE
                if (expectedStatusRef.current === 'PLAYING' && latestSyncRef.current) {
                  const expectedTime = computeExpectedTime(latestSyncRef.current, now);
                  const driftAfterBuffer = Math.abs(currentTime - expectedTime);
                  lastTimeRef.current = currentTime;
                  lastSamplePerfRef.current = now;

                  if (
                    driftAfterBuffer > BUFFER_REALIGN_DRIFT_SEC ||
                    bufferDurationMs > BUFFER_REALIGN_DURATION_MS
                  ) {
                    applySyncState(latestSyncRef.current, true);
                  }
                  if (bufferDurationMs > BUFFER_REQUEST_SYNC_DURATION_MS) {
                    sendMessage(JSON.stringify({ type: 'REQUEST_SYNC', roomId: room_id }));
                  }
                  return;
                }
              }

              // Ignore confirmation of our own programmatic play/seek/load
              if (now < suppressPlayPauseUntilRef.current && expectedStatusRef.current === 'PLAYING') {
                lastTimeRef.current = currentTime;
                lastSamplePerfRef.current = now;
                return;
              }

              if (expectedStatusRef.current !== 'PLAYING') {
                expectedStatusRef.current = 'PLAYING';
                lastTimeRef.current = currentTime;
                lastSamplePerfRef.current = now;
                sendMessage(
                  JSON.stringify({
                    type: 'PLAY',
                    roomId: room_id,
                    videoId: currentVideoIdRef.current,
                    videoTime: currentTime,
                    playbackRate: baseRateRef.current,
                  })
                );
              }
              return;
            }

            if (nextState === YT_STATE.PAUSED) {
              bufferingStartedAtRef.current = null;

              // Ignore confirmation of our own programmatic pause
              if (now < suppressPlayPauseUntilRef.current && expectedStatusRef.current === 'PAUSED') {
                lastTimeRef.current = currentTime;
                lastSamplePerfRef.current = now;
                return;
              }

              // Avoid emitting PAUSE on initial cue/unstarted transitions when room is already PAUSED
              if (
                expectedStatusRef.current === 'PAUSED' &&
                (prevState === YT_STATE.UNSTARTED || prevState === YT_STATE.CUED)
              ) {
                return;
              }

              if (expectedStatusRef.current !== 'PAUSED') {
                clearCatchupTimer();
                activeCatchupRateRef.current = null;
                expectedStatusRef.current = 'PAUSED';
                lastTimeRef.current = currentTime;
                lastSamplePerfRef.current = now;
                sendMessage(
                  JSON.stringify({
                    type: 'PAUSE',
                    roomId: room_id,
                    videoId: currentVideoIdRef.current,
                    videoTime: currentTime,
                  })
                );
              }
              return;
            }

            if (nextState === YT_STATE.ENDED) {
              clearCatchupTimer();
              activeCatchupRateRef.current = null;
              bufferingStartedAtRef.current = null;
              const endTime = safeDuration(event.target) || currentTime;
              lastTimeRef.current = endTime;
              lastSamplePerfRef.current = now;

              if (expectedStatusRef.current === 'PLAYING') {
                expectedStatusRef.current = 'PAUSED';
                suppressPlayPauseUntilRef.current = now + 1500;
                lastEndedPauseSentAtRef.current = now;
                sendMessage(
                  JSON.stringify({
                    type: 'PAUSE',
                    roomId: room_id,
                    videoId: currentVideoIdRef.current,
                    videoTime: endTime,
                    ended: true,
                  })
                );
              }
            }
          },
        },
      });

      playerRef.current = player;
    });

    return () => {
      cancelled = true;
      clearCatchupTimer();
      clearPendingPausedSeekTimer();
      pendingPausedSeekRef.current = null;
      playerRef.current?.destroy();
      playerRef.current = null;
      readyRef.current = false;
    };
  }, [
    room_id,
    sendMessage,
    applySyncState,
    clearCatchupTimer,
    clearPendingPausedSeekTimer,
    getLatestSyncState,
  ]);

  // Monitor native YouTube timeline seeks, user speed changes, and smooth catch-up completion
  useEffect(() => {
    const timer = window.setInterval(() => {
      const player = playerRef.current;
      if (!readyRef.current || !player || isApplyingRemoteRef.current || pendingPausedSeekRef.current) {
        return;
      }

      const now = performance.now();
      const playerState = safePlayerState(player);
      const currentTime = safeCurrentTime(player);
      const currentRate = safePlaybackRate(player);

      // End gentle drift catch-up as soon as we're closely aligned
      if (
        activeCatchupRateRef.current !== null &&
        latestSyncRef.current &&
        playerState === YT_STATE.PLAYING
      ) {
        const expectedTime = computeExpectedTime(latestSyncRef.current, now);
        if (Math.abs(currentTime - expectedTime) < 0.25) {
          setPlayerRateSafely(player, baseRateRef.current, false);
        }
      }

      // Detect user seeks on YouTube's native timeline while ignoring normal playback progress
      if (playerState === YT_STATE.PLAYING || playerState === YT_STATE.PAUSED) {
        const dtSec = Math.max(0, (now - lastSamplePerfRef.current) / 1000);
        const expectedLocalTime =
          playerState === YT_STATE.PLAYING
            ? lastTimeRef.current + dtSec * currentRate
            : lastTimeRef.current;

        if (
          Math.abs(currentTime - expectedLocalTime) > 1.8 &&
          now > suppressSeekUntilRef.current
        ) {
          suppressSeekUntilRef.current = now + 1000;
          sendMessage(
            JSON.stringify({
              type: 'SEEK',
              roomId: room_id,
              videoId: currentVideoIdRef.current,
              videoTime: currentTime,
            })
          );
        }
      }

      // Detect genuine user playback rate changes (ignoring our temporary soft catch-up rate)
      const expectedRate = activeCatchupRateRef.current ?? baseRateRef.current;
      if (Math.abs(currentRate - expectedRate) > 0.01 && now > suppressRateUntilRef.current) {
        clearCatchupTimer();
        activeCatchupRateRef.current = null;
        baseRateRef.current = currentRate;
        sendMessage(
          JSON.stringify({
            type: 'SET_PLAYBACK_RATE',
            roomId: room_id,
            videoId: currentVideoIdRef.current,
            playbackRate: currentRate,
            videoTime: currentTime,
          })
        );
      }

      if (playerState === YT_STATE.PLAYING || playerState === YT_STATE.PAUSED) {
        lastTimeRef.current = currentTime;
        lastSamplePerfRef.current = now;
      }
    }, 450);

    return () => window.clearInterval(timer);
  }, [room_id, sendMessage, clearCatchupTimer, setPlayerRateSafely]);

  return (
    <section className="player-panel" aria-label="YouTube player">
      <div className="player-frame">
        <div ref={mountRef} className="youtube-player" />
        {!isReady && <div className="player-loading">Carregando vídeo…</div>}
      </div>
    </section>
  );
}
