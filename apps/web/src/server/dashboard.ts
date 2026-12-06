import 'server-only';

import { connection } from 'next/server';
import type { DashboardData } from '@/lib/dashboard-data';
import { readDashboardData } from './snapshot';

/** Wait for a live request before reading private data. Never cache the result in Next's build. */
export async function getDashboardData(): Promise<DashboardData> {
  await connection();
  return readDashboardData(process.env, new Date());
}
