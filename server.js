const path = require("path");
const fs = require("fs");
const express = require("express");
const session = require("express-session");
const http = require("http");
const { Server } = require("socket.io");
const bcrypt = require("bcrypt");

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const PORT = process.env.PORT || 3000;

const USERS_FILE = path.join(__dirname, "users.json");
const CH_FILE = path.join(__dirname, "channels.json");

function loadUsers(){ try{ return JSON.parse(fs.readFileSync(USERS_FILE,"utf-8")); } catch{ return []; } }
function saveUsers(u){ fs.writeFileSync(USERS_FILE, JSON.stringify(u,null,2), "utf-8"); }
function loadChannels(){ try{ return JSON.parse(fs.readFileSync(CH_FILE,"utf-8")); } catch{ return []; } }
function saveChannels(c){ fs.writeFileSync(CH_FILE, JSON.stringify(c,null,2), "utf-8"); }

app.use(express.json({limit:"10mb"}));
app.use(express.urlencoded({ extended: false }));
app.use(session({
  secret: process.env.SESSION_SECRET || "dev-secret-change-me",
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: "lax", maxAge: 1000*60*60*24*7 }
}));

app.use("/public", express.static(path.join(__dirname, "public")));

function requireAuth(req, res, next){ if(req.session?.user) return next(); return res.redirect("/login.html"); }
function requireAdmin(req, res, next){ if(req.session?.user?.admin) return next(); return res.status(403).send("Yetkisiz."); }

// Pages
app.get("/", requireAuth, (req,res)=> res.sendFile(path.join(__dirname,"public","index.html")));
app.get("/room.html", requireAuth, (req,res)=> res.sendFile(path.join(__dirname,"public","room.html")));
app.get("/admin.html", requireAuth, requireAdmin, (req,res)=> res.sendFile(path.join(__dirname,"public","admin.html")));
app.get("/login.html", (req,res)=> res.sendFile(path.join(__dirname,"public","login.html")));
app.get("/register.html", (req,res)=> res.sendFile(path.join(__dirname,"public","register.html")));

// Helpers
function findUser(username){ return loadUsers().find(u=>u.username.toLowerCase()===String(username||"").toLowerCase()); }
function updateUser(username, updater){
  const users = loadUsers();
  const idx = users.findIndex(u=>u.username.toLowerCase()===String(username||"").toLowerCase());
  if(idx===-1) return false;
  users[idx] = updater(users[idx]);
  saveUsers(users);
  return users[idx];
}

// Auth API
app.get("/api/me", (req,res)=> res.json({ user: req.session.user || null }));
app.post("/api/register", async (req,res)=>{
  const { username, password } = req.body;
  if(!username || !password) return res.status(400).json({error:"Eksik alan."});
  const users = loadUsers();
  if(users.find(u=>u.username.toLowerCase()===String(username).toLowerCase())) return res.status(409).json({error:"Kullanıcı adı zaten var."});
  const passwordHash = await bcrypt.hash(password, 10);
  users.push({ username, passwordHash, admin:false, avatarUrl:"", status:"online", accent:"#6366f1", about:"", friends:[], requests:{incoming:[], outgoing:[]}, createdAt:new Date().toISOString() });
  saveUsers(users);
  res.json({ ok:true });
});
app.post("/api/login", async (req,res)=>{
  const { username, password } = req.body;
  const user = findUser(username);
  if(!user) return res.status(401).json({error:"Geçersiz kullanıcı adı veya şifre."});
  const ok = await bcrypt.compare(password, user.passwordHash);
  if(!ok) return res.status(401).json({error:"Geçersiz kullanıcı adı veya şifre."});
  req.session.user = { username: user.username, admin: !!user.admin, avatarUrl: user.avatarUrl, status: user.status, accent: user.accent || "#6366f1", about: user.about || "" };
  res.json({ ok:true, user: req.session.user });
});
app.post("/api/logout", (req,res)=>{ req.session.destroy(()=> res.json({ ok:true })); });

