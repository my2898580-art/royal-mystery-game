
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
const DISCUSSION_SECONDS = 60;
const MAX_CHAT_LENGTH = 240;
const CHAT_COOLDOWN_MS = 800;
const BONUS_POINTS = 700;

const ROLE_POINTS = {
  King: 1000,
  Queen: 800,
  Minister: 600,
  Soldier: 400,
  Commoner: 200,
  Police: 0,
  Thief: 0
};

function send(socket, data) {
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(data));
  }
}

function broadcast(room, data) {
  room.players.forEach(p => send(p.socket, data));
}

function makeCode() {
  let code;
  do {
    code = crypto.randomBytes(3).toString("hex").toUpperCase();
  } while (rooms.has(code));
  return code;
}

function cleanText(value, max = 240) {
  return String(value || "")
    .replace(/[<>\u0000-\u001F]/g, "")
    .trim()
    .slice(0, max);
}

function cleanName(value) {
  return cleanText(value || "Player", 18) || "Player";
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
    code: room.code,
    hostId: room.hostId,
    capacity: room.capacity,
    minPlayers: MIN_PLAYERS,
    maxPlayers: MAX_PLAYERS,
    players: room.players.map((p, i) => ({
      id: p.id,
      name: p.name,
      number: i + 1,
      score: p.score
    })),
    round: room.round,
    maxRounds: MAX_ROUNDS,
    started: room.started,
    ended: room.ended,
    phase: room.phase,
    discussionSeconds: room.discussionSeconds
  };
}

function updateRoom(room) {
  broadcast(room, {
    type: "room_update",
    room: publicRoom(room)
  });
}

function shuffle(items) {
  const a = [...items];

  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }

  return a;
}

function clearDiscussionTimer(room) {
  if (room.discussionTimer) {
    clearInterval(room.discussionTimer);
    room.discussionTimer = null;
  }
}

function getPlayer(room, id) {
  return room.players.find(p => p.id === String(id || ""));
}

function privateResult(player, ability, message, extra = {}) {
  send(player.socket, {
    type: "ability_result",
    ability,
    message,
    ...extra
  });
}

function beginPoliceTurn(room) {
  if (!room.started || room.phase !== "discussion") return;

  clearDiscussionTimer(room);
  room.phase = "police";
  room.discussionSeconds = 0;

  broadcast(room, {
    type: "discussion_ended",
    message: "Discussion time is over. Police must make the final accusation."
  });

  const police = room.players.find(p => p.role === "Police");

  if (police) {
    send(police.socket, {
      type: "police_turn",
      message: "Choose the player you believe is the Thief.",
      suspects: room.players
        .filter(p => p.id !== police.id)
        .map(p => ({ id: p.id, name: p.name }))
    });
  }

  updateRoom(room);
}

function startDiscussion(room) {
  room.phase = "discussion";
  room.discussionSeconds = DISCUSSION_SECONDS;
  room.pauseSeconds = 0;

  broadcast(room, {
    type: "discussion_started",
    seconds: DISCUSSION_SECONDS,
    message: "Discuss who you suspect. Special abilities are available during this phase."
  });

  broadcast(room, {
    type: "discussion_tick",
    seconds: room.discussionSeconds,
    paused: false
  });

  updateRoom(room);

  room.discussionTimer = setInterval(() => {
    if (!room.started || room.phase !== "discussion") {
      clearDiscussionTimer(room);
      return;
    }

    if (room.pauseSeconds > 0) {
      room.pauseSeconds -= 1;

      broadcast(room, {
        type: "discussion_tick",
        seconds: room.discussionSeconds,
        paused: true,
        pauseSeconds: room.pauseSeconds
      });

      return;
    }

    room.discussionSeconds -= 1;

    broadcast(room, {
      type: "discussion_tick",
      seconds: room.discussionSeconds,
      paused: false
    });

    if (room.discussionSeconds <= 0) {
      beginPoliceTurn(room);
    }
  }, 1000);
}

