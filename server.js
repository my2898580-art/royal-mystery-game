const express = require("express");
const http = require("http");
const WebSocket = require("ws");
const crypto = require("crypto");

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server, maxPayload: 10 * 1024 });
app.use(express.static("public"));

const rooms = new Map();
const MIN_PLAYERS = 4;
const MAX_PLAYERS = 16;
const MAX_ROUNDS = 5;
const BONUS_POINTS = 700;
const ROLE_POINTS = { King: 1000, Queen: 800, Minister: 600, Soldier: 400, Commoner: 200, Police: 0, Thief: 0 };

function send(socket, data) {
  if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(data));
}
function broadcast(room, data) {
  room.players.forEach(player => send(player.socket, data));
}
function makeCode() {
  let code;
  do { code = crypto.randomBytes(3).toString("hex").toUpperCase(); } while (rooms.has(code));
  return code;
}
function cleanName(value) {
  const name = String(value || "Player").replace(/[<>\u0000-\u001F]/g, "").trim().slice(0, 18);
  return name || "Player";
}
function getRolesForCount(count) {
  if (!Number.isInteger(count) || count < MIN_PLAYERS || count > MAX_PLAYERS) return null;
  const roles = ["King", "Minister", "Police", "Thief"];
  if (count >= 5) roles.push("Queen");
  if (count >= 6) roles.push("Soldier");
  while (roles.length < count) roles.push("Commoner");
  return roles;
}
function publicRoom(room) {
  return {
    code: room.code, hostId: room.hostId, capacity: room.capacity,
    minPlayers: MIN_PLAYERS, maxPlayers: MAX_PLAYERS,
    players: room.players.map((p, index) => ({ id: p.id, name: p.name, number: index + 1, score: p.score })),
    round: room.round, maxRounds: MAX_ROUNDS, started: room.started, ended: room.ended
  };
}
function updateRoom(room) {
  broadcast(room, { type: "room_update", room: publicRoom(room) });
}
function shuffle(items) {
  const array = [...items];
  for (let i = array.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [array[i], array[j]] = [array[j], array[i]];
  }
  return array;
}
function startRound(room) {
  if (room.players.length !== room.capacity || room.started || room.ended) return;
  const roleNames = getRolesForCount(room.players.length);
  if (!roleNames) return;

  room.round += 1;
  room.started = true;
  room.guessMade = false;
  const roles = shuffle(roleNames);

  room.players.forEach((player, index) => {
    player.role = roles[index];
    player.rolePoints = ROLE_POINTS[player.role];
    send(player.socket, { type: "role", role: player.role, round: room.round, maxRounds: MAX_ROUNDS });
  });

  broadcast(room, { type: "game_started", round: room.round, maxRounds: MAX_ROUNDS });
  const police = room.players.find(player => player.role === "Police");
  send(police.socket, {
    type: "police_turn",
    message: "Choose the player you believe is the Thief.",
    suspects: room.players.filter(player => player.id !== police.id).map(player => ({ id: player.id, name: player.name }))
  });
  updateRoom(room);
}
function finishRound(room, suspectId) {
  if (!room.started || room.guessMade) return;
  const police = room.players.find(player => player.role === "Police");
  const thief = room.players.find(player => player.role === "Thief");
  const suspect = room.players.find(player => player.id === suspectId);
  if (!police || !thief || !suspect || suspect.id === police.id) return;

  room.guessMade = true;
  const correct = suspect.id === thief.id;
  room.players.forEach(player => { player.score += player.rolePoints; });
  if (correct) police.score += BONUS_POINTS;
  else thief.score += BONUS_POINTS;

  room.started = false;
  room.ended = room.round >= MAX_ROUNDS;
  const results = room.players.map(player => ({
    id: player.id, name: player.name, role: player.role,
    roundPoints: player.rolePoints
      + (correct && player.id === police.id ? BONUS_POINTS : 0)
      + (!correct && player.id === thief.id ? BONUS_POINTS : 0),
    totalScore: player.score
  }));
  const leaderboard = [...room.players].sort((a, b) => b.score - a.score)
    .map((player, index) => ({ position: index + 1, name: player.name, score: player.score }));

  broadcast(room, {
    type: "round_result", round: room.round, policeName: police.name,
    suspectName: suspect.name, thiefName: thief.name, correct,
    message: correct ? "Police caught the Thief!" : "The Thief escaped!",
    results, leaderboard, ended: room.ended
  });
  updateRoom(room);
}

