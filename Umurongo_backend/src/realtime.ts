import type { Server as HttpServer } from 'node:http';
import { Server, type Socket } from 'socket.io';
import type { CallView, JourneyStatus, StaffStatus, TicketStatus } from '@umurongo/shared';
import { corsOrigins } from './env';
import { verifyToken } from './auth';
import { invalidateLive } from './services/live-cache';

// Socket.IO only tells clients *that* something changed; clients then refetch with REST.
// Events never carry names or phone numbers.
//
// Rooms:
//   hospital:<id>    staff of that hospital only (needs a staff token for the same hospital)
//   department:<id>  public: "the line moved" (patient pages of that department)
//   tv:<hospitalId>  public: calls and staff status for the waiting-room TV
//   ticket:<token>   public: one patient's ticket, joined with the secret link token
//   journey:<token>  public: one patient's journey (patient page), joined with the secret journey token
//   checkin:<token>  public: one self check-in, joined with its secret token
let io: Server | null = null;

const PUBLIC_ROOM = /^(department|tv):[\w-]{1,64}$/;
const TICKET_ROOM = /^(ticket|journey|checkin):[A-Za-z0-9_-]{22}$/;
const HOSPITAL_ROOM = /^hospital:([\w-]{1,64})$/;
const MAX_ROOMS_PER_SOCKET = 30;

/** Decides whether a socket may join a room. Exported for tests. */
export function canJoin(room: string, staffHospitalId: string | null): boolean {
  if (PUBLIC_ROOM.test(room) || TICKET_ROOM.test(room)) return true;
  const m = HOSPITAL_ROOM.exec(room);
  return !!m && staffHospitalId === m[1];
}

function onConnection(socket: Socket) {
  const claims = verifyToken(socket.handshake.auth?.token as string | undefined);
  socket.on('join', (rooms: unknown) => {
    if (!Array.isArray(rooms)) return;
    for (const room of rooms.slice(0, 20)) {
      if (socket.rooms.size > MAX_ROOMS_PER_SOCKET) break; // a client needs a handful; stop room flooding
      if (typeof room === 'string' && canJoin(room, claims?.hospitalId ?? null)) socket.join(room);
    }
  });
  socket.on('leave', (rooms: unknown) => {
    if (Array.isArray(rooms)) rooms.forEach((r) => typeof r === 'string' && socket.leave(r));
  });
}

export function attachRealtime(server: HttpServer) {
  // Clients only send small "join"/"leave" lists, so a 16 kB message limit is plenty (default 1 MB).
  io = new Server(server, { cors: { origin: corsOrigins }, pingInterval: 20_000, pingTimeout: 15_000, maxHttpBufferSize: 16_384 });
  io.on('connection', onConnection);
  return io;
}

// Every event first clears the shared live-view cache, so the refetch it triggers sees fresh data.
export const emit = {
  queueUpdated(hospitalId: string, departmentId: string) {
    invalidateLive();
    io?.to([`department:${departmentId}`, `hospital:${hospitalId}`, `tv:${hospitalId}`]).emit('queue:update', { departmentId });
  },
  ticketUpdated(t: { id: string; publicToken: string; status: TicketStatus; hospitalId: string }) {
    invalidateLive();
    io?.to(`ticket:${t.publicToken}`).emit('ticket:update', { status: t.status });
    io?.to(`hospital:${t.hospitalId}`).emit('ticket:update', { id: t.id, status: t.status });
  },
  staffStatus(hospitalId: string, staffId: string, status: StaffStatus) {
    invalidateLive();
    io?.to([`hospital:${hospitalId}`, `tv:${hospitalId}`]).emit('staff:status', { staffId, status });
  },
  callNew(hospitalId: string, call: CallView) {
    invalidateLive();
    io?.to([`hospital:${hospitalId}`, `tv:${hospitalId}`]).emit('call:new', call);
  },
  /** The patient page of one journey: refetch. Carries the journey status only. */
  journeyUpdated(journeyToken: string, status: JourneyStatus) {
    invalidateLive();
    io?.to(`journey:${journeyToken}`).emit('journey:update', { status });
  },
  /** To the receiving facility: a patient was referred to you ("Expected referrals today"). */
  referralNew(toHospitalId: string, referralId: string) {
    io?.to(`hospital:${toHospitalId}`).emit('referral:new', { referralId });
  },
  /** To the sending facility: the patient you referred has arrived. */
  referralArrived(fromHospitalId: string, referralId: string) {
    io?.to(`hospital:${fromHospitalId}`).emit('referral:arrived', { referralId });
  },
  /** A self check-in moved on: reception's desk and the patient's own phone. */
  checkInUpdated(hospitalId: string, token: string) {
    io?.to([`hospital:${hospitalId}`, `checkin:${token}`]).emit('checkin:update', {});
  },
  /** A new alert for someone at this facility: every staff screen refetches its own alerts. */
  notificationNew(hospitalId: string, id: string) {
    io?.to(`hospital:${hospitalId}`).emit('notification:new', { id });
  },
  smsChanged(hospitalId: string) {
    io?.to(`hospital:${hospitalId}`).emit('sms:changed', {});
  },
  configChanged(hospitalId: string) {
    invalidateLive();
    io?.to([`hospital:${hospitalId}`, `tv:${hospitalId}`]).emit('config:changed', {});
  },
  /** After /dev/reset: every client refetches everything. */
  reset() {
    invalidateLive();
    io?.emit('demo:reset', {});
  },
};
