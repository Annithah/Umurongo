// Quick messages between staff: a fixed list, never free text. Staff screens are in English.
export const STAFF_MESSAGES = ['CALL_AGAIN', 'ON_THE_WAY', 'ROOM_PAUSE', 'COME_TO_RECEPTION'] as const;
export type StaffMessageKind = (typeof STAFF_MESSAGES)[number];

/** What each message needs: a patient's visit number, the sender's room, or nothing. */
export const STAFF_MESSAGE_NEEDS: Record<StaffMessageKind, 'NUMBER' | 'ROOM' | null> = {
  CALL_AGAIN: 'NUMBER',
  ON_THE_WAY: 'NUMBER',
  ROOM_PAUSE: 'ROOM',
  COME_TO_RECEPTION: null,
};

export function staffMessageText(kind: StaffMessageKind, v: { number?: number | null; room?: string | null } = {}): string {
  switch (kind) {
    case 'CALL_AGAIN':
      return `Please call ${v.number ?? '...'} again`;
    case 'ON_THE_WAY':
      return `Patient ${v.number ?? '...'} is on the way`;
    case 'ROOM_PAUSE':
      return `${v.room ?? 'My room'} needs a short pause`;
    case 'COME_TO_RECEPTION':
      return 'Please come to reception';
  }
}
