const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;

// 1. Static HTTP Server serving public/index.html
const server = http.createServer((req, res) => {
  const cleanUrl = req.url.split('?')[0];
  let filePath = path.join(__dirname, 'public', cleanUrl === '/' ? 'index.html' : cleanUrl);

  // Prevent directory traversal
  if (!filePath.startsWith(path.join(__dirname, 'public'))) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('404 Not Found');
    }
    const ext = path.extname(filePath);
    const mimeTypes = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'application/javascript',
      '.css': 'text/css',
      '.json': 'application/json'
    };
    res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'text/plain' });
    res.end(data);
  });
});

// 2. Authoritative Room State & Ludo Engine on Server
const COLORS = ['red', 'green', 'yellow', 'blue'];
const COLOR_LABELS = { red: 'Red', green: 'Green', yellow: 'Yellow', blue: 'Blue' };
const START_INDEX = { red: 0, green: 13, yellow: 26, blue: 39 };
const SAFE_TRACK_INDICES = new Set([0, 8, 13, 21, 26, 34, 39, 47]);

const rooms = new Map(); // roomCode -> roomObj

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return rooms.has(code) ? generateRoomCode() : code;
}

function getGlobalTrackIndex(color, progress) {
  if (progress < 0 || progress > 50) return null;
  return (START_INDEX[color] + progress) % 52;
}

function getValidMoves(gameState, color, diceVal) {
  const tokens = gameState.players[color].tokens;
  const valid = [];
  tokens.forEach((prog, idx) => {
    if (prog === 56) return;
    if (prog === -1) {
      if (diceVal === 6) valid.push(idx);
    } else if (prog + diceVal <= 56) {
      valid.push(idx);
    }
  });
  return valid;
}

function addRoomLog(gameState, msg) {
  gameState.logs.unshift(msg);
  if (gameState.logs.length > 30) gameState.logs.pop();
}

function broadcastRoom(room) {
  const payload = JSON.stringify({ type: 'ROOM_SYNC', room });
  room.clients.forEach(ws => {
    if (ws.readyState === 1) {
      ws.send(payload);
    }
  });
}

function chooseBestAIMove(gameState, color, diceVal, validMoves) {
  let bestIdx = validMoves[0];
  let bestScore = -Infinity;

  validMoves.forEach(idx => {
    const prog = gameState.players[color].tokens[idx];
    const nextProg = (prog === -1) ? 0 : prog + diceVal;
    let score = 0;

    if (nextProg === 56) score += 120;
    if (prog === -1 && nextProg === 0) score += 75;

    if (nextProg >= 0 && nextProg <= 50) {
      const targetGlobal = getGlobalTrackIndex(color, nextProg);
      if (!SAFE_TRACK_INDICES.has(targetGlobal)) {
        gameState.activeColors.forEach(opp => {
          if (opp === color) return;
          gameState.players[opp].tokens.forEach(opProg => {
            if (opProg >= 0 && opProg <= 50 && getGlobalTrackIndex(opp, opProg) === targetGlobal) {
              score += 140;
            }
          });
        });
      } else {
        score += 45;
      }
    }

    if (prog <= 50 && nextProg > 50) score += 65;

    if (prog > 0 && prog <= 50) {
      const curGlobal = getGlobalTrackIndex(color, prog);
      if (!SAFE_TRACK_INDICES.has(curGlobal)) {
        gameState.activeColors.forEach(opp => {
          if (opp === color) return;
          gameState.players[opp].tokens.forEach(opProg => {
            if (opProg >= 0 && opProg <= 50) {
              const opGlobal = getGlobalTrackIndex(opp, opProg);
              const dist = (curGlobal - opGlobal + 52) % 52;
              if (dist >= 1 && dist <= 6) score += 40;
            }
          });
        });
      }
    }

    score += nextProg * 0.4;
    if (score > bestScore) {
      bestScore = score;
      bestIdx = idx;
    }
  });

  return bestIdx;
}

function scheduleAITurnIfNeeded(room) {
  const gs = room.gameState;
  if (!gs || gs.phase !== 'ROLL') return;
  const p = gs.players[gs.turnColor];
  if (!p || p.type !== 'ai') return;

  setTimeout(() => {
    if (!rooms.has(room.code)) return;
    if (gs.phase === 'ROLL' && gs.players[gs.turnColor].type === 'ai') {
      executeServerRoll(room);
    }
  }, 750);
}

function advanceServerTurn(room) {
  const gs = room.gameState;
  const idx = gs.activeColors.indexOf(gs.turnColor);
  gs.turnColor = gs.activeColors[(idx + 1) % gs.activeColors.length];
  gs.diceValue = null;
  gs.consecutiveSixes = 0;
  gs.phase = 'ROLL';
  broadcastRoom(room);
  scheduleAITurnIfNeeded(room);
}

