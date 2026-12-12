import { describe, expect, it } from 'vitest';
import { renderMarkup } from '@/test/render';
import { EffortBoard, localTime } from './EffortBoard';

describe('effort board', () => {
  it('renders an accessible loading state and refresh control', () => {
    const html = renderMarkup(<EffortBoard />);
    expect(html).toContain('aria-label="Effort board"');
    expect(html).toContain('Connecting to effort sources');
    expect(html).toContain('Refresh now');
  });
  it('formats relative time and an absolute device-local English time', () => {
    const now = Date.parse('2026-12-10T12:00:00Z');
    expect(localTime('2026-12-10T11:00:00Z', now).relative).toBe('1 hour ago');
    expect(localTime('2026-12-10T11:00:00Z', now).absolute).toContain('2026');
    expect(localTime('invalid', now)).toEqual({ relative: 'Unknown time', absolute: 'invalid' });
  });
});
