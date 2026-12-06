import { describe, expect, test } from 'vitest';
import { WORKFLOW_PULL_MERGE_REF, WORKFLOW_REF_PATTERN } from './consumer_trailer_ci.mts';

const PREFIX = 'zheref/watchman/.github/workflows/forbidden-commit-trailers.yml@';

describe('WORKFLOW_PULL_MERGE_REF', () => {
  test('accepts exactly refs/pull/<digits>/merge', () => {
    expect(WORKFLOW_PULL_MERGE_REF.test('refs/pull/22/merge')).toBe(true);
    expect(WORKFLOW_PULL_MERGE_REF.test('refs/pull/0/merge')).toBe(true);
  });

  test('rejects variants that are broader or malformed', () => {
    expect(WORKFLOW_PULL_MERGE_REF.test('refs/pull/abc/merge')).toBe(false);
    expect(WORKFLOW_PULL_MERGE_REF.test('refs/pull/1/head')).toBe(false);
    expect(WORKFLOW_PULL_MERGE_REF.test('refs/pull/1/merge/x')).toBe(false);
    expect(WORKFLOW_PULL_MERGE_REF.test('refs/pull/1/merge/')).toBe(false);
    expect(WORKFLOW_PULL_MERGE_REF.test('refs/heads/main')).toBe(false);
    expect(WORKFLOW_PULL_MERGE_REF.test('xrefs/pull/1/merge')).toBe(false);
  });
});

describe('WORKFLOW_REF_PATTERN', () => {
  test('keeps the existing refs/heads/* behaviour', () => {
    expect(WORKFLOW_REF_PATTERN.test(`${PREFIX}refs/heads/main`)).toBe(true);
    expect(WORKFLOW_REF_PATTERN.test(`${PREFIX}refs/heads/ci/wm-pull-request-triggers`)).toBe(true);
  });

  test('accepts a pull_request merge ref', () => {
    expect(WORKFLOW_REF_PATTERN.test(`${PREFIX}refs/pull/22/merge`)).toBe(true);
  });

  test('rejects variants of the merge ref and other suffixes', () => {
    expect(WORKFLOW_REF_PATTERN.test(`${PREFIX}refs/pull/abc/merge`)).toBe(false);
    expect(WORKFLOW_REF_PATTERN.test(`${PREFIX}refs/pull/1/head`)).toBe(false);
    expect(WORKFLOW_REF_PATTERN.test(`${PREFIX}refs/pull/1/merge/x`)).toBe(false);
    expect(WORKFLOW_REF_PATTERN.test(`${PREFIX}refs/pull/1/merge/`)).toBe(false);
    expect(WORKFLOW_REF_PATTERN.test(`${PREFIX}refs/tags/v1`)).toBe(false);
    expect(
      WORKFLOW_REF_PATTERN.test('zheref/watchman/.github/workflows/other.yml@refs/pull/22/merge'),
    ).toBe(false);
  });
});
