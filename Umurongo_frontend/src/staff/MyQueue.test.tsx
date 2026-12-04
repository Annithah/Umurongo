// Triage desk: the room suggestion with its reason, rooms whose doctor cannot take patients are
// disabled, and choosing another room needs a reason. The lab desk shows results being processed.
// The API is mocked here (a unit test); the Playwright e2e drives the real API and database.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { MyQueueView, QueueEntry, RoomChoiceView } from '@umurongo/shared';
import { ToastProvider } from '../components/ui';

vi.mock('../lib/socket', () => ({ useLiveRefetch: () => undefined, useRooms: () => undefined, useLiveState: () => 'live' }));
vi.mock('../lib/api', async (orig) => {
  const actual = await orig<typeof import('../lib/api')>();
  return { ...actual, api: { myQueue: vi.fn(), roomChoices: vi.fn(), assignRoom: vi.fn(), resultsReady: vi.fn() } };
});

import { api } from '../lib/api';
import MyQueue from './MyQueue';

const entry = (over: Partial<QueueEntry>): QueueEntry => ({
  id: 't1', number: 'TRI-002', visitNumber: 21, displayNumber: '21', status: 'IN_CONSULTATION', priority: 'NORMAL', priorityReason: 'NONE', channel: 'WALK_IN',
  displayName: 'Aline', language: 'RW', departmentId: 'd', departmentCode: 'TRI', sortKey: 1, joinedAt: '2026-12-07T08:00:00Z', calledAt: '2026-12-07T08:01:00Z',
  startedAt: '2026-12-07T08:02:00Z', staffId: 's', staffName: 'Nurse', roomName: 'Triage room', fromNumber: null, assignedRoomId: null, assignedRoomName: null, returning: false, pauseState: 'NONE', pausedAt: null, missCount: 0, ...over,
});

const view = (over: Partial<MyQueueView>): MyQueueView => ({
  me: { id: 's', fullName: 'Nurse', title: '', role: 'CLINICIAN', status: 'AVAILABLE', backAt: null, departmentId: 'd', departmentCode: 'TRI', departmentNameEn: 'Triage', roomName: 'Triage room', currentTicketNumber: null },
  departmentKind: 'TRIAGE', current: entry({}), queue: [], processing: [], todayCount: 3, graceMinutes: 10, nextStepTargets: [], otherRooms: [], referralTargets: [], ...over,
});

const choices: RoomChoiceView = {
  department: { id: 'opd', code: 'OPD', nameEn: 'General consultation' },
  departments: [{ id: 'opd', code: 'OPD', nameEn: 'General consultation', isOpen: true }],
  suggestion: { roomId: 'r8', name: 'Room 8', score: 0, waiting: 0, doctorStatus: 'AVAILABLE', reason: 'Room 8: doctor available, 0 waiting' },
  rooms: [
    { roomId: 'r3', name: 'Room 3', doctorName: 'Dr. A', doctorStatus: 'OFF_DUTY', waiting: 0, servedToday: 0, assignable: false, reason: 'Room 3: no doctor available, 0 waiting' },
    { roomId: 'r6', name: 'Room 6', doctorName: 'Dr. B', doctorStatus: 'IN_CONSULTATION', waiting: 1, servedToday: 4, assignable: true, reason: 'Room 6: doctor in consultation, 1 waiting' },
    { roomId: 'r8', name: 'Room 8', doctorName: 'Dr. C', doctorStatus: 'AVAILABLE', waiting: 0, servedToday: 0, assignable: true, reason: 'Room 8: doctor available, 0 waiting' },
  ],
};

function renderDesk() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MyQueue />
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe('Triage desk', () => {
  beforeEach(() => {
    vi.mocked(api.myQueue).mockResolvedValue(view({}));
    vi.mocked(api.roomChoices).mockResolvedValue(choices);
    vi.mocked(api.assignRoom).mockReset();
  });

  it('shows the suggestion with its reason and disables rooms whose doctor cannot take patients', async () => {
    renderDesk();
    expect(await screen.findByTestId('room-suggestion')).toHaveTextContent('Suggested: Room 8: doctor available, 0 waiting');
    const rooms = screen.getByRole('radiogroup', { name: 'Room' });
    expect(within(rooms).getByRole('radio', { name: /Room 3/ })).toBeDisabled();
    expect(within(rooms).getByRole('radio', { name: /Room 8/ })).toHaveAttribute('aria-checked', 'true');
    // The next patient waits until this one has a room.
    expect(screen.getByRole('button', { name: /Call next/ })).toBeDisabled();
  });

  it('sends the suggestion without a reason, and asks for a reason before another room', async () => {
    vi.mocked(api.assignRoom).mockResolvedValue({ ...view({ current: null }), assigned: entry({ assignedRoomName: 'Room 6' }) });
    renderDesk();
    await screen.findByTestId('room-suggestion');
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Room' })).getByRole('radio', { name: /Room 6/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Send to Room 6' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Please give a reason');
    expect(api.assignRoom).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText(/Why Room 6 instead of the suggestion/), { target: { value: 'Seen by Dr. B last week' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send to Room 6' }));
    await waitFor(() => expect(api.assignRoom).toHaveBeenCalledWith('opd', 'r6', 'Seen by Dr. B last week'));
  });
});

describe('Lab desk', () => {
  it('lists results being processed with a "Results ready" button (status only)', async () => {
    vi.mocked(api.myQueue).mockResolvedValue(
      view({ departmentKind: 'LAB', current: null, processing: [entry({ id: 'lab1', number: 'LAB-005', status: 'RESULTS_PROCESSING', departmentCode: 'LAB' })] }),
    );
    vi.mocked(api.resultsReady).mockResolvedValue({ ...view({ departmentKind: 'LAB', current: null }), returning: entry({ assignedRoomName: 'Room 8', returning: true }) });
    renderDesk();
    const row = await screen.findByTestId('processing-row');
    expect(row).toHaveTextContent('21');
    expect(row).toHaveTextContent('LAB-005');
    fireEvent.click(within(row).getByRole('button', { name: /Results ready/ }));
    await waitFor(() => expect(api.resultsReady).toHaveBeenCalledWith('lab1'));
  });
});
