// English strings for everything patients see: ticket page, TV, printed ticket and SMS.
// Staff screens are English only and keep their copy in the components.
// rw.ts must provide every key in this file (enforced by the Messages type).
import type { ReadyCheckItemKind, StaffStatus, TicketStatus } from '../types';
import type { InsuranceType } from '../visit';

export interface SmsVars {
  number: string;
  /** Journey code, e.g. UMR-4K7-92S. */
  code?: string;
  ahead?: number;
  wait?: string;
  room?: string;
  dept?: string;
  link?: string;
  /** Facility name (health centre or hospital). */
  hospital?: string;
  day?: string;
  time?: string;
}

export const en = {
  langName: 'English',
  tagline: 'Know your place. Know your next step.',

  sms: {
    waitMinutes: (n: number) => `about ${n} min`,
    waitNoStaff: 'no doctor available right now',
    JOURNEY_STARTED: (v: SmsVars) => `Umurongo: Your code ${v.code}. Ticket ${v.number}, ${v.ahead} ahead of you, ${v.wait}. Follow: ${v.link}`,
    REFERRED: (v: SmsVars) => `Umurongo: You are referred to ${v.hospital}, ${v.dept}. Show this code at reception: ${v.code}`,
    GET_READY: (v: SmsVars) => `Umurongo: Get ready! ${v.number}: ${v.ahead} ahead of you. Please stay near ${v.dept}.`,
    CALLED: (v: SmsVars) => `Umurongo: It is your turn! ${v.number}, please go to ${v.room} now.`,
    NEXT_STEP: (v: SmsVars) => `Umurongo: Next step: ${v.dept}, ticket ${v.number}. Where to go: ${v.link}`,
    ROOM_ASSIGNED: (v: SmsVars) => `Umurongo: ${v.number}, your doctor is in ${v.room}. ${v.ahead} ahead of you. Please wait near ${v.room}.`,
    // Status only: never what the results say.
    RESULTS_READY: (v: SmsVars) => `Umurongo: ${v.number}: your lab results are ready. Please go back to ${v.room}.`,
    WAIT_CHANGED: (v: SmsVars) => `Umurongo: ${v.number}: your waiting time has changed, ${v.wait}.`,
    FEEDBACK: (v: SmsVars) => `Umurongo: Thank you for visiting ${v.hospital}. Were you satisfied with the service? Reply 1 = yes, 2 = no.`,
    DAY_CLOSED: (v: SmsVars) => `Umurongo: ${v.dept} has closed for today and ticket ${v.number} has ended. We open again ${v.day} at ${v.time}.`,
    PAUSED: (v: SmsVars) => `Umurongo: ${v.number}: you are on a short break. Be back within ${v.ahead} min and tell us "I'm back" on your phone or at reception.`,
    RESUMED: (v: SmsVars) => `Umurongo: Welcome back! ${v.number}: ${v.ahead} ahead of you at ${v.dept}.`,
    MISSED_END: (v: SmsVars) => `Umurongo: ${v.number}: we called you but you did not come. You are now at the end of the line, ${v.ahead} ahead of you. Stay near ${v.dept}.`,
    MISSED_OUT: (v: SmsVars) => `Umurongo: ${v.number}: you missed your calls and left the line. Please go to reception to join again.`,
    FEEDBACK_THANKS: 'Umurongo: Thank you for your answer.',
  },

  days: { today: 'today', tomorrow: 'tomorrow' },

  common: {
    notFound: 'Page not found',
    home: 'Home',
    errorTitle: 'Something went wrong',
    errorText: 'Please reload the page.',
    backToStart: 'Back to start',
    haveTicket: 'Have a ticket? Scan the QR code printed on it.',
  },

  ticket: {
    yourTicket: 'Your ticket',
    peopleAhead: (n: number) => (n === 0 ? 'No one ahead of you' : n === 1 ? '1 person ahead of you' : `${n} people ahead of you`),
    ahead: 'people ahead of you',
    minutes: 'minutes',
    imGoing: "OK, I'm going",
    estimatedWait: 'Estimated wait',
    aboutMinutes: (n: number) => `About ${n} min`,
    noDoctor: 'No doctor available right now',
    staffAvailable: (available: number, onDuty: number, doctors: boolean) =>
      `${available} of ${onDuty} ${doctors ? (onDuty === 1 ? 'doctor' : 'doctors') : 'staff'} available`,
    noStaffOnDuty: 'No one is on duty right now',
    turnSoon: 'Your turn is coming soon. Please stay close.',
    status: {
      WAITING: 'You are in line',
      CHECKED_IN: 'You are in line',
      CALLED: "It's your turn!",
      IN_CONSULTATION: 'You are being seen',
      DONE: 'Your visit is complete',
      REFERRED: 'Your next step',
      NO_SHOW: 'Your ticket has ended',
      CANCELLED: 'Your ticket was cancelled',
      CLOSED: 'This service has closed for today',
      RESULTS_PROCESSING: 'Your lab results are being processed',
      RESULTS_READY: 'Your results are ready',
      PAUSED: 'You are on a short break',
      MISSED: 'You missed your calls',
    } satisfies Record<TicketStatus, string>,
    goToRoom: (room: string) => `Please go to ${room}`,
    yourRoom: (room: string) => `Your room: ${room}`,
    resultsProcessingText: 'Please wait near the lab. We will tell you when to go back to your doctor.',
    returningText: 'You go back to the same room with your results.',
    calledBy: (name: string) => `${name} is waiting for you`,
    inRoom: (room: string) => `In ${room}`,
    tapForAlerts: 'Tap to turn on sound and vibration',
    alertsOn: 'Sound and vibration are on',
    doneText: 'Thank you for coming. Get well soon.',
    referredText: 'You have a new ticket for your next step.',
    openNextTicket: 'Open my new ticket',
    noShowText: 'You were called but did not come. Please ask at reception.',
    cancelledText: 'Please ask at reception if you still need to be seen.',
    closedText: 'Please come back when the service opens again.',
    whatToBring: 'What to bring',
    journeyTitle: 'Your visit',
    journey: { RECEPTION: 'Reception', CONSULTATION: 'Consultation', NEXT_STEPS: 'Lab, cashier, pharmacy', DONE: 'Done' },
    offline: 'Showing last known position. SMS alerts are still on.',
    offlineNoSms: 'Showing last known position. Reconnecting...',
    smsOn: 'We will also send you an SMS.',
    smsOff: 'No SMS for this ticket. Keep this page open.',
    updated: (time: string) => `Updated ${time}`,
    notFoundTitle: 'Ticket not found',
    notFoundText: 'Check that the link is complete, or ask at reception.',
    loadError: 'Could not load your ticket. Check your connection.',
    retry: 'Try again',
    loading: 'Loading...',
    keepOpen: 'Keep this page open. It updates by itself.',
    yourNumber: 'Your number',
    nowServing: 'Being served now',
    lineTitle: 'The line now',
    you: 'You',
    nobodyServed: 'No one yet',
    pause: 'Leave for a short time',
    pauseText: (n: number) => `You can leave for up to ${n} minutes. When you are back you join the end of the line.`,
    pauseRequested: 'You asked to leave for a short time. Please wait for staff to confirm.',
    paused: (n: number) => `Please be back within ${n} minutes, then press "I'm back".`,
    resume: "I'm back",
    resumeRequested: 'We know you are back. Please wait for staff to confirm.',
    missedText: 'Please go to reception. They will put you back in the line.',
    missedOnce: 'We called you but you did not come. You are now at the end of the line.',
  },

  // Self check-in from the poster (/c/<facility number>).
  checkin: {
    welcome: 'Welcome',
    intro: 'Check in here to get your number. It takes one minute.',
    privacy: 'We never ask about your illness, and never for your ID or insurance number.',
    start: 'Start',
    back: 'Back',
    next: 'Continue',
    step: (n: number, of: number) => `Step ${n} of ${of}`,
    cameTitle: 'How did you come?',
    direct: 'I came by myself',
    referred: 'Another facility sent me',
    codeTitle: 'Enter your referral code',
    codeHelp: 'It is on your ticket or in the text message you received.',
    useCode: 'Check in with this code',
    noCode: 'I have no code, only a letter',
    insuranceTitle: 'Which insurance do you use?',
    insurance: { MUTUELLE: 'Mutuelle de Sante', RAMA: 'RAMA', MMI: 'MMI', PRIVATE: 'Private insurance', NONE: 'No insurance' } satisfies Record<InsuranceType, string>,
    nameTitle: 'What should we call you?',
    name: 'First name or initials',
    nameError: 'First name or initials only, e.g. Aline or J. B.',
    phone: 'Phone number (optional)',
    phoneHelp: 'We send you a text message when it is your turn.',
    phoneError: 'Rwandan mobile number, e.g. 0788 123 456',
    readyTitle: 'Do you have these with you?',
    have: 'I have it',
    haveNot: "I don't have it",
    items: { ID_SHOWN: 'ID card', INSURANCE_CARD_SHOWN: 'Insurance card', REFERRAL_LETTER: 'Referral letter' } satisfies Record<ReadyCheckItemKind, string>,
    missingTitle: 'Something is missing',
    missingText: 'You need these before you can join the line:',
    itemHelp: {
      ID_SHOWN: "Look in your bag and pockets. A child uses a parent's ID card. A photo on your phone can help at reception.",
      INSURANCE_CARD_SHOWN: 'Look in your bag, or ask the person who came with you. Reception can tell you what to do without it.',
      REFERRAL_LETTER: 'It is the paper you got where you were sent from. If you have a code instead, go back and enter it.',
    } satisfies Record<ReadyCheckItemKind, string>,
    foundIt: 'I have it now',
    askHelp: 'Ask reception for help',
    helpSent: 'Reception knows you need help. Please go to the reception desk. This page changes by itself.',
    expired: 'This check-in took too long and has ended. Please start again.',
    restart: 'Start again',
    readyDone: 'You are ready!',
    yourNumber: 'Your number',
    follow: 'Follow my place',
    another: 'Check in someone else',
    notFound: 'This facility number was not found. Please ask at reception.',
    closed: 'Check-in is closed right now. Please ask at reception.',
    codeNotFound: 'This code was not found here. Check it, or ask at reception.',
    error: 'Something went wrong. Please try again.',
  },

  // Basic phones. Every screen fits 160 characters (tested).
  ussd: {
    invalid: 'Please choose again.',
    MAIN: 'Umurongo\n1 Check in\n2 My place\n3 Leave / I am back\n4 Where do I go?\n5 Referral code\n0 Ikinyarwanda',
    FACILITY: 'Type the facility number (it is on the poster):',
    CAME: 'How did you come?\n1 By myself\n2 Another facility sent me',
    INSURANCE: 'Your insurance:\n1 Mutuelle\n2 RAMA\n3 MMI\n4 Private\n5 None',
    NAME: 'Type your first name only:',
    READY: (p: { insured: boolean; referred: boolean }) => `Do you have your ID${p.insured ? ', insurance card' : ''}${p.referred ? ', referral letter' : ''} with you?\n1 Yes\n2 No`,
    PAUSE: '1 Leave for a short time\n2 I am back',
    REFERRAL_CODE: 'Type your referral code (UMR...):',
    REFERRAL_FACILITY: 'Type the number of the facility you are at now:',
    checkedIn: (n: string, ahead: number, dept: string) => `Your number is ${n}. ${ahead} ahead of you. ${dept}. We will text you when it is your turn.`,
    needHelp: 'You need your documents to join the line. Reception knows you need help: please go to the reception desk.',
    place: (n: string, ahead: number, dept: string, wait: string) => `Number ${n}. ${dept}. ${ahead} ahead of you, ${wait}.`,
    status: (n: string, status: string, place: string) => `Number ${n}. ${status}. ${place}`,
    noVisit: 'You have no number now. Choose 1 to check in.',
    nextPlace: (dept: string, location: string) => `Please go to: ${dept}. ${location}`,
    pauseAsked: 'Please wait for staff to confirm before you leave. You keep your place until then.',
    resumeAsked: 'Welcome back! Staff will put you back in the line.',
    pauseNotPossible: 'This is not possible right now. Please ask at reception.',
    facilityNotFound: 'This facility number was not found. Look at the poster and try again.',
    codeNotFound: 'This code was not found here. Please ask at reception.',
    closed: 'Check-in is closed right now. Please ask at reception.',
    error: 'Something went wrong. Please try again.',
  },

  tv: {
    nowCalling: 'Now calling',
    live: 'Live',
    reconnecting: 'Reconnecting...',
    room: 'Room',
    lastCalls: 'Last calls',
    next: 'Next',
    waiting: (n: number) => `${n} waiting`,
    noCalls: 'No one has been called yet',
    nobodyWaiting: 'No one waiting',
    staffTitle: 'Doctors and staff',
    turnOnSound: 'Turn on sound',
    soundOn: 'Sound on',
    messages: [
      'Follow your place on your phone: scan the QR code on your ticket.',
      'Gave your phone number? We will send you an SMS when it is your turn.',
      'Waiting times are estimates. Emergencies are always seen first.',
      'Bring what you need: the list is on your ticket page.',
      'Need help? Please ask at reception.',
    ],
  },

  staffStatus: {
    AVAILABLE: 'Available',
    IN_CONSULTATION: 'In consultation',
    IN_SURGERY: 'In surgery',
    ON_BREAK: 'On break',
    AWAY: 'Away',
    OFF_DUTY: 'Off duty',
  } satisfies Record<StaffStatus, string>,

  poster: {
    title: 'Check in with your phone',
    steps: [
      'Open your phone camera and point it at this code.',
      'Answer a few short questions.',
      'Get your number, sit down, and wait to be called.',
    ],
    noInternet: 'No internet?',
    ussd: (code: string, facility: string) => `Dial ${code} then type ${facility}`,
    help: 'Need help? Ask at reception.',
  },

  print: {
    ticket: 'Ticket',
    scan: 'Scan to follow your place in line',
    tvAndSms: 'Watch the TV screen. We also send an SMS if you gave a phone number.',
    keep: 'Keep this ticket until the end of your visit.',
  },
};

export type Messages = typeof en;
