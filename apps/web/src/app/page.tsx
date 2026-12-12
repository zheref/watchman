import type { Metadata } from 'next';
import { dashboardRoute } from '@/components/dashboard/DashboardRoute';
import { TileBoard } from '@/components/dashboard/TileBoard';
import { homeTiles } from '@/components/dashboard/home-tiles';

export const metadata: Metadata = {
  title: 'Almighty',
  description: 'Live effort attention, flow, spend and operational metrics.',
};

export default function Home() {
  return dashboardRoute('start', ({ snapshot }) => (
    <TileBoard
      tiles={homeTiles(snapshot, new Date(snapshot.generated_at), {
        utcOffsetMinutes: snapshot.utc_offset_minutes,
      })}
    />
  ));
}
