import type { Language } from './types';

/**
 * Room names for patients (phone, SMS, USSD, TV). English: the name staff use. Kinyarwanda: the
 * facility's own Kinyarwanda name, else "Room 8" becomes "Icyumba 8".
 */
export function roomLabel(room: { name: string; nameRw?: string | null }, language: Language): string {
  if (language === 'EN') return room.name;
  if (room.nameRw) return room.nameRw;
  const m = /^room\s+(\w+)$/i.exec(room.name.trim());
  return m ? `Icyumba ${m[1]}` : room.name;
}
