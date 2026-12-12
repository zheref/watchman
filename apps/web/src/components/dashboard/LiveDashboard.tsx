'use client';

import { chakra } from '@chakra-ui/react';
import { useMemo, useState, type ReactNode } from 'react';
import { EffortFeedStatus } from '@/components/efforts/EffortFeedStatus';
import {
  Provenance,
  Tile,
  TileList,
  type ProvenanceStamp,
  type TileProps,
} from '@/components/metro';
import type { Effort } from '@/lib/efforts';
import {
  ATTENTION_RULES,
  effortDashboard,
  effortHref,
  localTime,
  type AttentionRule,
} from '@/lib/live-efforts';
import { useLiveEfforts } from '@/lib/use-live-efforts';
import type { DashboardView } from './DashboardShell';
import {
  BackToStart,
  DetailSection,
  NoDataBlock,
  ScrollingTable,
  Text,
  TextLink,
  type Column,
  type Row,
} from './parts';
import { TileBoard, type BoardTile } from './TileBoard';

type Model = ReturnType<typeof effortDashboard>;
type LiveView = Exclude<DashboardView, 'efforts'>;
type Reading = { text: string; stamp: ProvenanceStamp } | null;

export type DashboardReadings = Partial<Record<'spend' | 'metrics', Reading>>;

const liveMissing = 'Live effort sources have not completed a usable collection.';
const privateMissing = 'Local session activity is available on privileged connections.';
const sessionMissing = 'The local session source has not completed a usable collection.';
const attentionLabels = new Map(ATTENTION_RULES.map(({ id, label }) => [id, label]));
const reasons = (rules: AttentionRule[]) =>
  rules.map((rule) => attentionLabels.get(rule)).join(' · ');
const statusLabel = (status: Effort['status']) => status.replaceAll('-', ' ');

function EffortLink({ effort }: { effort: Effort }) {
  return <TextLink href={effortHref(effort.id)}>{effort.title}</TextLink>;
}

function CollectedTime({ value }: { value: string }) {
  const time = localTime(value);
  return (
    <time dateTime={value} title={time.absolute}>
      {time.relative} · {time.absolute}
    </time>
  );
}

const PAGE_SIZE = 40;

function EffortTable<T>({
  caption,
  columns,
  items,
  row,
}: {
  caption: string;
  columns: Column[];
  items: T[];
  row: (item: T) => Row;
}) {
  const [limit, setLimit] = useState(PAGE_SIZE);
  return (
    <>
      <ScrollingTable caption={caption} columns={columns} rows={items.slice(0, limit).map(row)} />
      {items.length > PAGE_SIZE && (
        <Text textStyle="metro.caption" color="fg.muted" my="2" role="status">
          Showing {Math.min(limit, items.length)} of {items.length}
        </Text>
      )}
      {items.length > limit && (
        <chakra.button
          type="button"
          cursor="default"
          minHeight="11"
          px="3"
          borderWidth="1px"
          borderColor="border"
          _focusVisible={{ outline: '3px solid', outlineColor: 'focusRing' }}
          onClick={() => setLimit(limit + PAGE_SIZE)}
        >
          Show more
        </chakra.button>
      )}
    </>
  );
}

function reported(value: number, complete: boolean): number | string {
  return value > 0 || complete ? value : 'No data';
}

function ReadingFooter({ reading, label }: { reading?: Reading; label: string }) {
  return reading ? (
    <>
      {reading.text}
      <br />
      <Provenance {...reading.stamp} />
    </>
  ) : (
    <>{label} · No data</>
  );
}

function countProps(
  value: number | undefined,
  complete: boolean | undefined,
  caption: string,
  reason = liveMissing,
): Pick<TileProps, 'value' | 'caption' | 'badge' | 'noData'> {
  if (value === undefined || (value === 0 && !complete)) return { noData: { reason } };
  return { value, caption, badge: complete ? undefined : 'partial' };
}

