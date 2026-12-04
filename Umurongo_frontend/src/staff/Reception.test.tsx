// Reception desk check-in: the Ready Check is tick boxes only, every item must be ticked shown or
// missing, and the form sends types and ticks only (no ID or insurance numbers).
// The API is mocked here (a unit test); the Playwright e2e drives the real API and database.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import type { DepartmentSummary, StaffMe } from '@umurongo/shared';
import { ToastProvider } from '../components/ui';

vi.mock('../lib/socket', () => ({ useLiveRefetch: () => undefined, useRooms: () => undefined, useLiveState: () => 'live' }));
vi.mock('../lib/api', async (orig) => {
  const actual = await orig<typeof import('../lib/api')>();
  return { ...actual, api: { departments: vi.fn(), incoming: vi.fn(), checkIn: vi.fn(), lookup: vi.fn() } };
});

import { api } from '../lib/api';
import Reception from './Reception';

const dept = (id: string, code: string, kind: DepartmentSummary['kind'], nameEn: string): DepartmentSummary => ({
  id, code, kind, nameEn, nameRw: nameEn, prefix: code, avgMinutes: 10, isOpen: true, opensAt: '07:00', closesAt: '19:00',
  locationEn: '', locationRw: '', waitingCount: 1, servingCount: 0, availableStaff: 1, estimateMinutes: 5, nowServing: null,
});
const me = { hospital: { id: 'h', name: 'Test Hospital' } } as StaffMe;

function renderDesk() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ToastProvider>
        <MemoryRouter>
          <Reception me={me} />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

describe('Reception desk check-in', () => {
  beforeEach(() => {
    vi.mocked(api.departments).mockResolvedValue([dept('d-opd', 'OPD', 'CONSULTATION', 'General consultation'), dept('d-tri', 'TRI', 'TRIAGE', 'Triage'), dept('d-lab', 'LAB', 'LAB', 'Laboratory')]);
    vi.mocked(api.incoming).mockResolvedValue([]);
    vi.mocked(api.checkIn).mockReset();
  });

  it('will not issue a ticket until every Ready Check item is ticked shown or missing', async () => {
    renderDesk();
    const form = await screen.findByRole('form', { name: 'Check in a patient' });
    fireEvent.change(within(form).getByLabelText('Display name'), { target: { value: 'Aline' } });
    fireEvent.click(within(form).getByRole('button', { name: /Issue visit ticket/ }));
    expect(await within(form).findByText(/Tick shown or missing for: ID shown, Insurance card shown/)).toBeInTheDocument();
    expect(api.checkIn).not.toHaveBeenCalled();
    // The lab is not a first stop; triage is chosen by default.
    expect(within(form).queryByRole('radio', { name: /Laboratory/ })).toBeNull();
    expect(within(form).getByRole('radio', { name: /Triage/ })).toHaveAttribute('aria-checked', 'true');
  });

  it('sends the pathway, insurance type and ticks only, and shows the visit number', async () => {
    vi.mocked(api.checkIn).mockResolvedValue({
      visitNumber: 21, code: 'UMR-4K7-92S', token: 't', arrivalPathway: 'REFERRED', insurance: 'RAMA', patientUrl: 'https://x/t/t', peopleAhead: 1, estimateMinutes: 5,
      readyCheck: { status: 'INCOMPLETE', missing: ['INSURANCE_CARD_SHOWN'], items: [] },
      ticket: { id: '1', number: 'TRI-002', visitNumber: 21, displayNumber: '21', departmentId: 'd-tri', departmentCode: 'TRI', displayName: 'Aline', joinedAt: '2026-12-07T08:00:00Z', phone: null } as never,
    });
    renderDesk();
    const form = await screen.findByRole('form', { name: 'Check in a patient' });
    fireEvent.click(within(form).getByRole('radio', { name: /Referred/ }));
    fireEvent.change(within(form).getByLabelText('Display name'), { target: { value: 'Aline' } });
    fireEvent.click(within(form).getByRole('radio', { name: 'RAMA / RSSB' }));
    fireEvent.click(within(within(form).getByRole('radiogroup', { name: 'ID shown' })).getByRole('radio', { name: 'Shown' }));
    fireEvent.click(within(within(form).getByRole('radiogroup', { name: 'Insurance card shown' })).getByRole('radio', { name: 'Missing' }));
    fireEvent.click(within(within(form).getByRole('radiogroup', { name: 'Referral letter' })).getByRole('radio', { name: 'Shown' }));
    fireEvent.click(within(form).getByRole('button', { name: /Issue visit ticket/ }));

    await waitFor(() => expect(api.checkIn).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.checkIn).mock.calls[0][0]).toEqual({
      departmentId: 'd-tri',
      displayName: 'Aline',
      phone: '',
      language: 'RW',
      priority: 'NORMAL',
      priorityReason: 'NONE',
      arrivalPathway: 'REFERRED',
      insurance: 'RAMA',
      readyCheck: { ID_SHOWN: 'CONFIRMED', INSURANCE_CARD_SHOWN: 'MISSING', REFERRAL_LETTER: 'CONFIRMED' },
    });
    expect(await screen.findByTestId('visit-number')).toHaveTextContent('21');
    expect(screen.getByTestId('journey-code')).toHaveTextContent('UMR-4K7-92S');
  });
});
