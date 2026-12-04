import { describe, expect, it } from 'vitest';
import {
  assignRoom,
  displayNumber,
  labStateOf,
  labTransition,
  lineOf,
  needsOverrideReason,
  pickNextForRoom,
  roomCallOrder,
  placeReturning,
  aheadOfReturning,
  rankRooms,
  roomNumberOf,
  roomReason,
  type RoomLoad,
  type RoomQueueTicket,
} from './visit';
import { buildJourney, journeyGroup } from './journey';

const NOW = new Date('2026-12-07T08:00:00Z'); // fixed clock

const room = (name: string, doctorStatus: RoomLoad['doctorStatus'], waiting: number, servedToday = 0): RoomLoad => ({
  roomId: name.toLowerCase().replace(' ', '-'),
  name,
  doctorStatus,
  waiting,
  servedToday,
});

describe('visit number', () => {
  it('shows the visit number to patients, and the department number on older tickets', () => {
    expect(displayNumber({ visitNumber: 21, number: 'OPD-024' })).toBe('21');
    expect(displayNumber({ visitNumber: null, number: 'OPD-024' })).toBe('OPD-024');
    expect(displayNumber({ number: 'LAB-003' })).toBe('LAB-003');
  });
});

describe('assignRoom', () => {
  it('suggests the room with the lowest load and says why', () => {
    const s = assignRoom([room('Room 4', 'IN_CONSULTATION', 2), room('Room 6', 'IN_CONSULTATION', 1), room('Room 8', 'AVAILABLE', 1)]);
    expect(s).toMatchObject({ name: 'Room 8', score: 1, reason: 'Room 8: doctor available, 1 waiting' });
  });

  it('counts a doctor in consultation as one more patient', () => {
    // Room 6: 1 waiting + in consultation = 2; Room 8: 2 waiting, available = 2 -> tie, fewest served, then number.
    const ranked = rankRooms([room('Room 8', 'AVAILABLE', 2, 5), room('Room 6', 'IN_CONSULTATION', 1, 3)]);
    expect(ranked.map((r) => [r.name, r.score])).toEqual([
      ['Room 6', 2],
      ['Room 8', 2],
    ]);
  });

  it('never suggests a room whose doctor is off duty, away, in surgery, on break or missing', () => {
    const rooms = [room('Room 2', 'OFF_DUTY', 0), room('Room 3', 'AWAY', 0), room('Room 5', 'IN_SURGERY', 0), room('Room 7', 'ON_BREAK', 0), room('Room 9', null, 0), room('Room 11', 'IN_CONSULTATION', 6)];
    expect(assignRoom(rooms)?.name).toBe('Room 11');
    expect(assignRoom(rooms.slice(0, 5))).toBeNull();
  });

  it('breaks ties by fewest patients served today, then by the lowest room number', () => {
    expect(assignRoom([room('Room 8', 'AVAILABLE', 0, 4), room('Room 6', 'AVAILABLE', 0, 2)])?.name).toBe('Room 6');
    expect(assignRoom([room('Room 10', 'AVAILABLE', 0, 2), room('Room 4', 'AVAILABLE', 0, 2)])?.name).toBe('Room 4');
  });

  it('reads room numbers from names and explains each room', () => {
    expect(roomNumberOf({ name: 'Room 8' })).toBe(8);
    expect(roomNumberOf({ name: 'Room 8', number: 12 })).toBe(12);
    expect(roomNumberOf({ name: 'Back office' })).toBe(Number.MAX_SAFE_INTEGER);
    expect(roomReason({ name: 'Room 4', waiting: 2, doctorStatus: 'IN_CONSULTATION' })).toBe('Room 4: doctor in consultation, 2 waiting');
  });

  it('asks for a reason only when the chosen room is not the suggestion', () => {
    expect(needsOverrideReason('room-8', 'room-8')).toBe(false);
    expect(needsOverrideReason('room-8', 'room-4')).toBe(true);
    expect(needsOverrideReason(null, 'room-4')).toBe(false);
  });
});

