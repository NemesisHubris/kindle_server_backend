// server.js
// Matchmaking + tic-tac-toe/connect4 server with simple player registration (token).
// Ready for Render: listens on process.env.PORT and binds to 0.0.0.0

const express = require('express');
const bodyParser = require('body-parser');
const cors = require('cors');
const shortid = require('shortid');
const crypto = require('crypto');

const app = express();
app.use(bodyParser.json());
app.use(cors());

const PORT = process.env.PORT || 3000;
function now(){ return Date.now(); }

/* ===== Simple in-memory stores (POC) ===== */
const players = {};   // players[playerId] = { token, createdAt, meta }
const queues = {};    // queues[gameType] = [ { playerId, createdAt, meta } ]
const waiting = {};   // waiting[playerId] = { gameType, joinedAt }
const games = {};     // games[gameId] = { ... }

/* Config */
const QUEUE_TIMEOUT_MS = 1000 * 60;
const HEARTBEAT_TIMEOUT_MS = 1000 * 45;
const MATCH_TYPES = ['tictactoe','connect4'];

/* Helpers */
function ensureQueue(type){ if(!queues[type]) queues[type]=[]; }
function genToken(){ return crypto.randomBytes(18).toString('hex'); }

/* Simple auth middleware for endpoints that require a player token.
   Accepts token in body.token or Authorization: Bearer <token>.
*/
function requirePlayerAuth(req, res, next){
  var playerId = req.body.playerId || req.params.playerId || (req.query && req.query.playerId);
  if(!playerId) return res.status(400).json({ error:'playerId required' });

  var token = null;
  if(req.body && req.body.token) token = req.body.token;
  else if(req.headers && req.headers.authorization){
    var parts = req.headers.authorization.split(' ');
    if(parts.length===2 && parts[0]==='Bearer') token = parts[1];
  }

  var rec = players[playerId];
  if(!rec) return res.status(401).json({ error:'unknown playerId (register first)' });
  if(!token || token !== rec.token) return res.status(401).json({ error:'invalid or missing token' });

  // attach player meta to req for handlers
  req.playerMeta = rec.meta || {};
  next();
}

/* Periodic cleanup for stale queue entries */
setInterval(function(){
  Object.keys(queues).forEach(function(t){
    var q = queues[t];
    for(var i=q.length-1;i>=0;i--){
      if(now() - q[i].createdAt > QUEUE_TIMEOUT_MS){
        delete waiting[q[i].playerId];
        q.splice(i,1);
      }
    }
  });
}, 5000);

/* Periodic cleanup for games (heartbeats/timeouts) */
setInterval(function(){
  Object.keys(games).forEach(function(gid){
    var g = games[gid];
    g.players.forEach(function(p){
      if(now() - (p.lastSeen||0) > HEARTBEAT_TIMEOUT_MS){
        console.log('Player', p.id, 'timed out from game', gid);
        g.status = 'forfeit';
        g.lastActivity = now();
      }
    });
    if(now() - g.lastActivity > 1000*60*30){
      delete games[gid];
    }
  });
}, 5000);

/* Health */
app.get('/health', function(req,res){
  res.json({ ok:true, now: now() });
});

/* ====== Registration endpoint ======
   POST /register  { username? , meta? }  => { playerId, token }
   Client should persist both (localStorage)
*/
app.post('/register', function(req,res){
  var meta = req.body.meta || {};
  var username = req.body.username || null;
  var playerId = 'p_' + shortid.generate();
  var token = genToken();
  players[playerId] = { token: token, createdAt: now(), meta: meta, username: username };
  console.log('Registered player', playerId, 'username', username || '(none)');
  res.json({ playerId: playerId, token: token });
});

/* ===== Matching helper ===== */
function tryMatch(gameType){
  ensureQueue(gameType);
  while(queues[gameType].length >= 2){
    const a = queues[gameType].shift();
    const b = queues[gameType].shift();
    delete waiting[a.playerId];
    delete waiting[b.playerId];

    const gameId = shortid.generate();
    const playersArr = [
      { id: a.playerId, lastSeen: now(), meta: a.meta || {} },
      { id: b.playerId, lastSeen: now(), meta: b.meta || {} }
    ];

    let state=null, turn=null;
    if(gameType==='tictactoe'){
      state = { board: Array(9).fill(null) };
      turn = playersArr[0].id;
    } else if(gameType==='connect4'){
      state = { cols:7, rows:6, board: Array(7).fill(null).map(()=>[]) };
      turn = playersArr[0].id;
    } else {
      state = {}; turn = playersArr[0].id;
    }

    games[gameId] = {
      id: gameId,
      gameType: gameType,
      players: playersArr,
      state: state,
      turn: turn,
      status: 'active',
      createdAt: now(),
      lastActivity: now()
    };

    console.log('Matched', gameType, playersArr[0].id, 'vs', playersArr[1].id, '->', gameId);
  }
}

/* ===== API: join queue (requires auth) ===== */
app.post('/join', requirePlayerAuth, function(req,res){
  const playerId = req.body.playerId;
  const gameType = req.body.gameType || 'tictactoe';
  const meta = req.body.meta || {};

  if(MATCH_TYPES.indexOf(gameType) === -1) return res.status(400).json({ error:'unsupported gameType' });

  if(waiting[playerId] && waiting[playerId].gameType === gameType){
    ensureQueue(gameType);
    var pos = queues[gameType].findIndex(q=>q.playerId===playerId);
    return res.json({ status:'waiting', queuePos: pos>=0?pos+1:null });
  }

  ensureQueue(gameType);
  queues[gameType].push({ playerId: playerId, createdAt: now(), meta: meta });
  waiting[playerId] = { gameType: gameType, joinedAt: now() };

  tryMatch(gameType);
  res.json({ status:'waiting', queuePos: queues[gameType].length });
});

