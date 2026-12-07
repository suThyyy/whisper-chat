import PropTypes from 'prop-types';
import React, { useMemo, useState, useEffect, useContext, useCallback, createContext } from 'react';

import { getL2ChatRuntime } from '../realtime/l2ChatRuntime';
import { AuthenticatedUserContext } from './AuthenticatedUserContext';
import { hasL2Session, subscribeL2Session } from '../services/l2Session';

export const UnreadMessagesContext = createContext({
  markChatRead: async () => {},
  setUnreadCount: () => {},
  unreadByChat: {},
  unreadCount: 0,
});

export const UnreadMessagesProvider = ({ children, runtime: injectedRuntime }) => {
  const { user } = useContext(AuthenticatedUserContext);
  const [sessionReady, setSessionReady] = useState(hasL2Session());
  const [unreadCount, setUnreadCount] = useState(0);
  const [unreadByChat, setUnreadByChat] = useState({});

  useEffect(() => subscribeL2Session(({ ready }) => setSessionReady(ready)), []);

  useEffect(() => {
    if (!user || (!injectedRuntime && !sessionReady)) {
      setUnreadCount(0);
      setUnreadByChat({});
      return undefined;
    }

    const runtime = injectedRuntime || getL2ChatRuntime();

    return runtime.subscribeUnread((summary) => {
      const nextByChat = (summary && summary.byChat) || {};
      const nextTotal =
        typeof (summary && summary.totalUnread) === 'number'
          ? summary.totalUnread
          : Object.values(nextByChat).reduce((sum, count) => sum + count, 0);

      setUnreadByChat(nextByChat);
      setUnreadCount(nextTotal);
    });
  }, [injectedRuntime, sessionReady, user]);

  const markChatRead = useCallback(
    async (chatId) => {
      if (!user || (!injectedRuntime && !hasL2Session())) {
        return;
      }

      const runtime = injectedRuntime || getL2ChatRuntime();
      await runtime.markChatRead(chatId);
    },
    [injectedRuntime, user]
  );

  const value = useMemo(
    () => ({ markChatRead, setUnreadCount, unreadByChat, unreadCount }),
    [markChatRead, unreadByChat, unreadCount]
  );

  return <UnreadMessagesContext.Provider value={value}>{children}</UnreadMessagesContext.Provider>;
};

UnreadMessagesProvider.propTypes = {
  children: PropTypes.node.isRequired,
  runtime: PropTypes.object,
};