function executeServerRoll(room) {
  const gs = room.gameState;
  if (!gs || gs.phase !== 'ROLL') return;

  const rolled = Math.floor(Math.random() * 6) + 1;
  gs.diceValue = rolled;
  gs.rollCounter = (gs.rollCounter || 0) + 1;

  if (rolled === 6) {
    gs.consecutiveSixes += 1;
  } else {
    gs.consecutiveSixes = 0;
  }

  addRoomLog(gs, `${COLOR_LABELS[gs.turnColor]} rolled a ${rolled}${gs.consecutiveSixes > 1 ? ` (${gs.consecutiveSixes}x 6s!)` : ''}.`);

  if (gs.consecutiveSixes >= 3) {
    addRoomLog(gs, `⚠️ Three consecutive 6s! ${COLOR_LABELS[gs.turnColor]} forfeits turn.`);
    gs.consecutiveSixes = 0;
    broadcastRoom(room);
    setTimeout(() => advanceServerTurn(room), 700);
    return;
  }

  const validMoves = getValidMoves(gs, gs.turnColor, rolled);
  if (validMoves.length === 0) {
    addRoomLog(gs, `No legal moves for ${COLOR_LABELS[gs.turnColor]}.`);
    broadcastRoom(room);
    setTimeout(() => advanceServerTurn(room), 650);
    return;
  }

  gs.phase = 'MOVE';
  broadcastRoom(room);

  const currentPlayer = gs.players[gs.turnColor];
  if (currentPlayer.type === 'ai') {
    setTimeout(() => {
      const chosen = chooseBestAIMove(gs, gs.turnColor, rolled, validMoves);
      executeServerMove(room, chosen);
    }, 650);
  } else if (validMoves.length === 1) {
    setTimeout(() => {
      executeServerMove(room, validMoves[0]);
    }, 450);
  }
}

function executeServerMove(room, tokenIdx) {
  const gs = room.gameState;
  if (!gs || gs.phase !== 'MOVE') return;
  const color = gs.turnColor;
  const validMoves = getValidMoves(gs, color, gs.diceValue);
  if (!validMoves.includes(tokenIdx)) return;

  let currentProg = gs.players[color].tokens[tokenIdx];
  const steps = currentProg === -1 ? 1 : gs.diceValue;
  currentProg = (currentProg === -1) ? 0 : currentProg + steps;
  gs.players[color].tokens[tokenIdx] = currentProg;

  let earnedBonusRoll = (gs.diceValue === 6);

  if (currentProg === 56) {
    earnedBonusRoll = true;
    addRoomLog(gs, `🎉 ${COLOR_LABELS[color]} brought Token #${tokenIdx + 1} HOME! (+1 Bonus Roll)`);
  }

  if (currentProg >= 0 && currentProg <= 50) {
    const landedGlobal = getGlobalTrackIndex(color, currentProg);
    if (!SAFE_TRACK_INDICES.has(landedGlobal)) {
      gs.activeColors.forEach(oppColor => {
        if (oppColor === color) return;
        gs.players[oppColor].tokens.forEach((oppProg, oppIdx) => {
          if (oppProg >= 0 && oppProg <= 50 && getGlobalTrackIndex(oppColor, oppProg) === landedGlobal) {
            gs.players[oppColor].tokens[oppIdx] = -1;
            gs.players[color].captures += 1;
            earnedBonusRoll = true;
            addRoomLog(gs, `💥 ${COLOR_LABELS[color]} captured ${COLOR_LABELS[oppColor]}'s token! (+1 Bonus Roll)`);
          }
        });
      });
    }
  }

  if (gs.players[color].tokens.every(p => p === 56)) {
    gs.phase = 'GAME_OVER';
    gs.winner = color;
    addRoomLog(gs, `👑 ${gs.players[color].name} (${COLOR_LABELS[color]}) WINS THE GAME!`);
    broadcastRoom(room);
    return;
  }

  if (earnedBonusRoll) {
    gs.phase = 'ROLL';
    gs.diceValue = null;
    addRoomLog(gs, `🎲 Bonus roll awarded to ${COLOR_LABELS[color]}!`);
    broadcastRoom(room);
    scheduleAITurnIfNeeded(room);
  } else {
    advanceServerTurn(room);
  }
}

// 3. WebSocket Server Handling
const wss = new WebSocketServer({ server });

