import type { ReactNode } from 'react';
import { getDashboardData } from '@/server/dashboard';
import { currentEffortAccess } from '@/server/controls/access';
import type { DashboardData } from '@/lib/dashboard-data';
import { metricsDetail, spendDetail } from '@/lib/details';
import { Provenance } from '@/components/metro';
import { DashboardShell, SnapshotDemo, type DashboardView } from './DashboardShell';
import { LiveDashboard, type DashboardReadings } from './LiveDashboard';
import { Text } from './parts';

type LiveView = Exclude<DashboardView, 'efforts'>;
type RenderSnapshot = (data: DashboardData) => ReactNode;

function startReadings(data: DashboardData): DashboardReadings {
  const snapshot = data.snapshot;
  const spend = spendDetail(snapshot, new Date(snapshot.generated_at), {
    utcOffsetMinutes: snapshot.utc_offset_minutes,
  });
  const metrics = metricsDetail(snapshot);
  const cost = spend.state === 'value' ? spend.summary.total : null;
  const reportingProjects =
    metrics.state === 'value' ? metrics.projects.filter(({ reported }) => reported > 0).length : 0;
  return {
    spend:
      spend.state === 'value' && cost
        ? {
            text: `${cost.usd} · ${spend.summary.month} cost snapshot${cost.partial ? ' (partial)' : ''}`,
            stamp: cost.stamp,
          }
        : null,
    metrics:
      metrics.state === 'value' && reportingProjects > 0
        ? {
            text: `Quality snapshot · ${reportingProjects} ${reportingProjects === 1 ? 'project' : 'projects'} reporting`,
            stamp: metrics.stamp,
          }
        : null,
  };
}

export async function dashboardRoute(
  view: LiveView,
  renderDemo: RenderSnapshot,
  renderMeasurement?: RenderSnapshot,
) {
  const data = await getDashboardData();
  const { authenticated } = currentEffortAccess();
  const actual = data.origin === 'file' && data.snapshot.synthetic !== true ? data : null;
  return (
    <DashboardShell view={view}>
      <LiveDashboard
        view={view}
        demo={
          !authenticated ? <SnapshotDemo data={data}>{renderDemo(data)}</SnapshotDemo> : undefined
        }
        measurement={
          actual && renderMeasurement ? (
            <>
              <Text textStyle="metro.caption">
                <Provenance source={actual.source} as_of={actual.snapshot.generated_at} />
              </Text>
              {renderMeasurement(actual)}
            </>
          ) : undefined
        }
        readings={view === 'start' && actual ? startReadings(actual) : undefined}
      />
    </DashboardShell>
  );
}
