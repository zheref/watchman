import 'server-only';

import type { AlmightyAction } from '@/lib/controls';
import { ControlError } from './access';

const BODY_LIMIT = 32_768;
const ID_PATTERN = /^[^\x00-\x1f\x7f]{1,512}$/u;
const ASSIGNEE_PATTERN = /^(?:@me|[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?)$/iu;
const LABEL_PATTERN = /^[^,\x00-\x1f\x7f]{1,100}$/u;
const CODING_FILE_PATTERN =
  /^(?:[a-z0-9_][a-z0-9_.-]*\/)*[a-z0-9_][a-z0-9_.-]*\.(?:[cm]?[jt]sx?|py|go|rs|swift|kt|cs|java|css|scss|html|md|json|yaml|yml|toml)$/iu;

function bodyError(message = 'Invalid action parameters.'): never {
  throw new ControlError(400, message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && pattern.test(value);
}

function isText(value: unknown, maxLength: number): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= maxLength &&
    !value.includes('\0')
  );
}

function isCodingFile(file: unknown): file is string {
  return (
    matches(file, CODING_FILE_PATTERN) &&
    file.length <= 240 &&
    !file
      .split('/')
      .some((part) =>
        /^(?:AGENTS\.md|(?:package-lock|npm-shrinkwrap|credentials?|secrets?)\.)/iu.test(part),
      )
  );
}

function exactKeys(value: Record<string, unknown>, ...keys: string[]): boolean {
  const expected = new Set(['kind', 'effortId', 'confirmed', ...keys]);
  return (
    Object.keys(value).length === expected.size &&
    Object.keys(value).every((key) => expected.has(key))
  );
}

export function parseAction(value: unknown): AlmightyAction {
  if (!isRecord(value) || value.confirmed !== true) bodyError('Explicit confirmation is required.');
  const { kind, effortId } = value;
  if (!matches(effortId, ID_PATTERN)) bodyError();
  switch (kind) {
    case 'assign':
    case 'unassign':
      if (!exactKeys(value, 'assignee') || !matches(value.assignee, ASSIGNEE_PATTERN)) bodyError();
      return { kind, effortId, assignee: value.assignee };
    case 'add-label':
    case 'remove-label':
      if (
        !exactKeys(value, 'label') ||
        !matches(value.label, LABEL_PATTERN) ||
        value.label.trim() !== value.label
      )
        bodyError();
      return { kind, effortId, label: value.label };
    case 'comment':
      if (!exactKeys(value, 'body') || !isText(value.body, 8_000)) bodyError();
      return { kind, effortId, body: value.body };
    case 'worktree-create':
      if (exactKeys(value)) return { kind, effortId };
      if (
        !exactKeys(value, 'expectedHeadOid') ||
        !matches(value.expectedHeadOid, /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u)
      ) {
        bodyError();
      }
      return { kind, effortId, expectedHeadOid: value.expectedHeadOid };
    case 'close':
    case 'reopen':
    case 'worktree-lock':
    case 'worktree-unlock':
    case 'run-stop':
      if (!exactKeys(value)) bodyError();
      return { kind, effortId };
    case 'hatsu-launch': {
      const { workflow, condition, maxIterations, instruction, files, replacements } = value;
      if (
        (workflow === 'pr-state' || workflow === 'backlog-state' || workflow === 'review-state') &&
        exactKeys(value, 'workflow')
      ) {
        return { kind, effortId, workflow };
      }
      if (
        workflow === 'izanami' &&
        exactKeys(value, 'workflow', 'condition', 'maxIterations') &&
        (condition === 'checks-settled' || condition === 'ready') &&
        typeof maxIterations === 'number' &&
        Number.isInteger(maxIterations) &&
        maxIterations >= 1 &&
        maxIterations <= 20
      )
        return { kind, effortId, workflow, condition, maxIterations };
      if (
        workflow === 'code-write' &&
        exactKeys(value, 'workflow', 'instruction', 'files') &&
        isText(instruction, 2_000) &&
        Array.isArray(files) &&
        files.length > 0 &&
        files.length <= 8 &&
        files.every(isCodingFile) &&
        new Set(files).size === files.length
      )
        return { kind, effortId, workflow, instruction, files };
      if (
        workflow === 'apply-edits' &&
        exactKeys(value, 'workflow', 'replacements') &&
        Array.isArray(replacements) &&
        replacements.length > 0 &&
        replacements.length <= 8 &&
        replacements.every(
          (edit): edit is { path: string; content: string } =>
            isRecord(edit) &&
            Object.keys(edit).length === 2 &&
            isCodingFile(edit.path) &&
            typeof edit.content === 'string' &&
            !edit.content.includes('\0'),
        ) &&
        new Set(replacements.map((edit) => edit.path)).size === replacements.length
      )
        return { kind, effortId, workflow, replacements };
      return bodyError('Invalid or unsupported Hatsu workflow parameters.');
    }
    default:
      return bodyError('Unsupported action.');
  }
}

export async function readActionBody(request: Request, limit = BODY_LIMIT): Promise<unknown> {
  if (
    request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !==
    'application/json'
  ) {
    throw new ControlError(415, 'Send actions as JSON.');
  }
  if (Number(request.headers.get('content-length')) > limit) {
    throw new ControlError(413, 'Action payload is too large.');
  }
  const reader = request.body?.getReader();
  if (!reader) return bodyError('Action payload is required.');
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new ControlError(413, 'Action payload is too large.');
    }
    chunks.push(value);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
  } catch {
    return bodyError('Invalid JSON.');
  }
  return parsed;
}

export async function readAction(request: Request): Promise<AlmightyAction> {
  return parseAction(await readActionBody(request));
}
