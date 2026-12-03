import { useEffect, useState } from 'react';
import type { Overview } from './api';

export type StreamStatus = 'connecting' | 'live' | 'reconnecting';

/**
 * Subscribes to the gateway's Server-Sent Events metrics stream. EventSource sends the
 * session cookie and reconnects automatically; we surface the connection state.
 */
export function useMetricsStream(seconds = 120): { data: Overview | undefined; status: StreamStatus } {
  const [data, setData] = useState<Overview>();
  const [status, setStatus] = useState<StreamStatus>('connecting');

  useEffect(() => {
    const source = new EventSource(`/admin/api/metrics/stream?seconds=${seconds}`);
    source.addEventListener('snapshot', (e) => {
      setData(JSON.parse((e as MessageEvent<string>).data) as Overview);
      setStatus('live');
    });
    source.onerror = () => setStatus('reconnecting');
    return () => source.close();
  }, [seconds]);

  return { data, status };
}
