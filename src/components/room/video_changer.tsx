import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { useState } from "react";
import { useWebSocketContext } from "@/websocket-context";
import { ArrowUpRight } from "lucide-react";

export default function VideoChanger({ room_id }: { room_id: string }) {
  const [videoUrl, setVideoUrl] = useState("");
  const { sendMessage } = useWebSocketContext();

  function handleVideoChange(event: React.ChangeEvent<HTMLInputElement>) {
    setVideoUrl(event.target.value);
  };

  function handleLoadVideoClick() {
    sendMessage(JSON.stringify({ type: "setVideo", url: videoUrl, broadcast: true, roomId: room_id }));
    setVideoUrl("");
  }

  return (
    <form className="video-changer" onSubmit={(event) => { event.preventDefault(); handleLoadVideoClick(); }}>
      <Input
        type="text"
        placeholder="Cole a URL de um vídeo do YouTube"
        value={videoUrl}
        onChange={(event) => {handleVideoChange(event)}}
        aria-label="URL do vídeo do YouTube"
        className="video-url-input"
      />
      <Button
        type="submit"
        disabled={!videoUrl.trim()}
        className="load-video-button">
        <ArrowUpRight size={16} />
        <span>Adicionar vídeo</span>
      </Button>
    </form>
  );
};
