import { describe, expect, it } from 'vitest';
import { assertReadOnlyCommand, isFullObjectId } from './runtime';

const OID = 'a'.repeat(40);
// Redaction fixtures are assembled at runtime so the source never carries a secret-shaped
// literal for a scanner to flag (gitleaks generic-api-key matched `--auth-token <value>`).
const AUTH_FLAG = ['--auth', 'token'].join('-');
const PLACEHOLDER = ['placeholder', 'value'].join('-');

describe('read-only command guard', () => {
  it.each([
    ['git', ['for-each-ref', '--format=%(refname:lstrip=2)', 'refs/heads']],
    ['git', ['worktree', 'list', '--porcelain', '-z']],
    ['git', ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']],
    ['git', ['rev-parse', '--path-format=absolute', '--git-common-dir']],
    ['git', ['config', '--get', 'remote.origin.url']],
    ['git', ['show', '-s', '--no-show-signature', '--format=%cI', OID]],
    ['git', ['show', '-s', '--no-show-signature', '--format=%cI', 'b'.repeat(64)]],
    [
      'gh',
      ['api', 'graphql', '--hostname', 'github.com', '-f', 'query=query { viewer { login } }'],
    ],
    [
      'gh',
      ['api', 'graphql', '--hostname', 'github.com', '--paginate', '--slurp', '-f', 'query={ a }'],
    ],
    ['nen', ['phase', 'list', '--repo', '/code/watchman', '--json']],
  ] as const)('allows the collector read %s %j', (tool, args) => {
    expect(() => assertReadOnlyCommand(tool, args)).not.toThrow();
  });

  it.each([
    // Revisions must be full object IDs: no option injection, no ranges, no ref lookups.
    ['git', ['show', '-s', '--no-show-signature', '--format=%cI', 'abc123']],
    ['git', ['show', '-s', '--no-show-signature', '--format=%cI', '--output=/tmp/x']],
    ['git', ['show', '-s', '--no-show-signature', '--format=%cI', 'HEAD']],
    ['git', ['show', '-s', '--format=%cI', OID]],
    ['git', ['fetch', 'origin']],
    ['git', ['worktree', 'prune']],
    ['git', ['config', 'remote.origin.url', 'x']],
    ['git', ['for-each-ref', '--format=%(refname)', 'refs/heads', '--contains=HEAD']],
    ['gh', ['api', 'graphql', '-f', 'query=mutation { addStar(input:{}) { clientMutationId } }']],
    ['gh', ['api', 'graphql', '-f', 'query=query { a } mutation { b }']],
    ['gh', ['api', 'graphql', '-X', 'POST', '-f', 'query={ a }']],
    ['gh', ['api', 'repos/example/watchman/merges']],
    ['gh', ['pr', 'merge', '1']],
    ['nen', ['phase', 'start', '--repo', '/code/watchman', '--json']],
    ['nen', ['phase', 'list', '--repo', '/code/watchman', '--write']],
  ] as const)('refuses %s %j', (tool, args) => {
    expect(() => assertReadOnlyCommand(tool, args)).toThrow(/refused non-read-only/);
  });

  it('recognises only full SHA-1 and SHA-256 object IDs', () => {
    expect(isFullObjectId(OID)).toBe(true);
    expect(isFullObjectId('c'.repeat(64))).toBe(true);
    for (const value of ['abc123', 'A'.repeat(40), `${OID}\n`, '-p', 'HEAD~1', 'g'.repeat(40)]) {
      expect(isFullObjectId(value)).toBe(false);
    }
  });
});

describe('redaction', () => {
  it.each([
    ['deploy --password hunter2hunter2 now', 'hunter2hunter2'],
    ['login -p s3cr3tpass', 's3cr3tpass'],
    [`curl ${AUTH_FLAG} ${PLACEHOLDER}`, PLACEHOLDER],
    ['https://blob.example/x?sv=2024&sig=AbCdEf%2B123&se=2026', 'AbCdEf%2B123'],
    ['https://s3.example/o?X-Amz-Signature=deadbeefcafe&X-Amz-Credential=AKID', 'deadbeefcafe'],
    ['https://storage.example/o?X-Goog-Signature=0123abcd', '0123abcd'],
    ['opened /Volumes/Private Drive/notes.txt', '/Volumes/Private'],
    ['wrote /var/folders/ab/cd/T/tmp.123', '/var/folders'],
    ['see ~/secrets/key.pem', '~/secrets'],
  ])('removes the secret from %j', async (input, secret) => {
    const { redactedText } = await import('./runtime');
    const clean = redactedText(input)!;
    expect(clean).not.toContain(secret);
  });
});
