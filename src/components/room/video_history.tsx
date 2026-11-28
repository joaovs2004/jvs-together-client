import { History, Play } from "lucide-react";
import { Button } from "../ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet"
import { useWebSocketContext } from "@/websocket-context";
import { useEffect, useState } from "react";

interface videoHistoryItem {
  url: string;
  title: string;
  videoId: string;
}

export default function VideoHistory({ room_id }: { room_id: string }) {
  const [videoHistory, setVideoHistory] = useState<videoHistoryItem[]>([]);
  const { sendMessage, lastMessage } = useWebSocketContext();

  useEffect(() => {
    const messageData = lastMessage?.data;

    if (messageData) {
      const jsonMessageData = JSON.parse(messageData);

      if (jsonMessageData.type == "updateHistory") {
        setVideoHistory(jsonMessageData.history || []);
      }     
    }

  }, [lastMessage]);

  function getWorkingYoutubeThumbUrl(videoId: string) {
    return `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`;
  }

  function handleOnOldVideoClick(videoUrl: string) {
    sendMessage(JSON.stringify({ type: "setVideo", url: videoUrl, broadcast: true, roomId: room_id }));
  }

  return (
    <Sheet>
      <SheetTrigger asChild>
        <Button variant="outline" className="history-trigger">
          <History size={17} />
          <span>Histórico de vídeos</span>
        </Button>
      </SheetTrigger>
      <SheetContent className="dark text-white history-sheet">
        <SheetHeader className="dark text-white">
          <SheetTitle>Vídeos da sala</SheetTitle>
        </SheetHeader>
        <ScrollArea className="h-[calc(100vh-80px)] mt-6">
          <div className="history-list">
            {[...videoHistory].slice().reverse().map((video: videoHistoryItem, index) => (
              <div 
                className="history-item"
                onClick={() => handleOnOldVideoClick(video.url)}
                key={video.videoId + index}
                role="button"
                tabIndex={0}
                onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') handleOnOldVideoClick(video.url); }}
              >
                <div className="history-thumbnail">
                  <img
                    src={getWorkingYoutubeThumbUrl(video.videoId)}
                    alt={`${video.title} thumbnail`}
                    loading="lazy"
                  />
                  <span className="history-play"><Play size={14} fill="currentColor" /></span>
                </div>
                <h3>{video.title || `Vídeo ${video.videoId}`}</h3>
              </div>
            ))}
            {videoHistory.length === 0 && <p className="empty-state">Os vídeos adicionados aparecerão aqui.</p>}
          </div>
        </ScrollArea>
      </SheetContent>
    </Sheet>
  );
}
