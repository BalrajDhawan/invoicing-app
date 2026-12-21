'use client';
import useSWR from 'swr';
import { useEffect, useState } from 'react';
import { fetcher } from './api';
import type { Me } from './types';

export function useMe() {
  return useSWR<Me>('/auth/me', fetcher, { revalidateOnFocus: false });
}

export function useDebounced<T>(value: T, ms = 200): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}
