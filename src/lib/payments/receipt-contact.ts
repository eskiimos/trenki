import { calculateAge } from '@/lib/age-utils';
import { prisma } from '@/lib/prisma';
import { parseReceiptEmail } from '@/lib/payments/receipt';

export type ReceiptEmailMode = 'disabled' | 'account' | 'manual';

type Payer = { id: string; email: string | null };

export async function receiptContact(payer: Payer, enabled: boolean, payingForChild: boolean) {
  if (!enabled) return { mode: 'disabled', email: null } as const;

  const registeredEmail = parseReceiptEmail(payer.email);
  if (registeredEmail) {
    // Здесь уже вошёл плательщик и подтвердили, что ребёнок привязан к нему.
    if (payingForChild) return { mode: 'account', email: registeredEmail } as const;

    const profile = await prisma.profile.findUnique({
      where: { userId: payer.id },
      select: { birthDate: true },
    });
    if (profile?.birthDate && calculateAge(profile.birthDate) >= 18) {
      return { mode: 'account', email: registeredEmail } as const;
    }
  }

  return { mode: 'manual', email: null } as const;
}
