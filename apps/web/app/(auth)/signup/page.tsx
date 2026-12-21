'use client';
import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { GST_STATES } from '@inv/shared';
import { api, ApiError } from '@/lib/api';
import { Button, Card, Field, Input, Select } from '@/components/ui';

export default function SignupPage() {
  const router = useRouter();
  const [form, setForm] = useState({ businessName: '', email: '', password: '', stateCode: '27' });
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    setForm((f) => ({ ...f, [k]: e.target.value }));

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    setError(null);
    setFieldErrors({});
    try {
      await api('/auth/signup', { body: form });
      router.replace('/app/invoices/new?welcome=1');
    } catch (err) {
      if (err instanceof ApiError && err.details) {
        const fe: Record<string, string> = {};
        for (const d of err.details as Array<{ path: string; message: string }>) fe[d.path] = d.message;
        setFieldErrors(fe);
      }
      setError(err instanceof Error ? err.message : 'Could not sign up');
      setLoading(false);
    }
  }

  return (
    <Card className="p-6">
      <h1 className="text-xl font-semibold">Create your account</h1>
      <p className="mt-1 text-sm text-zinc-500">Takes 20 seconds. No card needed.</p>
      <form onSubmit={submit} className="mt-6 space-y-4" noValidate>
        <Field label="Business name" htmlFor="businessName" error={fieldErrors.businessName}>
          <Input id="businessName" autoComplete="organization" required value={form.businessName} onChange={set('businessName')} autoFocus />
        </Field>
        <Field label="State" htmlFor="stateCode" hint="Decides CGST/SGST vs IGST on your invoices">
          <Select id="stateCode" value={form.stateCode} onChange={set('stateCode')}>
            {GST_STATES.map((s) => (
              <option key={s.code} value={s.code}>
                {s.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Email" htmlFor="email" error={fieldErrors.email}>
          <Input id="email" type="email" autoComplete="email" inputMode="email" required value={form.email} onChange={set('email')} />
        </Field>
        <Field label="Password" htmlFor="password" error={fieldErrors.password} hint="At least 8 characters">
          <Input id="password" type="password" autoComplete="new-password" required minLength={8} value={form.password} onChange={set('password')} />
        </Field>
        {error && !Object.keys(fieldErrors).length && (
          <p role="alert" className="text-sm text-red-600">
            {error}
          </p>
        )}
        <Button type="submit" size="lg" className="w-full" loading={loading}>
          Create account
        </Button>
      </form>
      <p className="mt-6 text-center text-sm text-zinc-500">
        Already have an account?{' '}
        <Link href="/login" className="font-medium text-brand-600 hover:underline">
          Log in
        </Link>
      </p>
    </Card>
  );
}
