import type { Metadata } from 'next';
import LoginForm from '@/components/LoginForm';
import { authCaptchaMode } from '@/lib/auth/captcha';
import { loginInitialMode } from '@/lib/auth/login-mode';

export const metadata: Metadata = { title: 'Sign in' };

export default async function LoginPage(
  props: { searchParams: Promise<{ return_to?: string; error?: string; mode?: string | string[] }> }
) {
  const searchParams = await props.searchParams;
  return (
    <main style={{ minHeight: 'var(--page-min-h)', padding: '24px 16px', maxWidth: 400, margin: '0 auto', boxSizing: 'border-box' }}>
      <LoginForm returnTo={searchParams.return_to} initialError={searchParams.error} initialMode={loginInitialMode(searchParams.mode)}
        botCheck={authCaptchaMode() === 'supabase'} />
    </main>
  );
}
