import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseReceiptEmail } from '@/lib/payments/receipt';

const findProfile = vi.hoisted(() => vi.fn());
vi.mock('@/lib/prisma', () => ({ prisma: { profile: { findUnique: findProfile } } }));
import { receiptContact } from '@/lib/payments/receipt-contact';

const payer = { id: 'payer', email: 'account@example.com' };

afterEach(() => {
  vi.useRealTimers();
  findProfile.mockReset();
});

describe('receipt email', () => {
  it('switches to the account email on the eighteenth birthday', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T12:00:00Z'));
    findProfile.mockResolvedValueOnce({ birthDate: new Date(2008, 11, 8) })
      .mockResolvedValueOnce({ birthDate: new Date(2008, 11, 7) });
    expect(await receiptContact(payer, true, false)).toEqual({ mode: 'manual', email: null });
    expect(await receiptContact(payer, true, false)).toEqual({ mode: 'account', email: payer.email });
  });

  it('asks for an email when age is unknown and uses the signed-in parent when paying for a linked child', async () => {
    findProfile.mockResolvedValue(null);
    expect(await receiptContact(payer, true, false)).toEqual({ mode: 'manual', email: null });
    expect(await receiptContact(payer, true, true)).toEqual({ mode: 'account', email: payer.email });
    expect(await receiptContact(payer, false, false)).toEqual({ mode: 'disabled', email: null });
  });

  it('trims valid input and rejects addresses exceeding the bank limit', () => {
    expect(parseReceiptEmail(' helper@example.com ')).toBe('helper@example.com');
    expect(parseReceiptEmail('not an email')).toBeNull();
    expect(parseReceiptEmail(`${'x'.repeat(60)}@example.com`)).toBeNull();
  });
});