// Profile API
app.post("/api/profile", requireAuth, (req,res)=>{
  const { avatarUrl, status, accent, about } = req.body;
  const updated = updateUser(req.session.user.username, (user)=>{
    if(typeof avatarUrl === "string") user.avatarUrl = avatarUrl;
    if(typeof status === "string") user.status = status;
    if(typeof accent === "string") user.accent = accent;
    if(typeof about === "string") user.about = about;
    return user;
  });
  if(updated){
    req.session.user = { ...req.session.user, avatarUrl: updated.avatarUrl, status: updated.status, accent: updated.accent, about: updated.about };
    io.emit("presence:list", getOnlineList());
  }
  res.json({ ok:true });
});

// Channels API
app.get("/api/channels", requireAuth, (req,res)=> res.json({ tree: loadChannels() }));
app.post("/api/channels", requireAuth, requireAdmin, (req,res)=>{
  const { parentId, name } = req.body;
  if(!name) return res.status(400).json({ error: "İsim gerekli." });
  const tree = loadChannels();
  const id = "ch-" + Math.random().toString(36).slice(2,8);
  if(!parentId){
    tree.push({ id, name, type: "category", children: [] });
  } else {
    function addNode(nodes){
      for(const n of nodes){
        if(n.id === parentId && n.type === "category"){
          n.children = n.children || [];
          n.children.push({ id, name: "🔊 " + name, type: "voice" });
          return true;
        }
        if(n.children && addNode(n.children)) return true;
      }
      return false;
    }
    addNode(tree);
  }
  saveChannels(tree);
  res.json({ ok:true, id });
});
app.put("/api/channels/:id", requireAuth, requireAdmin, (req,res)=>{
  const { id } = req.params;
  const { name } = req.body;
  if(!name) return res.status(400).json({ error: "İsim gerekli." });
  const tree = loadChannels();
  function renameNode(nodes){
    for(const n of nodes){
      if(n.id === id){ n.name = name; return true; }
      if(n.children && renameNode(n.children)) return true;
    }
    return false;
  }
  if(!renameNode(tree)) return res.status(404).json({ error: "Bulunamadı" });
  saveChannels(tree);
  res.json({ ok:true });
});
app.delete("/api/channels/:id", requireAuth, requireAdmin, (req,res)=>{
  const { id } = req.params;
  const tree = loadChannels();
  function removeNode(nodes){
    for(let i=0; i<nodes.length; i++){
      const n = nodes[i];
      if(n.id === id){ nodes.splice(i,1); return true; }
      if(n.children && removeNode(n.children)) return true;
    }
    return false;
  }
  removeNode(tree);
  saveChannels(tree);
  res.json({ ok:true });
});

// Users (admin view)
app.get("/api/users", requireAuth, requireAdmin, (req,res)=>{
  const users = loadUsers().map(u=>({ username:u.username, admin:!!u.admin, avatarUrl:u.avatarUrl, accent:u.accent, createdAt:u.createdAt }));
  res.json({ users });
});
app.post("/api/users/delete", requireAuth, requireAdmin, (req,res)=>{
  const { username } = req.body;
  if(username==="admin") return res.status(400).json({error:"Admin silinemez"});
  const users = loadUsers().filter(u=>u.username!==username);
  saveUsers(users);
  res.json({ ok:true });
});

// Friends API
app.get("/api/friends/list", requireAuth, (req,res)=>{
  const me = findUser(req.session.user.username);
  if(!me) return res.status(401).json({error:"Bulunamadı"});
  res.json({ friends: me.friends || [], incoming: me.requests?.incoming || [], outgoing: me.requests?.outgoing || [] });
});
app.post("/api/friends/request", requireAuth, (req,res)=>{
  const { to } = req.body;
  if(!to) return res.status(400).json({error:"Hedef gerekli."});
  if(to.toLowerCase()===req.session.user.username.toLowerCase()) return res.status(400).json({error:"Kendinize istek gönderemezsiniz."});
  const target = findUser(to); if(!target) return res.status(404).json({error:"Kullanıcı yok."});
  updateUser(req.session.user.username, (u)=>{
    u.requests = u.requests || {incoming:[], outgoing:[]};
    if(!u.requests.outgoing.includes(to)) u.requests.outgoing.push(to);
    return u;
  });
  updateUser(to, (u)=>{
    u.requests = u.requests || {incoming:[], outgoing:[]};
    if(!u.requests.incoming.includes(req.session.user.username)) u.requests.incoming.push(req.session.user.username);
    return u;
  });
  res.json({ ok:true });
});
app.post("/api/friends/respond", requireAuth, (req,res)=>{
  const { from, accept } = req.body;
  const meName = req.session.user.username;
  const me = findUser(meName); const other = findUser(from);
  if(!me || !other) return res.status(404).json({error:"Kullanıcı yok."});
  if(accept){
    updateUser(meName, (u)=>{
      u.requests.incoming = (u.requests.incoming||[]).filter(x=>x!==from);
      u.friends = Array.from(new Set([...(u.friends||[]), from]));
      return u;
    });
    updateUser(from, (u)=>{
      u.requests.outgoing = (u.requests.outgoing||[]).filter(x=>x!==meName);
      u.friends = Array.from(new Set([...(u.friends||[]), meName]));
      return u;
    });
  } else {
    updateUser(meName, (u)=>{ u.requests.incoming=(u.requests.incoming||[]).filter(x=>x!==from); return u; });
    updateUser(from, (u)=>{ u.requests.outgoing=(u.requests.outgoing||[]).filter(x=>x!==meName); return u; });
  }
  res.json({ ok:true });
});

