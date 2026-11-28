import { useEffect, useRef, useState } from 'react';
import { useWebSocketContext } from '@/websocket-context';

interface YouTubePlayerInstance {
  loadVideoById: (videoId: string) => void;
  playVideo: () => void;
  pauseVideo: () => void;
  seekTo: (seconds: number, allowSeekAhead?: boolean) => void;
  setPlaybackRate: (rate: number) => void;
  getCurrentTime: () => number;
  getPlayerState: () => number;
  getPlaybackRate: () => number;
  destroy: () => void;
}

interface YouTubeApi {
  Player: new (element: HTMLElement, options: {
    videoId: string;
    playerVars: Record<string, string | number>;
    events: {
      onReady: (event: { target: YouTubePlayerInstance }) => void;
      onStateChange: (event: { target: YouTubePlayerInstance; data: number }) => void;
    };
  }) => YouTubePlayerInstance;
  PlayerState: { PLAYING: number };
}

declare global {
  interface Window {
    YT?: YouTubeApi;
    onYouTubeIframeAPIReady?: () => void;
  }
}

const initialVideoId = 'LXb3EKWsInQ';

function extractVideoId(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.hostname === 'youtu.be') return parsed.pathname.slice(1) || null;
    if (parsed.hostname.endsWith('youtube.com')) {
      if (parsed.pathname === '/watch') return parsed.searchParams.get('v');
      const parts = parsed.pathname.split('/').filter(Boolean);
      if (['embed', 'shorts', 'live'].includes(parts[0])) return parts[1] || null;
    }
  } catch {
    return null;
  }
  return null;
}

function loadYouTubeApi(): Promise<YouTubeApi> {
  if (window.YT) return Promise.resolve(window.YT);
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

export default function Player({ room_id }: { room_id: string }) {
  const mountRef = useRef<HTMLDivElement>(null);
  const playerRef = useRef<YouTubePlayerInstance | null>(null);
  const lastTimeRef = useRef(0);
  const lastRateRef = useRef(1);
  const suppressSeekUntilRef = useRef(0);
  const readyRef = useRef(false);
  const [videoId, setVideoId] = useState(initialVideoId);
  const [isReady, setIsReady] = useState(false);
  const { sendMessage, lastMessage } = useWebSocketContext();

  useEffect(() => {
    let cancelled = false;
    loadYouTubeApi().then((api) => {
      if (cancelled || !mountRef.current) return;
      const player = new api.Player(mountRef.current, {
        videoId: initialVideoId,
        playerVars: { controls: 1, enablejsapi: 1, origin: window.location.origin, playsinline: 1 },
        events: {
          onReady: (event) => {
            playerRef.current = event.target;
            readyRef.current = true;
            setIsReady(true);
          },
          onStateChange: (event) => {
            if (event.data === api.PlayerState.PLAYING) {
              sendMessage(JSON.stringify({ type: 'setPlaying', status: true, roomId: room_id, broadcast: true }));
            } else if (event.data === 2) {
              sendMessage(JSON.stringify({ type: 'setPlaying', status: false, roomId: room_id, broadcast: true }));
            }
          },
        },
      });
      playerRef.current = player;
    });
    return () => {
      cancelled = true;
      playerRef.current?.destroy();
      playerRef.current = null;
      readyRef.current = false;
    };
  }, [room_id, sendMessage]);

  useEffect(() => {
    const data = lastMessage?.data;
    if (!data) return;
    const message = JSON.parse(data);
    if (message.type === 'setVideo') {
      const nextId = message.videoId || extractVideoId(message.url || '');
      if (nextId) {
        setVideoId(nextId);
        playerRef.current?.loadVideoById(nextId);
      }
      sendMessage(JSON.stringify({ type: 'setPlaying', status: true, roomId: room_id, broadcast: true }));
    } else if (message.type === 'setPlaying') {
      if (message.status) playerRef.current?.playVideo();
      else playerRef.current?.pauseVideo();
    } else if (message.type === 'seeked') {
      suppressSeekUntilRef.current = Date.now() + 1400;
      playerRef.current?.seekTo(message.time, true);
      lastTimeRef.current = message.time;
    } else if (message.type === 'setPlaybackRate') {
      lastRateRef.current = message.rate;
      playerRef.current?.setPlaybackRate(message.rate);
    }
  }, [lastMessage, room_id, sendMessage]);

  // Detect seeks made with YouTube's native timeline while ignoring normal playback progress.
  useEffect(() => {
    const timer = window.setInterval(() => {
      const player = playerRef.current;
      if (!readyRef.current || !player) return;
      const currentTime = player.getCurrentTime();
      const previousTime = lastTimeRef.current;
      if (previousTime > 0 && Math.abs(currentTime - previousTime) > 2.5 && Date.now() > suppressSeekUntilRef.current) {
        sendMessage(JSON.stringify({ type: 'seeked', time: currentTime, roomId: room_id }));
      }
      const rate = player.getPlaybackRate();
      if (rate !== lastRateRef.current) {
        lastRateRef.current = rate;
        sendMessage(JSON.stringify({ type: 'setPlaybackRate', rate, roomId: room_id, broadcast: true }));
      }
      lastTimeRef.current = currentTime;
    }, 700);
    return () => window.clearInterval(timer);
  }, [room_id, sendMessage]);

  return (
    <section className="player-panel" aria-label="YouTube player">
      <div className="player-frame">
        <div ref={mountRef} className="youtube-player" />
        {!isReady && <div className="player-loading">Carregando vídeo…</div>}
      </div>
      <div className="video-caption">Vídeo atual <span>{videoId}</span></div>
    </section>
  );
}
