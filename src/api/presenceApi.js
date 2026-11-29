import { createHttpClient } from './messagesApi';
import { createAuthSessionRequest } from './authSessionClient';

export const MAX_PRESENCE_BATCH = 10;

export const createPresenceApi = ({ baseUrl, getAccessToken, fetchImpl, request } = {}) => {
  const client = request ? { request } : createHttpClient({ baseUrl, getAccessToken, fetchImpl });

  const getPresence = async ({ userIds = [] } = {}) => {
    const uniqueIds = [
      ...new Set(
        (Array.isArray(userIds) ? userIds : []).filter(
          (id) => typeof id === 'string' && id.trim().length > 0
        )
      ),
    ];

    if (uniqueIds.length === 0) {
      return { data: [], status: 200 };
    }

    const batches = [];

    for (let index = 0; index < uniqueIds.length; index += MAX_PRESENCE_BATCH) {
      batches.push(uniqueIds.slice(index, index + MAX_PRESENCE_BATCH));
    }

    const responses = await Promise.all(
      batches.map((batch) =>
        client.request({
          method: 'GET',
          path: `/presence?userIds=${batch.map((id) => encodeURIComponent(id)).join(',')}`,
        })
      )
    );

    const items = responses.flatMap((response) =>
      Array.isArray(response?.data) ? response.data : []
    );

    return { data: items, status: 200 };
  };

  return { getPresence };
};

export const presenceApi = createPresenceApi({ request: createAuthSessionRequest() });