function startRound(room) {
  if (room.players.length !== room.capacity || room.started || room.ended) return;

  const roles = getRolesForCount(room.players.length);
  if (!roles) return;

  room.round += 1;
  room.started = true;
  room.phase = "role_reveal";
  room.guessMade = false;
  room.smokeArmed = false;
  room.guardedPlayerId = null;
  room.votes = new Map();
  room.interrogation = null;

  shuffle(roles).forEach((role, i) => {
    const p = room.players[i];

    p.role = role;
    p.rolePoints = ROLE_POINTS[role];
    p.lastChatAt = 0;
    p.abilityUsed = false;
    p.investigatedIds = new Set();

    send(p.socket, {
      type: "role",
      role,
      round: room.round,
      maxRounds: MAX_ROUNDS
    });
  });

  broadcast(room, {
    type: "game_started",
    round: room.round,
    maxRounds: MAX_ROUNDS
  });

  startDiscussion(room);
}

function finishRound(room, suspectId) {
  if (!room.started || room.guessMade || room.phase !== "police") return;

  const police = room.players.find(p => p.role === "Police");
  const thief = room.players.find(p => p.role === "Thief");
  const suspect = getPlayer(room, suspectId);

  if (!police || !thief || !suspect || suspect.id === police.id) return;

  room.guessMade = true;
  clearDiscussionTimer(room);

  const correct = suspect.id === thief.id;

  room.players.forEach(p => {
    p.score += p.rolePoints;
  });

  if (correct) {
    police.score += BONUS_POINTS;
  } else {
    thief.score += BONUS_POINTS;
  }

  room.started = false;
  room.phase = "results";
  room.ended = room.round >= MAX_ROUNDS;

  const results = room.players.map(p => ({
    id: p.id,
    name: p.name,
    role: p.role,
    roundPoints:
      p.rolePoints +
      (correct && p.id === police.id ? BONUS_POINTS : 0) +
      (!correct && p.id === thief.id ? BONUS_POINTS : 0),
    totalScore: p.score
  }));

  const leaderboard = [...room.players]
    .sort((a, b) => b.score - a.score)
    .map((p, i) => ({
      position: i + 1,
      name: p.name,
      score: p.score
    }));

  broadcast(room, {
    type: "round_result",
    round: room.round,
    policeName: police.name,
    suspectName: suspect.name,
    thiefName: thief.name,
    correct,
    message: correct ? "Police caught the Thief!" : "The Thief escaped!",
    results,
    leaderboard,
    ended: room.ended
  });

  updateRoom(room);
}

