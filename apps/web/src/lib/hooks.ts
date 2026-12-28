import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { api } from './api';

export type Me = {
  id: string;
  role: 'PATIENT' | 'DOCTOR' | 'RECEPTIONIST' | 'LAB_TECH' | 'PATHOLOGIST' | 'ADMIN';
  name: string;
  branchId: number | null;
  patientId: string | null;
  doctorId: string | null;
};

export const useGet = <T = any>(path: string, enabled = true) =>
  useQuery({ queryKey: [path], queryFn: () => api<T>(path), enabled });

/**
 * A write. The idempotency key stays the same until the write succeeds, so
 * pressing the button again after a network failure cannot act twice.
 */
export function useAction<V = void, T = any>(request: (vars: V, key: string) => Promise<T>) {
  const client = useQueryClient();
  const key = useRef<string>(undefined);
  return useMutation({
    mutationFn: (vars: V) => request(vars, (key.current ??= crypto.randomUUID())),
    onSuccess: () => {
      key.current = undefined;
    },
    onError: (error) => {
      // A rejected request is final; only an unknown outcome is retried with the same key.
      const status = (error as { status?: number }).status ?? 0;
      if (status >= 400 && status < 500) key.current = undefined;
    },
    // Refetch even after errors: a conflict means what is on screen is out of date.
    onSettled: () => client.invalidateQueries(),
  });
}

/** Refreshes data when the server says something changed. */
export function useLiveUpdates() {
  const client = useQueryClient();
  const [online, setOnline] = useState(true);
  useEffect(() => {
    const source = new EventSource('/api/events');
    let timer: number | undefined;
    const refresh = () => {
      clearTimeout(timer);
      // Several events from one action become one refetch.
      timer = window.setTimeout(() => void client.invalidateQueries(), 150);
    };
    source.onopen = () => {
      setOnline(true);
      refresh(); // catch up on anything missed while disconnected
    };
    source.onerror = () => setOnline(false);
    source.onmessage = refresh;
    return () => {
      clearTimeout(timer);
      source.close();
    };
  }, [client]);
  return online;
}
