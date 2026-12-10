
const express = require("express");
const http = require("http");
const WebSocket = require("ws");
const crypto = require("crypto");

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

app.use(express.static("public"));

const rooms = new Map();

const ROLES = [
  "King",
  "Queen",
  "Minister",
  "Soldier",
  "Commoner",
  "Police",
  "Thief"
];

function send(socket, data) {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(data));
  }
}

function broadcast(room, data) {
  room.players.forEach(player => send(player.socket, data));
}

function publicRoom(room) {
  return {
    code: room.code,
    players: room.players.map((p, i) => ({
      id: p.id,
      name: p.name,
      number: i + 1
    })),
    started: room.started
  };
}

wss.on("connection", socket => {
  let currentRoom = null;
  let player = null;

  socket.on("message", raw => {
    try {
      const msg = JSON.parse(raw);

      if (msg.type === "create") {
        if (currentRoom) return;

        const code = crypto.randomBytes(3)
          .toString("hex").toUpperCase();

        const room = {
          code,
          players: [],
          started: false
        };

        rooms.set(code, room);
        currentRoom = room;

        player = {
          id: crypto.randomUUID(),
          name: String(msg.name || "Player").slice(0, 18),
          socket
        };

        room.players.push(player);

        send(socket, {
          type: "joined",
          room: publicRoom(room),
          playerId: player.id
        });
      }

      if (msg.type === "join") {
        if (currentRoom) return;

        const room = rooms.get(
          String(msg.code || "").toUpperCase()
        );

        if (!room) {
          return send(socket, {
            type: "error",
            message: "Room not found."
          });
        }

        if (room.started || room.players.length >= 7) {
          return send(socket, {
            type: "error",
            message: "Room is full or game has started."
          });
        }

        currentRoom = room;
        player = {
          id: crypto.randomUUID(),
          name: String(msg.name || "Player").slice(0, 18),
          socket
        };

        room.players.push(player);

        broadcast(room, {
          type: "room_update",
          room: publicRoom(room)
        });
      }

      if (msg.type === "start") {
        if (!currentRoom || !player) return;

        if (currentRoom.players[0].id !== player.id) {
          return send(socket, {
            type: "error",
            message: "Only the room host can start."
          });
        }

        if (currentRoom.players.length !== 7) {
          return send(socket, {
            type: "error",
            message: "Exactly 7 players are needed."
          });
        }

        const shuffled = [...ROLES].sort(
          () => Math.random() - 0.5
        );

        currentRoom.started = true;

        currentRoom.players.forEach((p, i) => {
          send(p.socket, {
            type: "role",
            role: shuffled[i]
          });
        });

        broadcast(currentRoom, {
          type: "game_started"
        });
      }
    } catch {
      send(socket, {
        type: "error",
        message: "Invalid message."
      });
    }
  });

  socket.on("close", () => {
    if (!currentRoom || !player) return;

    currentRoom.players = currentRoom.players.filter(
      p => p.id !== player.id
    );

    if (currentRoom.players.length === 0) {
      rooms.delete(currentRoom.code);
    } else {
      broadcast(currentRoom, {
        type: "room_update",
        room: publicRoom(currentRoom)
      });
    }
  });
});

app.get("/health", (req, res) => {
  res.json({ status: "Royal Mystery server online" });
});

const PORT = process.env.PORT || 3000;

server.listen(PORT, () => {
  console.log(`Royal Mystery running on port ${PORT}`);
});
