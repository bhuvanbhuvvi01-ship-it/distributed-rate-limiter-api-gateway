import type { Algorithm } from './api';

export const ALGORITHM_HELP: Record<Algorithm, { title: string; body: string }> = {
  TOKEN_BUCKET: {
    title: 'Token bucket',
    body: 'Refills continuously at limit ÷ window and lets clients burst up to the bucket capacity. Smooth, burst-friendly, and constant memory.',
  },
  SLIDING_WINDOW: {
    title: 'Sliding window (log)',
    body: 'Counts requests in the exact trailing window, so there is no burst at window edges. Precise, with memory proportional to the limit.',
  },
  FIXED_WINDOW: {
    title: 'Fixed window',
    body: 'One counter per calendar window. The cheapest option, but allows up to 2× the limit across a window boundary.',
  },
};
