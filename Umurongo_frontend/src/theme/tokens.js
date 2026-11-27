// Umurongo design tokens: the only place colours are defined.
// Used by tailwind.config.js (as theme values), vite.config.ts (PWA manifest) and the few
// components that need a raw colour (QR code, canvas). Components otherwise use Tailwind classes.
export const colors = {
  navy: { DEFAULT: '#25476E', dark: '#25406D' }, // headings, top bars / sidebar
  green: { DEFAULT: '#4DB282', ink: '#23784F' }, // DEFAULT: dots, bars, borders. ink: all green text, ticket numbers and fills behind white text
  mint: '#E4F5EC', // selected cards, "turn coming soon"
  sky: '#E8F1FA', // info cards, table headers
  orange: '#E8792B', // ONE main action per screen (with ink text: white on orange is only 2.9:1)
  ink: '#1D2630', // body text
  muted: '#5F6B78',
  line: '#DCE5EE', // borders
  bg: '#F4F8FC', // page background
  white: '#FFFFFF',
  // Status chips: text on background
  // DEFAULT is for dots, borders and icons; ink is for text (WCAG AA 4.5:1 on the bg and on white).
  amber: { DEFAULT: '#B9770E', bg: '#FDF1DC', ink: '#8A5A06' }, // Busy / In consultation / On break
  red: { DEFAULT: '#C9423E', bg: '#FBE9E8', ink: '#AD3733' }, // In surgery / Away / Emergency
  grey: { DEFAULT: '#7D8894', bg: '#EEF1F4', ink: '#5C6772' }, // Off duty
};