/* cancel queue (requires auth) */
app.post('/cancel', requirePlayerAuth, function(req,res){
  const playerId = req.body.playerId;
  if(!waiting[playerId]) return res.json({ status:'not_waiting' });

  const gameType = waiting[playerId].gameType;
  ensureQueue(gameType);
  var q = queues[gameType];
  for(var i=q.length-1;i>=0;i--){
    if(q[i].playerId === playerId) q.splice(i,1);
  }
  delete waiting[playerId];
  return res.json({ status:'cancelled' });
});

/* check match: returns matched game if active, else queue pos if waiting */
app.get('/match/:playerId', function(req,res){
  const pid = req.params.playerId;
  var foundGame = null;
  Object.keys(games).forEach(function(gid){
    var g = games[gid];
    if(g.players.some(p=>p.id===pid) && g.status === 'active'){
      foundGame = g;
    }
  });
  if(foundGame){
    var opp = foundGame.players.find(p=>p.id!==pid);
    return res.json({ status:'matched', gameId: foundGame.id, opponent: opp?{id:opp.id, meta:opp.meta}:null });
  }
  if(waiting[pid]){
    var pos = null;
    var qType = waiting[pid].gameType;
    ensureQueue(qType);
    pos = queues[qType].findIndex(q=>q.playerId===pid);
    return res.json({ status:'waiting', queuePos: pos>=0?pos+1:null });
  }
  return res.json({ status:'none' });
});

/* get state (no auth required to view) */
app.get('/state/:gameId', function(req,res){
  const gid = req.params.gameId;
  const g = games[gid];
  if(!g) return res.status(404).json({ error:'no game' });
  return res.json({
    id: g.id,
    gameType: g.gameType,
    state: g.state,
    turn: g.turn,
    players: g.players.map(p=>({ id:p.id, meta:p.meta })),
    status: g.status,
    lastActivity: g.lastActivity
  });
});

/* heartbeat (requires auth) */
app.post('/heartbeat', requirePlayerAuth, function(req,res){
  const { gameId, playerId } = req.body;
  if(!gameId || !playerId) return res.status(400).json({ error:'gameId & playerId required' });
  var g = games[gameId];
  if(!g) return res.status(404).json({ error:'no game' });
  var p = g.players.find(x=>x.id===playerId);
  if(p){ p.lastSeen = now(); g.lastActivity = now(); return res.json({ ok:true }); }
  return res.status(400).json({ error:'player not in game' });
});

/* move (requires auth) */
app.post('/move', requirePlayerAuth, function(req,res){
  const { gameId, playerId, payload } = req.body;
  if(!gameId || !playerId) return res.status(400).json({ error:'gameId & playerId required' });
  const g = games[gameId];
  if(!g) return res.status(404).json({ error:'no game' });
  if(g.status !== 'active') return res.status(400).json({ error:'game not active' });
  if(g.turn !== playerId) return res.status(400).json({ error:'not your turn' });

  if(g.gameType === 'tictactoe'){
    var idx = parseInt(payload,10);
    if(isNaN(idx) || idx<0 || idx>8) return res.status(400).json({ error:'bad index' });
    if(g.state.board[idx] !== null) return res.status(400).json({ error:'cell taken' });

    var symbol = (g.players[0].id===playerId) ? 'X' : 'O';
    g.state.board[idx] = symbol;
    var other = g.players.find(p=>p.id!==playerId);
    g.turn = other.id;
    g.lastActivity = now();

    var b = g.state.board;
    var wins = [
      [0,1,2],[3,4,5],[6,7,8],
      [0,3,6],[1,4,7],[2,5,8],
      [0,4,8],[2,4,6]
    ];
    for(var i=0;i<wins.length;i++){
      var a1=wins[i][0], a2=wins[i][1], a3=wins[i][2];
      if(b[a1] && b[a1]===b[a2] && b[a2]===b[a3]){
        g.status = 'finished';
        g.winner = playerId;
        return res.json({ ok:true, game: g });
      }
    }
    if(b.every(x=>x!==null)){ g.status='finished'; g.winner=null; return res.json({ ok:true, game: g }); }
    return res.json({ ok:true, game: g });
  } else if(g.gameType === 'connect4'){
    var col = parseInt(payload,10);
    if(isNaN(col) || col<0 || col>=g.state.cols) return res.status(400).json({ error:'bad column' });
    var colArr = g.state.board[col];
    if(colArr.length >= g.state.rows) return res.status(400).json({ error:'column full' });
    var symbol = (g.players[0].id===playerId) ? 'A' : 'B';
    colArr.push(symbol);
    var other = g.players.find(p=>p.id!==playerId);
    g.turn = other.id;
    g.lastActivity = now();
    return res.json({ ok:true, game: g });
  } else {
    return res.status(400).json({ error:'unsupported gameType' });
  }
});

/* leave / forfeit (requires auth) */
app.post('/leave', requirePlayerAuth, function(req,res){
  const { gameId, playerId } = req.body;
  if(!gameId || !playerId) return res.status(400).json({ error:'gameId & playerId required' });
  var g = games[gameId];
  if(!g) return res.status(404).json({ error:'no game' });
  g.status = 'forfeit';
  g.forfeitedBy = playerId;
  g.lastActivity = now();
  return res.json({ ok:true, game: g });
});

/* Start server, bind to all interfaces (0.0.0.0) so it works on Render and LAN */
app.listen(PORT, '0.0.0.0', function(){ console.log('Server listening on', PORT); });