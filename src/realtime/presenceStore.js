import { useMemo, useState, useEffect } from 'react';

import { presenceApi } from '../api/presenceApi';
import { subscribeServerEvents } from './socketClient';

const isPresenceRecord = (entry) =>
  Boolean(entry) &&
  typeof entry.userId === 'string' &&
  entry.userId.length > 0 &&
  typeof entry.online === 'boolean';

export const createPresenceStore = ({ api = presenceApi } = {}) => {
  const listeners = new Set();
  let entries = {};

  const notify = () => {
    listeners.forEach((listener) => {
      try {
        listener(entries);
      } catch (error) {
        // listener failure must not break other subscribers
      }
    });
  };

  const applyPresenceList = (items) => {
    if (!Array.isArray(items) || items.length === 0) {
      return;
    }

    let changed = false;
    const next = { ...entries };

    items.forEach((item) => {
      if (!isPresenceRecord(item)) {
        return;
      }

      const normalized = {
        lastSeen: Number.isFinite(item.lastSeen) ? item.lastSeen : 0,
        online: item.online,
        userId: item.userId,
      };
      const prev = next[item.userId];

      if (!prev || prev.online !== normalized.online || prev.lastSeen !== normalized.lastSeen) {
        next[item.userId] = normalized;
        changed = true;
      }
    });

    if (changed) {
      entries = next;
      notify();
    }
  };

  const applyPresenceEvent = (payload) => {
    if (isPresenceRecord(payload)) {
      applyPresenceList([payload]);
    }
  };

  const fetchPresence = async (userIds, customApi = api) => {
    if (!Array.isArray(userIds) || userIds.length === 0) {
      return [];
    }

    try {
      const response = await customApi.getPresence({ userIds });
      const items = Array.isArray(response?.data) ? response.data : [];

      applyPresenceList(items);

      return items;
    } catch (error) {
      return [];
    }
  };

  const clear = () => {
    if (Object.keys(entries).length === 0) {
      return;
    }

    entries = {};
    notify();
  };

  return {
    applyPresenceEvent,
    applyPresenceList,
    clear,
    fetchPresence,
    getPresence: (userId) => entries[userId] || null,
    getSnapshot: () => entries,
    subscribe: (listener) => {
      listeners.add(listener);

      return () => listeners.delete(listener);
    },
  };
};

export const presenceStore = createPresenceStore();

subscribeServerEvents((name, payload) => {
  if (name === 'presence.changed') {
    presenceStore.applyPresenceEvent(payload);
  }
});

export const usePresence = (userIds, { store = presenceStore, api } = {}) => {
  const key = useMemo(
    () =>
      [...new Set((Array.isArray(userIds) ? userIds : []).filter(Boolean))].sort().join(','),
    [userIds]
  );
  const [snapshot, setSnapshot] = useState(() => store.getSnapshot());

  useEffect(() => {
    setSnapshot(store.getSnapshot());

    return store.subscribe(setSnapshot);
  }, [store]);

  useEffect(() => {
    if (!key) {
      return;
    }

    store.fetchPresence(key.split(','), api);
  }, [api, key, store]);

  return snapshot;
};
