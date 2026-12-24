const { Server } = require('socket.io');
const { getFirebaseAuth } = require('./firebase');
const User = require('../models/User');
const Organization = require('../models/Organization');

let ioInstance = null;
// Map orgId -> Map<socketId, { email, name }>
const onlineByOrg = new Map();

function broadcastOnline(orgId) {
  if (!ioInstance) return;
  const map = onlineByOrg.get(orgId);
  const emails = map
    ? Array.from(new Set(Array.from(map.values()).map((u) => u.email)))
    : [];
  ioInstance.to(`org:${orgId}`).emit('org:online', { emails });
}

function initSocket(httpServer, allowedOrigins = []) {
  ioInstance = new Server(httpServer, {
    cors: {
      origin: (origin, callback) => {
        if (!origin || allowedOrigins.includes(origin)) {
          return callback(null, true);
        }
        return callback(new Error('Socket CORS blocked'));
      },
      credentials: true,
    },
  });

  ioInstance.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token;
      if (!token) return next(new Error('Missing auth token'));
      const decoded = await getFirebaseAuth().verifyIdToken(token);
      const user = await User.findOne({ firebaseUid: decoded.uid });
      if (!user) return next(new Error('User not found'));
      const org = await Organization.findOne({
        $or: [
          { owner: user._id },
          { 'members.user': user._id },
          { 'members.email': user.email.toLowerCase() },
        ],
      }).select('_id');
      if (!org) return next(new Error('No organization'));

      socket.data.userEmail = user.email.toLowerCase();
      socket.data.userName = user.name || user.email.split('@')[0];
      socket.data.orgId = org._id.toString();
      return next();
    } catch {
      return next(new Error('Authentication failed'));
    }
  });

  ioInstance.on('connection', (socket) => {
    const { orgId, userEmail, userName } = socket.data;
    const room = `org:${orgId}`;
    socket.join(room);

    if (!onlineByOrg.has(orgId)) onlineByOrg.set(orgId, new Map());
    onlineByOrg.get(orgId).set(socket.id, { email: userEmail, name: userName });
    broadcastOnline(orgId);

    socket.on('chat:typing', (isTyping) => {
      socket.to(room).emit('chat:typing', {
        email: userEmail,
        name: userName,
        isTyping: Boolean(isTyping),
      });
    });

    socket.on('disconnect', () => {
      const map = onlineByOrg.get(orgId);
      if (map) {
        map.delete(socket.id);
        if (map.size === 0) onlineByOrg.delete(orgId);
      }
      broadcastOnline(orgId);
    });
  });

  return ioInstance;
}

function emitToOrg(orgId, event, payload) {
  if (!ioInstance || !orgId) return;
  ioInstance.to(`org:${String(orgId)}`).emit(event, payload);
}

module.exports = { initSocket, emitToOrg };
