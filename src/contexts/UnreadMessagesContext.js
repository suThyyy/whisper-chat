import PropTypes from 'prop-types';
import React, { useMemo, useState, useEffect, useContext, createContext } from 'react';

import { AuthenticatedUserContext } from './AuthenticatedUserContext';

export const UnreadMessagesContext = createContext({
  setUnreadCount: () => {},
  unreadCount: 0,
});

export const UnreadMessagesProvider = ({ children }) => {
  const { user } = useContext(AuthenticatedUserContext);
  const [unreadCount, setUnreadCount] = useState(0);

  useEffect(() => {
    setUnreadCount(0);
  }, [user]);

  const value = useMemo(() => ({ setUnreadCount, unreadCount }), [unreadCount]);

  return <UnreadMessagesContext.Provider value={value}>{children}</UnreadMessagesContext.Provider>;
};

UnreadMessagesProvider.propTypes = {
  children: PropTypes.node.isRequired,
};
