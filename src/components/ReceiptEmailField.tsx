import { RECEIPT_EMAIL_MAX_LENGTH } from '@/lib/payments/receipt';

export default function ReceiptEmailField({
  value,
  onChange,
}: {
  value: string;
  onChange: (email: string) => void;
}) {
  return (
    <label className="block my-3 text-sm text-muted">
      Email для чека
      <input
        type="email"
        autoComplete="email"
        autoCapitalize="none"
        spellCheck={false}
        maxLength={RECEIPT_EMAIL_MAX_LENGTH}
        required
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder="name@example.com"
        className="mt-1 block w-full rounded-xl border border-white/10 bg-night px-3 py-2.5 text-base text-white"
      />
    </label>
  );
}
