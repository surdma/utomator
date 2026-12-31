import type { Metadata } from 'next';
import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import DashboardShell from '@/modules/shell';

export const metadata: Metadata = {
  title: 'Utomator | Workspace',
  robots: { index: false, follow: false },
};

export default async function WorkspacePage() {
  const host = (await headers()).get('host') || '';
  const isLoopback = /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host);
  let matchesPublicOrigin = false;
  const publicOrigin = process.env.UTOMATOR_PUBLIC_ORIGIN?.trim();
  if (publicOrigin) {
    try {
      matchesPublicOrigin = new URL(publicOrigin).host === host;
    } catch {
      matchesPublicOrigin = false;
    }
  }
  if (!isLoopback && !matchesPublicOrigin) notFound();
  return <DashboardShell initialPane="workspace" />;
}