function useAbility(room, player, msg) {
  if (!room.started || room.phase !== "discussion") {
    return privateResult(player, "", "Abilities can only be used during discussion.");
  }

  if (player.abilityUsed) {
    return privateResult(player, "", "You have already used your ability this round.");
  }

  const target = getPlayer(room, msg.targetId);

  const targetRequired = [
    "queen_whisper",
    "minister_investigate",
    "soldier_guard",
    "commoner_vote",
    "police_interrogate"
  ].includes(msg.ability);

  if (targetRequired && (!target || target.id === player.id)) {
    return privateResult(player, msg.ability, "Choose another valid player.");
  }

  switch (msg.ability) {
    case "king_decree":
      if (player.role !== "King") break;

      player.abilityUsed = true;
      room.pauseSeconds = Math.max(room.pauseSeconds, 10);

      broadcast(room, {
        type: "ability_event",
        ability: "king_decree",
        message: "The King's Royal Decree has paused the discussion timer for 10 seconds!"
      });

      privateResult(player, "king_decree", "Royal Decree activated.");
      return;

    case "queen_whisper": {
      if (player.role !== "Queen") break;

      const message = cleanText(msg.message, 160);
      if (!message) {
        return privateResult(player, "queen_whisper", "Write a message first.");
      }

      player.abilityUsed = true;

      send(target.socket, {
        type: "private_whisper",
        from: player.name,
        message
      });

      privateResult(player, "queen_whisper", `Whisper sent privately to ${target.name}.`);
      return;
    }

    case "minister_investigate":
      if (player.role !== "Minister") break;

      if (player.investigatedIds.has(target.id)) {
        return privateResult(player, "minister_investigate", "You have already investigated this player.");
      }

      player.abilityUsed = true;
      player.investigatedIds.add(target.id);

      if (room.smokeArmed && room.guardedPlayerId !== player.id) {
        room.smokeArmed = false;

        privateResult(
          player,
          "minister_investigate",
          `Signal Obscured — ${target.name} could not be verified.`
        );
      } else {
        if (room.smokeArmed) room.smokeArmed = false;

        privateResult(
          player,
          "minister_investigate",
          `${target.name}: ${target.role === "Thief" ? "Suspicious" : "Clear"}.`,
          {
            targetName: target.name,
            result: target.role === "Thief" ? "Suspicious" : "Clear"
          }
        );
      }
      return;

    case "soldier_guard":
      if (player.role !== "Soldier") break;

      player.abilityUsed = true;
      room.guardedPlayerId = target.id;

      privateResult(player, "soldier_guard", `You have secretly guarded ${target.name}.`);
      return;

    case "commoner_vote":
      if (player.role !== "Commoner") break;

      player.abilityUsed = true;
      room.votes.set(player.id, target.id);

      {
        const counts = {};

        room.votes.forEach(id => {
          counts[id] = (counts[id] || 0) + 1;
        });

        const totals = Object.entries(counts).map(([id, count]) => ({
          playerId: id,
          playerName: getPlayer(room, id)?.name || "Player",
          votes: count
        }));

        broadcast(room, {
          type: "people_voice_result",
          totalVotes: room.votes.size,
          results: totals
        });
      }

      privateResult(player, "commoner_vote", "Your anonymous suspicion vote has been recorded.");
      return;

    case "police_interrogate":
      if (player.role !== "Police") break;

      if (room.interrogation) {
        return privateResult(player, "police_interrogate", "An interrogation has already been started this round.");
      }

      player.abilityUsed = true;

      room.interrogation = {
        policeId: player.id,
        targetId: target.id,
        answered: false
      };

      send(target.socket, {
        type: "interrogation_request",
        from: player.name,
        message: "Police wants an answer. Choose your response."
      });

      broadcast(room, {
        type: "ability_event",
        ability: "police_interrogate",
        message: `Police has called ${target.name} for interrogation.`
      });

      privateResult(player, "police_interrogate", `You have interrogated ${target.name}. Waiting for their response.`);
      return;

    case "thief_smoke":
      if (player.role !== "Thief") break;

      player.abilityUsed = true;
      room.smokeArmed = true;

      privateResult(
        player,
        "thief_smoke",
        "Smoke Screen deployed. It will obscure the next Minister investigation unless the Minister is protected by the Soldier."
      );
      return;

    default:
      return privateResult(player, "", "Unknown ability.");
  }

  privateResult(player, msg.ability || "", "This ability does not belong to your role.");
}