function startTiles(model: Model | null, readings: DashboardReadings): BoardTile[] {
  return [
    {
      id: 'attention',
      title: 'Attention',
      node: (
        <Tile
          title="Attention"
          titleHref="/attention"
          titleHrefHint="details"
          size="large"
          accent="cobalt"
          {...countProps(model?.attention.length, model?.complete, 'efforts need attention')}
        >
          <TileList
            items={
              model?.attention.slice(0, 5).map(({ effort, rules }) => ({
                key: effort.id,
                label: effort.title,
                href: effortHref(effort.id),
                meta: `${effort.repository} · ${reasons(rules)}`,
              })) ?? []
            }
          />
        </Tile>
      ),
    },
    {
      id: 'flow',
      title: 'Flow',
      node: (
        <Tile
          title="Flow"
          titleHref="/flow"
          titleHrefHint="details"
          size="wide"
          accent="emerald"
          index={1}
          {...countProps(model?.active.length, model?.complete, 'active efforts')}
        >
          {model && (model.complete || model.deliveredThisWeek > 0) && (
            <Text textStyle="metro.caption">
              {model.deliveredThisWeek} delivered in the last 7 days
            </Text>
          )}
          <TileList
            items={
              model?.projects.slice(0, 3).map(([project, count]) => ({
                key: project,
                label: project,
                meta: `${count} active`,
              })) ?? []
            }
          />
        </Tile>
      ),
    },
    {
      id: 'spend',
      title: 'Spend',
      node: (
        <Tile
          title="Spend"
          titleHref="/spend"
          titleHrefHint="details"
          size="wide"
          accent="crimson"
          index={2}
          {...countProps(
            model?.canViewPrivate ? model.sessionCount : undefined,
            model?.sessionsComplete,
            'observed local sessions',
            model ? (model.canViewPrivate ? sessionMissing : privateMissing) : liveMissing,
          )}
          footer={<ReadingFooter reading={readings.spend} label="Cost snapshot" />}
        />
      ),
    },
    {
      id: 'metrics',
      title: 'Metrics',
      node: (
        <Tile
          title="Metrics"
          titleHref="/metrics"
          titleHrefHint="details"
          size="wide"
          accent="violet"
          index={3}
          {...countProps(model?.efforts.length, model?.complete, 'tracked efforts')}
          footer={<ReadingFooter reading={readings.metrics} label="Quality snapshot" />}
        >
          {model && model.efforts.length > 0 && (
            <Text textStyle="metro.caption">
              {model.active.length} active · {model.delivered} delivered in the current collection
            </Text>
          )}
        </Tile>
      ),
    },
  ];
}

function Attention({ model }: { model: Model }) {
  return (
    <DetailSection id="live-attention" title="efforts that need attention">
      {model.attention.length === 0 ? (
        model.complete ? (
          <Text>No efforts need attention.</Text>
        ) : (
          <NoDataBlock reason={liveMissing} />
        )
      ) : (
        <EffortTable
          caption="Efforts that need attention"
          columns={[
            { header: 'Effort' },
            { header: 'Project' },
            { header: 'Reason' },
            { header: 'Updated' },
          ]}
          items={model.attention}
          row={({ effort, rules }) => ({
            key: effort.id,
            cells: [
              <EffortLink key="effort" effort={effort} />,
              effort.repository,
              reasons(rules),
              <CollectedTime key="updated" value={effort.updatedAt} />,
            ],
          })}
        />
      )}
    </DetailSection>
  );
}

function Flow({ model }: { model: Model }) {
  return (
    <>
      <DetailSection id="live-flow" title="active efforts">
        <Text textStyle="metro.caption" mb="3">
          Delivered in the last 7 days · {reported(model.deliveredThisWeek, model.complete)}
        </Text>
        {model.active.length === 0 ? (
          model.complete ? (
            <Text>No active efforts.</Text>
          ) : (
            <NoDataBlock reason={liveMissing} />
          )
        ) : (
          <EffortTable
            caption="Active efforts"
            columns={[
              { header: 'Effort' },
              { header: 'Project' },
              { header: 'Status' },
              { header: 'Updated' },
            ]}
            items={model.active}
            row={(effort) => ({
              key: effort.id,
              cells: [
                <EffortLink key="effort" effort={effort} />,
                effort.repository,
                effort.stale ? `${statusLabel(effort.status)} · stale` : statusLabel(effort.status),
                <CollectedTime key="updated" value={effort.updatedAt} />,
              ],
            })}
          />
        )}
      </DetailSection>
      {model.projects.length > 0 && (
        <DetailSection id="live-projects" title="active by project">
          <EffortTable
            caption="Active efforts per project"
            columns={[{ header: 'Project' }, { header: 'Active', numeric: true }]}
            items={model.projects}
            row={([project, count]) => ({ key: project, cells: [project, count] })}
          />
        </DetailSection>
      )}
    </>
  );
}