wss.on('connection', (ws) => {
  ws.currentRoomCode = null;
  ws.clientId = null;

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch (e) { return; }

    if (msg.type === 'CREATE_ROOM') {
      const code = generateRoomCode();
      const activeColors = msg.playerCount === 2 ? ['red', 'yellow'] : ['red', 'green', 'yellow', 'blue'];
      const room = {
        code,
        hostId: msg.clientId,
        activeColors,
        started: false,
        seats: {
          red: { clientId: msg.clientId, name: msg.name || 'Host' },
          green: null,
          yellow: null,
          blue: null
        },
        gameState: null,
        clients: new Set([ws])
      };
      // Avoid serializing Set in JSON
      Object.defineProperty(room, 'clients', { enumerable: false, value: new Set([ws]) });

      rooms.set(code, room);
      ws.currentRoomCode = code;
      ws.clientId = msg.clientId;
      broadcastRoom(room);
    }

    else if (msg.type === 'JOIN_ROOM') {
      const code = String(msg.code || '').trim().toUpperCase();
      const room = rooms.get(code);
      if (!room) {
        ws.send(JSON.stringify({ type: 'ERROR', message: `Room "${code}" does not exist.` }));
        return;
      }

      room.clients.add(ws);
      ws.currentRoomCode = code;
      ws.clientId = msg.clientId;

      // Reconnect existing seat if client refreshes or reconnects
      let assigned = Object.keys(room.seats).find(
        c => room.seats[c] && room.seats[c].clientId === msg.clientId
      );

      // Otherwise assign first open seat if match hasn't started
      if (!assigned && !room.started) {
        assigned = room.activeColors.find(c => !room.seats[c]);
        if (assigned) {
          room.seats[assigned] = { clientId: msg.clientId, name: msg.name || 'Player' };
        }
      }

      broadcastRoom(room);
    }

    else if (msg.type === 'CLAIM_SEAT') {
      const room = rooms.get(ws.currentRoomCode);
      if (!room || room.started) return;
      const seat = msg.seat;
      if (room.activeColors.includes(seat) && !room.seats[seat]) {
        Object.keys(room.seats).forEach(c => {
          if (room.seats[c] && room.seats[c].clientId === msg.clientId) {
            room.seats[c] = null;
          }
        });
        room.seats[seat] = { clientId: msg.clientId, name: msg.name || 'Player' };
        broadcastRoom(room);
      }
    }

    else if (msg.type === 'START_MATCH') {
      const room = rooms.get(ws.currentRoomCode);
      if (!room || room.hostId !== msg.clientId) return;

      const fillAI = !!msg.fillAI;
      let activeColors = [...room.activeColors];
      if (!fillAI) {
        activeColors = activeColors.filter(c => room.seats[c]);
        if (activeColors.length === 0) activeColors = [room.activeColors[0]];
      }

      const players = {};
      COLORS.forEach(color => {
        const isActive = activeColors.includes(color);
        const occupant = room.seats[color];
        if (occupant) {
          players[color] = {
            name: occupant.name,
            type: 'human',
            active: isActive,
            captures: 0,
            tokens: [-1, -1, -1, -1]
          };
        } else {
          players[color] = {
            name: `${COLOR_LABELS[color]} Bot`,
            type: 'ai',
            active: isActive && fillAI,
            captures: 0,
            tokens: [-1, -1, -1, -1]
          };
        }
      });

      room.started = true;
      room.gameState = {
        mode: 'online',
        roomCode: room.code,
        activeColors,
        players,
        turnColor: activeColors[0],
        diceValue: null,
        rollCounter: 0,
        phase: 'ROLL',
        consecutiveSixes: 0,
        winner: null,
        logs: [`🌐 Server Room ${room.code} started with ${activeColors.length} players!`]
      };

      broadcastRoom(room);
      scheduleAITurnIfNeeded(room);
    }

    else if (msg.type === 'ROLL_DICE') {
      const room = rooms.get(ws.currentRoomCode);
      if (!room || !room.started || !room.gameState) return;
      const gs = room.gameState;
      const seatOccupant = room.seats[gs.turnColor];
      if (seatOccupant && seatOccupant.clientId === msg.clientId && gs.phase === 'ROLL') {
        executeServerRoll(room);
      }
    }

    else if (msg.type === 'MOVE_TOKEN') {
      const room = rooms.get(ws.currentRoomCode);
      if (!room || !room.started || !room.gameState) return;
      const gs = room.gameState;
      const seatOccupant = room.seats[gs.turnColor];
      if (seatOccupant && seatOccupant.clientId === msg.clientId && gs.phase === 'MOVE') {
        executeServerMove(room, msg.tokenIdx);
      }
    }
  });

  ws.on('close', () => {
    if (ws.currentRoomCode && rooms.has(ws.currentRoomCode)) {
      const room = rooms.get(ws.currentRoomCode);
      room.clients.delete(ws);
    }
  });
});

server.listen(PORT, () => {
  console.log(`==================================================`);
  console.log(`🎲 Royal Ludo Live Server running on port ${PORT}`);
  console.log(`👉 Local URL:  http://localhost:${PORT}`);
  console.log(`👉 ngrok cmd:  ngrok http ${PORT}`);
  console.log(`==================================================`);
});
