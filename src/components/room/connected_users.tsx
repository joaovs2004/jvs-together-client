import { useWebSocketContext } from '@/websocket-context';
import { Users, User, Circle } from 'lucide-react';
import { useEffect, useState } from 'react';

export default function ConnectedUsers() {
  const { lastMessage } = useWebSocketContext();
  const [connectedUsers, setConnectedUsers] = useState(Array<string>());

  useEffect(() => {
    const messageData = lastMessage?.data;

    if (messageData) {
      const jsonMessageData = JSON.parse(messageData);

      if (jsonMessageData.type == "connectedClients") {
        setConnectedUsers(jsonMessageData.clients);
      }
    }
  }, [lastMessage]);

  return (
    <section className="sidebar-section">
      <div className="sidebar-heading">
        <div className="sidebar-title"><Users size={17} /><h2>Pessoas na sala</h2></div>
        <span className="user-count">{connectedUsers.length}</span>
      </div>
      <div className="connected-list" aria-live="polite">
        {connectedUsers.map((user, index) => (
          <div key={`${user}-${index}`} className="connected-user">
            <span className="avatar"><User size={15} /></span>
            <span className="connected-name">{user}</span>
            <Circle className="online-indicator" size={7} fill="currentColor" />
          </div>
        ))}
        {connectedUsers.length === 0 && <p className="empty-state">Aguardando participantes…</p>}
      </div>
    </section>
  );
};