wss.on("connection", socket => {
  let currentRoom = null;
  let player = null;

  socket.on("message", raw => {
    try {
      const msg = JSON.parse(raw.toString());

      if (!msg || typeof msg.type !== "string") {
        return send(socket, { type: "error", message: "Invalid request." });
      }

      if (msg.type === "create") {
        if (currentRoom) return;

        const capacity = Number(msg.capacity);

        if (!Number.isInteger(capacity) || capacity < MIN_PLAYERS || capacity > MAX_PLAYERS) {
          return send(socket, {
            type: "error",
            message: "Choose a room size from 4 to 16 players."
          });
        }

        const room = {
          code: makeCode(),
          capacity,
          players: [],
          hostId: null,
          round: 0,
          started: false,
          ended: false,
          guessMade: false,
          phase: "lobby",
          discussionSeconds: 0,
          discussionTimer: null,
          pauseSeconds: 0,
          smokeArmed: false,
          guardedPlayerId: null,
          votes: new Map(),
          interrogation: null
        };

        player = {
          id: crypto.randomUUID(),
          name: cleanName(msg.name),
          socket,
          score: 0,
          role: null,
          rolePoints: 0,
          lastChatAt: 0,
          abilityUsed: false,
          investigatedIds: new Set()
        };

        room.hostId = player.id;
        room.players.push(player);
        rooms.set(room.code, room);
        currentRoom = room;

        send(socket, {
          type: "joined",
          room: publicRoom(room),
          playerId: player.id
        });

        return;
      }

      if (msg.type === "join") {
        if (currentRoom) return;

        const code = String(msg.code || "").trim().toUpperCase();
        const room = rooms.get(code);

        if (!room) {
          return send(socket, { type: "error", message: "Room not found. Check the code." });
        }

        if (room.started || room.ended || room.players.length >= room.capacity) {
          return send(socket, {
            type: "error",
            message: "This room is full or no longer accepting players."
          });
        }

        player = {
          id: crypto.randomUUID(),
          name: cleanName(msg.name),
          socket,
          score: 0,
          role: null,
          rolePoints: 0,
          lastChatAt: 0,
          abilityUsed: false,
          investigatedIds: new Set()
        };

        room.players.push(player);
        currentRoom = room;

        send(socket, {
          type: "joined",
          room: publicRoom(room),
          playerId: player.id
        });

        updateRoom(room);
        return;
      }

      if (msg.type === "start") {
        if (!currentRoom || !player) return;

        if (currentRoom.hostId !== player.id) {
          return send(socket, { type: "error", message: "Only the host can start the game." });
        }

        if (currentRoom.players.length !== currentRoom.capacity) {
          return send(socket, {
            type: "error",
            message: "Waiting for " + (currentRoom.capacity - currentRoom.players.length) + " more player(s)."
          });
        }

        if (currentRoom.ended) {
          return send(socket, { type: "error", message: "This match has ended." });
        }

        if (currentRoom.started) return;

        startRound(currentRoom);
        return;
      }

      if (msg.type === "chat_send") {
        if (!currentRoom || !player) return;

        if (!currentRoom.started || currentRoom.phase !== "discussion") {
          return send(socket, { type: "error", message: "Chat is available during discussion only." });
        }

        const now = Date.now();

        if (now - player.lastChatAt < CHAT_COOLDOWN_MS) {
          return send(socket, { type: "error", message: "Please wait before sending another message." });
        }

        const message = cleanText(msg.message, MAX_CHAT_LENGTH);
        if (!message) return;

        player.lastChatAt = now;

        broadcast(currentRoom, {
          type: "chat_message",
          playerId: player.id,
          playerName: player.name,
          message,
          sentAt: now
        });

        return;
      }

      if (msg.type === "ability_use") {
        if (!currentRoom || !player) return;
        useAbility(currentRoom, player, msg);
        return;
      }

      if (msg.type === "interrogation_reply") {
        if (!currentRoom || !player || !currentRoom.started ||
            currentRoom.phase !== "discussion" || !currentRoom.interrogation) return;

        const it = currentRoom.interrogation;

        if (it.targetId !== player.id || it.answered) return;

        const response =
          msg.response === "innocent" ? "I am innocent." :
          msg.response === "refuse" ? "I refuse to answer." : "";

        if (!response) {
          return send(socket, { type: "error", message: "Choose a valid response." });
        }

        it.answered = true;

        broadcast(currentRoom, {
          type: "interrogation_result",
          playerName: player.name,
          response
        });

        return;
      }

      if (msg.type === "guess") {
        if (!currentRoom || !player) return;

        if (!currentRoom.started || currentRoom.phase !== "police" || currentRoom.guessMade) {
          return send(socket, { type: "error", message: "Police can accuse only after discussion ends." });
        }

        if (player.role !== "Police") {
          return send(socket, { type: "error", message: "Only the Police can make an accusation." });
        }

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
      clearDiscussionTimer(room);

      room.started = false;
      room.guessMade = false;
      room.phase = "lobby";
      room.discussionSeconds = 0;
      room.pauseSeconds = 0;
      room.round = Math.max(0, room.round - 1);

      room.players.forEach(p => {
        p.role = null;
        p.rolePoints = 0;
        p.abilityUsed = false;
      });

      broadcast(room, {
        type: "round_cancelled",
        message: "A player disconnected. The round was cancelled."
      });
    }

    room.players = room.players.filter(p => p.id !== player.id);

    if (room.players.length === 0) {
      rooms.delete(room.code);
      return;
    }

    if (room.hostId === player.id) {
      room.hostId = room.players[0].id;

      send(room.players[0].socket, {
        type: "host_changed",
        message: "You are now the room host."
      });
    }

    updateRoom(room);
  });
});

app.get("/health", (req, res) => {
  res.json({
    status: "CROWN & DAGGER server online",
    version: "V3 special abilities",
    rooms: rooms.size,
    minPlayers: MIN_PLAYERS,
    maxPlayers: MAX_PLAYERS,
    discussionSeconds: DISCUSSION_SECONDS
  });
});

const PORT = process.env.PORT || 3000;

server.listen(PORT, () => {
  console.log("CROWN & DAGGER V3 running on port " + PORT);
});