// --- Socket.IO: signalling + chat + DMs + presence ---
const presence = new Map(); // username -> Set(socketId)
function getOnlineList(){
  const arr = [];
  const users = loadUsers();
  for(const [username, set] of presence.entries()){
    const user = users.find(u=>u.username===username) || { username };
    arr.push({ username, avatarUrl: user.avatarUrl || "", status: user.status || "online", accent: user.accent || "#6366f1" });
  }
  return arr;
}
io.on("connection", (socket)=>{
  socket.on("hello", ({ username, displayName })=>{
    socket.data.username = username;
    socket.data.displayName = displayName || username || "Guest";
    if(!presence.has(username)) presence.set(username, new Set());
    presence.get(username).add(socket.id);
    io.emit("presence:list", getOnlineList());
  });

  socket.on("join", ({ roomId, displayName })=>{
    socket.data.displayName = displayName || socket.data.displayName || "Guest";
    socket.join(roomId);
    // Notify current users in room
    const peers = Array.from(io.sockets.adapter.rooms.get(roomId) || [])
      .filter(id=>id!==socket.id)
      .map(id=>({ id, displayName: io.sockets.sockets.get(id)?.data.displayName || "Guest" }));
    socket.emit("users-in-room", peers);
    socket.to(roomId).emit("user-joined", { id: socket.id, displayName: socket.data.displayName });
    // Chat text in channel
    socket.on("chat:message", ({ roomId, text, from })=>{
      io.to(roomId).emit("chat:message", { from, text, at: Date.now() });
    });
    // WebRTC signalling
    socket.on("offer", ({to,sdp}) => socket.to(to).emit("offer", { from: socket.id, sdp }));
    socket.on("answer", ({to,sdp}) => socket.to(to).emit("answer", { from: socket.id, sdp }));
    socket.on("ice-candidate", ({to,candidate}) => socket.to(to).emit("ice-candidate", { from: socket.id, candidate }));
    socket.on("leave", ()=>{
      socket.leave(roomId);
      socket.to(roomId).emit("user-left", { id: socket.id });
    });
  });

  // Friends-only DMs
  socket.on("dm", ({ to, from, text })=>{
    const me = findUser(from); const other = findUser(to);
    if(!me || !other) return;
    const isFriend = (me.friends||[]).includes(other.username) && (other.friends||[]).includes(me.username);
    if(!isFriend) { socket.emit("dm:denied", { to, reason: "Arkadaş değilsiniz." }); return; }
    const targets = presence.get(to);
    const payload = { from, to, text, at: Date.now() };
    if(targets){
      for(const sid of targets){ io.to(sid).emit("dm", payload); }
    }
    socket.emit("dm", payload);
  });

  socket.on("disconnect", ()=>{
    const username = socket.data.username;
    if(username && presence.has(username)){
      const set = presence.get(username);
      set.delete(socket.id);
      if(set.size===0) presence.delete(username);
      io.emit("presence:list", getOnlineList());
    }
  });
});

server.listen(PORT, ()=> console.log(`Server running at http://localhost:${PORT}`));