wss.on("connection", socket => {
  let currentRoom = null;
  let player = null;

  socket.on("message", raw => {
    try {
      const msg = JSON.parse(raw.toString());
      if (!msg || typeof msg.type !== "string") return send(socket, { type: "error", message: "Invalid request." });

      if (msg.type === "create") {
        if (currentRoom) return;
        const capacity = Number(msg.capacity);
        if (!Number.isInteger(capacity) || capacity < MIN_PLAYERS || capacity > MAX_PLAYERS) {
          return send(socket, { type: "error", message: "Choose a room size from 4 to 16 players." });
        }
        const room = {
          code: makeCode(), capacity, players: [], hostId: null,
          round: 0, started: false, ended: false, guessMade: false
        };
        player = { id: crypto.randomUUID(), name: cleanName(msg.name), socket, score: 0, role: null, rolePoints: 0 };
        room.hostId = player.id;
        room.players.push(player);
        rooms.set(room.code, room);
        currentRoom = room;
        send(socket, { type: "joined", room: publicRoom(room), playerId: player.id });
        return;
      }

      if (msg.type === "join") {
        if (currentRoom) return;
        const code = String(msg.code || "").trim().toUpperCase();
        const room = rooms.get(code);
        if (!room) return send(socket, { type: "error", message: "Room not found. Check the code." });
        if (room.started || room.ended || room.players.length >= room.capacity) {
          return send(socket, { type: "error", message: "This room is full or no longer accepting players." });
        }
        player = { id: crypto.randomUUID(), name: cleanName(msg.name), socket, score: 0, role: null, rolePoints: 0 };
        room.players.push(player);
        currentRoom = room;
        send(socket, { type: "joined", room: publicRoom(room), playerId: player.id });
        updateRoom(room);
        return;
      }

      if (msg.type === "start") {
        if (!currentRoom || !player) return;
        if (currentRoom.hostId !== player.id) return send(socket, { type: "error", message: "Only the host can start the game." });
        if (currentRoom.players.length !== currentRoom.capacity) {
          return send(socket, { type: "error", message: `Waiting for ${currentRoom.capacity - currentRoom.players.length} more player(s).` });
        }
        if (currentRoom.ended) return send(socket, { type: "error", message: "This match has ended." });
        if (currentRoom.started) return;
        startRound(currentRoom);
        return;
      }

      if (msg.type === "guess") {
        if (!currentRoom || !player) return;
        if (!currentRoom.started || currentRoom.guessMade) return send(socket, { type: "error", message: "There is no active accusation." });
        if (player.role !== "Police") return send(socket, { type: "error", message: "Only the Police can make an accusation." });
        const suspectId = String(msg.targetId || "");
        if (!currentRoom.players.some(p => p.id === suspectId && p.id !== player.id)) {
          return send(socket, { type: "error", message: "Invalid suspect." });
        }
        finishRound(currentRoom, suspectId);
      }
    } catch {
      send(socket, { type: "error", message: "Invalid message received." });
    }
  });

  socket.on("close", () => {
    if (!currentRoom || !player) return;
    const room = currentRoom;
    if (room.started) {
      room.started = false;
      room.guessMade = false;
      room.round = Math.max(0, room.round - 1);
      room.players.forEach(p => { p.role = null; p.rolePoints = 0; });
      broadcast(room, { type: "round_cancelled", message: "A player disconnected. The round was cancelled." });
    }
    room.players = room.players.filter(p => p.id !== player.id);
    if (room.players.length === 0) { rooms.delete(room.code); return; }
    if (room.hostId === player.id) {
      room.hostId = room.players[0].id;
      send(room.players[0].socket, { type: "host_changed", message: "You are now the room host." });
    }
    updateRoom(room);
  });
});

app.get("/health", (req, res) => {
  res.json({ status: "CROWN & DAGGER server online", rooms: rooms.size, minPlayers: MIN_PLAYERS, maxPlayers: MAX_PLAYERS });
});
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`CROWN & DAGGER running on port ${PORT}`));
