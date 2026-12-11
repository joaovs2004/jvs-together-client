import {
  createContext,
  useCallback,
  useContext,
  ReactNode,
  JSX,
  useEffect,
  useRef,
  useState,
} from 'react';
import { ReadyState } from 'react-use-websocket';
import { useWebSocket } from 'react-use-websocket/dist/lib/use-websocket';
import {
  isSyncStateMessage,
  MAX_ONE_WAY_LATENCY_MS,
  TimestampedSyncState,
} from '@/lib/sync';

export type ServerMessageListener = (
  message: Record<string, unknown>,
  receivedAtPerfMs: number
) => void;

interface WebSocketContextType {
  sendMessage: (message: string) => void;
  lastMessage: MessageEvent | null;
  readyState: ReadyState;
  isInRoom: boolean;
  subscribe: (listener: ServerMessageListener) => () => void;
  getLatestSyncState: () => TimestampedSyncState | null;
  getLatencyMs: () => number;
}

const WebSocketContext = createContext<WebSocketContextType | undefined>(undefined);

interface WebSocketProviderProps {
  children: ReactNode;
  room_id: string;
}

export function WebSocketProvider({ children, room_id }: WebSocketProviderProps): JSX.Element {
  const listenersRef = useRef<Set<ServerMessageListener>>(new Set());
  const latestSyncStateRef = useRef<TimestampedSyncState | null>(null);
  const latencyMsRef = useRef<number>(0);
  const hasLatencySampleRef = useRef<boolean>(false);
  const sendMessageRef = useRef<(message: string) => void>(() => {});
  const [isInRoom, setIsInRoom] = useState(false);

  const handleIncomingMessage = useCallback((event: MessageEvent) => {
    if (typeof event.data !== 'string') return;
    const receivedAtPerfMs = performance.now();

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(event.data) as Record<string, unknown>;
    } catch {
      return;
    }

    if (parsed.type === 'ping') {
      sendMessageRef.current(JSON.stringify({ type: 'pong' }));
      return;
    }

    if (parsed.type === 'PONG' && typeof parsed.clientTime === 'number') {
      const rtt = Math.max(0, Date.now() - parsed.clientTime);
      const oneWaySample = Math.min(rtt / 2, MAX_ONE_WAY_LATENCY_MS);
      latencyMsRef.current = hasLatencySampleRef.current
        ? latencyMsRef.current * 0.7 + oneWaySample * 0.3
        : oneWaySample;
      hasLatencySampleRef.current = true;
      return;
    }

    if (isSyncStateMessage(parsed)) {
      latestSyncStateRef.current = {
        state: parsed,
        receivedAtPerfMs,
        latencyMs: latencyMsRef.current,
      };
    }

    listenersRef.current.forEach((listener) => {
      listener(parsed, receivedAtPerfMs);
    });
  }, []);

  const { sendMessage, lastMessage, readyState } = useWebSocket(import.meta.env.VITE_WS_URL, {
    shouldReconnect: () => true,
    reconnectAttempts: 20,
    reconnectInterval: 2000,
    onMessage: handleIncomingMessage,
  });

  useEffect(() => {
    sendMessageRef.current = sendMessage;
  }, [sendMessage]);

  useEffect(() => {
    if (readyState === ReadyState.OPEN) {
      latestSyncStateRef.current = null;
      sendMessage(JSON.stringify({ type: 'sendToRoom', roomId: room_id }));
      sendMessage(JSON.stringify({ type: 'PING', clientTime: Date.now() }));
      setIsInRoom(true);
    } else {
      setIsInRoom(false);
    }
  }, [readyState, room_id, sendMessage]);

  // Periodically measure RTT so latency compensation stays accurate over time.
  useEffect(() => {
    if (readyState !== ReadyState.OPEN) return;
    const pingTimer = window.setInterval(() => {
      sendMessage(JSON.stringify({ type: 'PING', clientTime: Date.now() }));
    }, 10_000);
    return () => window.clearInterval(pingTimer);
  }, [readyState, sendMessage]);

  const subscribe = useCallback((listener: ServerMessageListener) => {
    listenersRef.current.add(listener);
    return () => {
      listenersRef.current.delete(listener);
    };
  }, []);

  const getLatestSyncState = useCallback(() => latestSyncStateRef.current, []);
  const getLatencyMs = useCallback(() => latencyMsRef.current, []);

  return (
    <WebSocketContext.Provider
      value={{
        sendMessage,
        lastMessage,
        readyState,
        isInRoom,
        subscribe,
        getLatestSyncState,
        getLatencyMs,
      }}
    >
      {children}
    </WebSocketContext.Provider>
  );
}

export function useWebSocketContext(): WebSocketContextType {
  const context = useContext(WebSocketContext);
  if (!context) {
    throw new Error('useWebSocketContext must be used within a WebSocketProvider');
  }
  return context;
}
