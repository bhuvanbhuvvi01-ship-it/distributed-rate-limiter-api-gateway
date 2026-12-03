import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ThemeToggle } from '../src/components/shell';
import { TrafficChart } from '../src/components/traffic-chart';
import { ApiError, api, UNAUTHORIZED_EVENT } from '../src/lib/api';
import { isPast, prettyBody, timeAgo } from '../src/lib/format';
import { ThemeProvider } from '../src/lib/theme';

const matchMedia = (dark: boolean) =>
  vi.fn().mockImplementation(() => ({ matches: dark, addEventListener: vi.fn(), removeEventListener: vi.fn() }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  document.documentElement.className = '';
});

describe('api client', () => {
  it('calls the admin API on the same origin with JSON bodies', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"ok":true}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(api('/plans', { method: 'POST', json: { name: 'Pro' } })).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledWith('/admin/api/plans', expect.objectContaining({ body: '{"name":"Pro"}', credentials: 'same-origin' }));
  });

  it('turns validation errors into readable messages', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: { code: 'VALIDATION_ERROR', message: 'x', details: [{ path: 'limit', message: 'Too small' }] } }), {
          status: 400,
        }),
      ),
    );
    const err = (await api('/plans').catch((e: unknown) => e)) as ApiError;
    expect(err).toBeInstanceOf(ApiError);
    expect(err.message).toBe('limit: Too small');
  });

  it('broadcasts expired sessions', async () => {
    const listener = vi.fn();
    window.addEventListener(UNAUTHORIZED_EVENT, listener);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 401 })));
    await expect(api('/tenants')).rejects.toMatchObject({ status: 401 });
    expect(listener).toHaveBeenCalledOnce();
    window.removeEventListener(UNAUTHORIZED_EVENT, listener);
  });
});

describe('format helpers', () => {
  it('formats relative time, JSON bodies and expiry', () => {
    expect(timeAgo(new Date(Date.now() - 90_000).toISOString())).toBe('1m ago');
    expect(prettyBody('{"a":1}')).toContain('\n');
    expect(isPast(new Date(Date.now() - 1000).toISOString())).toBe(true);
    expect(isPast(new Date(Date.now() + 60_000).toISOString())).toBe(false);
    expect(isPast(null)).toBe(false);
  });
});

describe('TrafficChart', () => {
  it('stacks one bar segment per non-zero outcome and shows the latest values', () => {
    const series = [
      { t: 1_700_000_000_000, allowed: 4, throttled: 2, rejected: 0, error: 0, avgLatencyMs: 3 },
      { t: 1_700_000_001_000, allowed: 1, throttled: 0, rejected: 1, error: 1, avgLatencyMs: 5 },
    ];
    const { container } = render(<TrafficChart series={series} />);
    // 2 hover backgrounds + 2 + 3 coloured segments
    expect(container.querySelectorAll('rect')).toHaveLength(7);
    expect(screen.getByRole('img', { name: /requests per second/i })).toBeTruthy();
    expect(screen.getByText('Upstream errors').textContent).toBe('Upstream errors1');
  });
});

describe('theme', () => {
  it('persists the chosen theme and toggles the dark class', () => {
    vi.stubGlobal('matchMedia', matchMedia(false));
    render(
      <ThemeProvider>
        <ThemeToggle />
      </ThemeProvider>,
    );
    fireEvent.click(screen.getByRole('radio', { name: 'Dark theme' }));
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(localStorage.getItem('gk-theme')).toBe('dark');
    fireEvent.click(screen.getByRole('radio', { name: 'Light theme' }));
    expect(document.documentElement.classList.contains('dark')).toBe(false);
  });
});
