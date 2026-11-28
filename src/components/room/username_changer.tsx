import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from "@/components/ui/input";
import { useEffect, useState } from 'react';
import { User, Pencil } from 'lucide-react';
import { DialogClose } from '@radix-ui/react-dialog';
import { useWebSocketContext } from '@/websocket-context';

export default function UsernameChanger({ room_id }: { room_id: string }) {
  const [username, setUsername] = useState("Anonymous");
  const [inputUsername, setInputUsername] = useState(username);
  const { sendMessage, isInRoom } = useWebSocketContext();

  useEffect(() => {
    const previousUsername = localStorage.getItem("previousName");

    if (previousUsername && isInRoom) {
      setUsername(previousUsername);
      setInputUsername(previousUsername);
      sendMessage(JSON.stringify({ type: "setName", name: previousUsername, roomId: room_id }));
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isInRoom]);

  function handleUsernameChange(newUsername: string) {
    setInputUsername(newUsername);
  };

  function confirmUsernameChange() {
    setUsername(inputUsername);
    sendMessage(JSON.stringify({ type: "setName", name: inputUsername, roomId: room_id }));
    localStorage.setItem("previousName", inputUsername);
  }

  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button
          variant="outline"
          className="username-trigger"
        >
          <User className="h-4 w-4" />
          <span>{username}</span>
          <Pencil className="edit-icon" size={13} />
        </Button>
      </DialogTrigger>
      <DialogContent className="username-dialog sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="username-dialog-title">Alterar nome</DialogTitle>
        </DialogHeader>
        <div className="flex items-center space-x-2">
          <Input
            placeholder="Seu nome na sala"
            value={inputUsername}
            onChange={(e) => handleUsernameChange(e.target.value)}
            className="username-input"
          />
          <DialogClose asChild>
            <Button onClick={confirmUsernameChange}>Salvar</Button>
          </DialogClose>
        </div>
      </DialogContent>
    </Dialog>
  );
};
