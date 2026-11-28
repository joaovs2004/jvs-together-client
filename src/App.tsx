import { useParams } from 'react-router';
import { WebSocketProvider } from './websocket-context';
import Player from './components/room/player';
import VideoChanger from './components/room/video_changer';
import ConnectedUsers from './components/room/connected_users';
import UsernameChanger from './components/room/username_changer';
import VideoHistory from './components/room/video_history';
import { Clapperboard, Radio } from 'lucide-react';
import './App.css';

export default function YoutubeSyncPlayer() {
  const { room_id } = useParams();
  if (!room_id) return null;

  return (
    <WebSocketProvider room_id={room_id}>
      <div className="app-shell">
        <header className="topbar">
          <a className="brand" href={`/${room_id}`} aria-label="jvs-together início">
            <span className="brand-mark"><Clapperboard size={18} /></span>
            <span>jvs<span className="brand-accent">-together</span></span>
          </a>
          <div className="room-indicator"><Radio size={14} /> Sala <strong>{room_id}</strong></div>
          <VideoChanger room_id={room_id} />
          <div className="topbar-actions">
            <UsernameChanger room_id={room_id} />
          </div>
        </header>

        <main className="workspace">
          <div className="watch-area">
            <Player room_id={room_id} />
          </div>
          <aside className="room-sidebar">
            <ConnectedUsers />
            <div className="sidebar-history"><VideoHistory room_id={room_id} /></div>
          </aside>
        </main>
      </div>
    </WebSocketProvider>
  );
}
