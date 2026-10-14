'use strict';

// Live updates over Socket.IO. Every socket signs in with its session token and joins
// rooms by what it may see:
//   staff            every home (super admin, staff, viewer)
//   home:<id>        charger status of a home (technicians and homeowners of that home)
//   homeall:<id>     every session and command of a home (technicians assigned to it)
//   tag:<id>:<card>  a homeowner's own sessions
//   cp:<charger>     raw OCPP traffic of one charger, joined on demand ('watch')

const { userForToken } = require('./auth/sessions');
const { canSeeHome, homeScope, ownCardOnly } = require('./auth/access');
const { can } = require('./auth/permissions');

function attachLive(io, { hub, remote, log }) {
  io.use((socket, next) => {
    userForToken(String(socket.handshake.auth?.token || ''))
      .then(user => {
        if (!user) return next(new Error('sign in again'));
        socket.data.user = user;
        socket.data.token = String(socket.handshake.auth.token);
        next();
      })
      .catch(() => next(new Error('server error')));
  });

  io.on('connection', socket => {
    const user = socket.data.user;
    const scope = homeScope(user);
    if (scope === null) {
      socket.join('staff');
    } else {
      for (const h of scope) {
        socket.join(`home:${h}`);
        if (!ownCardOnly(user)) socket.join(`homeall:${h}`);
        else if (user.idTag) socket.join(`tag:${h}:${user.idTag}`);
      }
    }
    socket.on('watch', chargerId => {
      const c = hub.get(String(chargerId));
      if (!c || !can(user, 'ocpp.log') || !canSeeHome(user, c.homeId)) return;
      for (const room of socket.rooms) if (room.startsWith('cp:')) socket.leave(room);
      socket.join(`cp:${c.id}`);
    });
    socket.on('unwatch', () => {
      for (const room of socket.rooms) if (room.startsWith('cp:')) socket.leave(room);
    });
  });

  hub.on('charger', v => io.to('staff').to(`home:${v.homeId}`).emit('charger', v));
  hub.on('session', s => io.to('staff').to(`homeall:${s.homeId}`).to(`tag:${s.homeId}:${s.idTag}`).emit('session', s));
  hub.on('command', c => io.to('staff').to(`homeall:${c.homeId}`).emit('command', c));
  hub.on('message', m => io.to(`cp:${m.chargePointId}`).emit('message', m));
  if (remote) remote.on('presence', (serial, p) => io.to('staff').emit('pi', { serial, ...p }));

  // Sessions end (logout, expiry, password reset, role change): drop sockets that no longer match
  const timer = setInterval(async () => {
    for (const socket of await io.fetchSockets()) {
      try {
        const now = await userForToken(socket.data.token);
        const was = socket.data.user;
        if (!now || now.role !== was.role || now.idTag !== was.idTag || now.homes.join() !== was.homes.join()) {
          socket.disconnect(true);
        }
      } catch (err) {
        log(`live: session check failed: ${err.message}`);
      }
    }
  }, 60_000);

  return { close: () => clearInterval(timer) };
}

module.exports = { attachLive };
