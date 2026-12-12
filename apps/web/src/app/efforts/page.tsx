import type { Metadata } from 'next';
import { DashboardShell } from '@/components/dashboard/DashboardShell';
import { EffortBoard } from '@/components/efforts/EffortBoard';

export const metadata: Metadata = {
  title: 'Efforts · Almighty',
  description: 'Track and manage live efforts across projects.',
};

export default async function EffortsPage({
  searchParams,
}: {
  searchParams: Promise<{ effort?: string | string[] }>;
}) {
  const { effort } = await searchParams;
  return (
    <DashboardShell view="efforts">
      <EffortBoard
        key={typeof effort === 'string' ? effort : undefined}
        effortId={typeof effort === 'string' ? effort : undefined}
      />
    </DashboardShell>
  );
}
