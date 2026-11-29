import { createHttpClient } from './messagesApi';
import { createAuthSessionRequest } from './authSessionClient';

const encodeSegment = (value) => encodeURIComponent(String(value));

export const createAdminApi = ({ baseUrl, getAccessToken, fetchImpl, request } = {}) => {
  const client = request ? { request } : createHttpClient({ baseUrl, getAccessToken, fetchImpl });

  return {
    disableUser: ({ userId, reason, reauthToken } = {}) =>
      client.request({
        body: { reason, reauthToken },
        method: 'POST',
        path: `/admin/users/${encodeSegment(userId)}/disable`,
      }),
    listAuditEvents: ({ cursor } = {}) =>
      client.request({
        method: 'GET',
        path: cursor ? `/admin/audit?cursor=${encodeURIComponent(String(cursor))}` : '/admin/audit',
      }),
  };
};

export const adminApi = createAdminApi({ request: createAuthSessionRequest() });