describe('calling with rooms', () => {
  const t = (id: string, sortKey: number, roomId: string | null, extra: Partial<RoomQueueTicket> = {}): RoomQueueTicket => ({ id, priority: 'NORMAL', status: 'CHECKED_IN', sortKey, roomId, ...extra });

  it('a doctor calls patients for their room first, then the general line, never another room', () => {
    const tickets = [t('for-6', 1, 'room-6'), t('general', 2, null), t('for-8', 3, 'room-8')];
    expect(pickNextForRoom(tickets, 'dr-8', 'room-8')?.id).toBe('for-8');
    expect(roomCallOrder(tickets, 'dr-8', 'room-8').map((x) => x.id)).toEqual(['for-8', 'general']);
    expect(pickNextForRoom(tickets, 'dr-x', null)?.id).toBe('general');
    expect(pickNextForRoom([t('for-6', 1, 'room-6')], 'dr-8', 'room-8')).toBeUndefined();
  });

  it('keeps clinical priority first: an emergency in the general line comes before a normal room patient', () => {
    const tickets = [t('normal', 1, 'room-8'), t('emergency', 5, 'room-8', { priority: 'EMERGENCY' })];
    expect(pickNextForRoom(tickets, 'dr-8', 'room-8')?.id).toBe('emergency');
    expect(pickNextForRoom([t('mine', 1, 'room-8'), t('general-emergency', 9, null, { priority: 'EMERGENCY' })], 'dr-8', 'room-8')?.id).toBe('general-emergency');
  });

  it('counts the line per room', () => {
    const tickets = [t('a', 1, 'room-8'), t('b', 2, null), t('c', 3, 'room-8'), t('d', 4, 'room-6', { status: 'CALLED' })];
    expect(lineOf(tickets, 'room-8').map((x) => x.id)).toEqual(['a', 'c']);
    expect(lineOf(tickets, null).map((x) => x.id)).toEqual(['b']);
  });
});

describe('lab results loop', () => {
  it('maps ticket statuses to lab words (status only)', () => {
    expect(['CHECKED_IN', 'CALLED', 'IN_CONSULTATION', 'RESULTS_PROCESSING', 'RESULTS_READY'].map((s) => labStateOf(s as never))).toEqual([
      'WAITING',
      'CALLED',
      'IN_SERVICE',
      'RESULTS_PROCESSING',
      'RESULTS_READY',
    ]);
    expect(labStateOf('DONE')).toBeNull();
  });

  it('allows service done only while serving, and results ready only while processing', () => {
    expect(labTransition('IN_CONSULTATION', 'SERVICE_DONE')).toBe('RESULTS_PROCESSING');
    expect(labTransition('CALLED', 'SERVICE_DONE')).toBe('RESULTS_PROCESSING');
    expect(labTransition('RESULTS_PROCESSING', 'RESULTS_READY')).toBe('RESULTS_READY');
    expect(() => labTransition('CHECKED_IN', 'SERVICE_DONE')).toThrow();
    expect(() => labTransition('IN_CONSULTATION', 'RESULTS_READY')).toThrow();
    expect(() => labTransition('RESULTS_READY', 'RESULTS_READY')).toThrow();
  });

  it('keeps the visit open while results are processed', () => {
    const steps = buildJourney(
      [
        { number: 'OPD-024', kind: 'CONSULTATION', nameEn: 'OPD', nameRw: 'OPD', status: 'REFERRED', joinedAt: '2026-12-07T07:00:00Z' },
        { number: 'LAB-004', kind: 'LAB', nameEn: 'Lab', nameRw: 'Lab', status: 'RESULTS_PROCESSING', joinedAt: '2026-12-07T07:30:00Z' },
      ],
      false,
    );
    expect(steps.find((s) => s.state === 'current')?.key).toBe('NEXT_STEPS');
  });
});

describe('returning with results', () => {
  const line = [
    { id: 'emergency', priority: 'EMERGENCY' as const, status: 'CHECKED_IN' as const, sortKey: NOW.getTime() - 5_000 },
    { id: 'new-1', priority: 'NORMAL' as const, status: 'CHECKED_IN' as const, sortKey: NOW.getTime() - 60_000 },
    { id: 'new-2', priority: 'NORMAL' as const, status: 'CHECKED_IN' as const, sortKey: NOW.getTime() - 30_000 },
  ];

  it('AFTER_CURRENT: ahead of every new patient of the same priority, never ahead of an emergency', () => {
    const sortKey = placeReturning(line, 'NORMAL', 'AFTER_CURRENT', NOW);
    expect(sortKey).toBeLessThan(NOW.getTime() - 60_000);
    expect(aheadOfReturning(line, { id: 'back', priority: 'NORMAL', status: 'CHECKED_IN', sortKey })).toBe(1);
  });

  it('END: joins the end of the line like a new patient', () => {
    const sortKey = placeReturning(line, 'NORMAL', 'END', NOW);
    expect(sortKey).toBe(NOW.getTime());
    expect(aheadOfReturning(line, { id: 'back', priority: 'NORMAL', status: 'CHECKED_IN', sortKey })).toBe(3);
  });

  it('an empty room line: first, at the current time', () => {
    expect(placeReturning([], 'NORMAL', 'AFTER_CURRENT', NOW)).toBe(NOW.getTime());
  });
});

describe('journey steps for reception and triage', () => {
  it('puts reception and triage in the first step', () => {
    expect(journeyGroup('RECEPTION')).toBe(0);
    expect(journeyGroup('TRIAGE')).toBe(0);
    expect(journeyGroup('CONSULTATION')).toBe(1);
    expect(journeyGroup('PHARMACY')).toBe(2);
  });
});