function Spend({ model, measurement }: { model: Model | null; measurement?: ReactNode }) {
  return (
    <>
      <DetailSection id="live-sessions" title="local session activity">
        {!model || !model.canViewPrivate ? (
          <NoDataBlock reason={model ? privateMissing : liveMissing} />
        ) : model.sessionGroups.length === 0 ? (
          model.sessionsComplete ? (
            <Text>No local sessions in the current collection.</Text>
          ) : (
            <NoDataBlock reason={sessionMissing} />
          )
        ) : (
          <EffortTable
            caption="Local session activity"
            columns={[
              { header: 'Effort' },
              { header: 'Project' },
              { header: 'Sessions', numeric: true },
              { header: 'Latest activity' },
            ]}
            items={model.sessionGroups}
            row={({ effort, sessions, latest }) => ({
              key: effort.id,
              cells: [
                <EffortLink key="effort" effort={effort} />,
                effort.repository,
                sessions.length,
                <CollectedTime key="latest" value={latest.updatedAt} />,
              ],
            })}
          />
        )}
      </DetailSection>
      <DetailSection id="cost-snapshot" title="cost and quota snapshot">
        {measurement ?? <NoDataBlock reason="No measured cost or quota snapshot is available." />}
      </DetailSection>
    </>
  );
}

function Metrics({ model, measurement }: { model: Model | null; measurement?: ReactNode }) {
  return (
    <>
      <DetailSection id="live-metrics" title="operational metrics">
        {!model || (!model.complete && model.efforts.length === 0) ? (
          <NoDataBlock reason={liveMissing} />
        ) : (
          <ScrollingTable
            caption="Operational metrics"
            columns={[{ header: 'Metric' }, { header: 'Efforts', numeric: true }]}
            rows={[
              { key: 'tracked', cells: ['Tracked efforts', model.efforts.length] },
              {
                key: 'active',
                cells: ['Active efforts', reported(model.active.length, model.complete)],
              },
              {
                key: 'stale',
                cells: [
                  'Stale active efforts',
                  reported(model.active.filter(({ stale }) => stale).length, model.complete),
                ],
              },
              {
                key: 'delivered',
                cells: [
                  'Delivered in the current collection',
                  reported(model.delivered, model.complete),
                ],
              },
            ]}
          />
        )}
      </DetailSection>
      <DetailSection id="quality-snapshot" title="quality snapshot">
        {measurement ?? <NoDataBlock reason="No measured quality snapshot is available." />}
      </DetailSection>
    </>
  );
}

export function LiveDashboard({
  view,
  demo,
  measurement,
  readings = {},
}: {
  view: LiveView;
  demo?: ReactNode;
  measurement?: ReactNode;
  readings?: DashboardReadings;
}) {
  const feed = useLiveEfforts();
  const model = useMemo(() => feed.snapshot && effortDashboard(feed.snapshot), [feed.snapshot]);
  if (demo && (feed.access === 'unavailable' || (feed.access === 'checking' && !feed.error))) {
    return demo;
  }

  return (
    <>
      <EffortFeedStatus feed={feed} />
      {view !== 'start' && <BackToStart />}
      {view === 'start' && <TileBoard tiles={startTiles(model, readings)} />}
      {view === 'spend' && <Spend model={model} measurement={measurement} />}
      {view === 'metrics' && <Metrics model={model} measurement={measurement} />}
      {view === 'attention' &&
        (model ? <Attention model={model} /> : <NoDataBlock reason={liveMissing} />)}
      {view === 'flow' && (model ? <Flow model={model} /> : <NoDataBlock reason={liveMissing} />)}
    </>
  );
}
