const encodeQueryValue = (value) => encodeURIComponent(String(value));

export const createSyncApi = ({ request } = {}) => {
  if (typeof request !== 'function') {
    throw new Error('createSyncApi requires a request function');
  }

  const sync = async ({ after = '0', limit = 100 } = {}) => {
    const query = `?after=${encodeQueryValue(after)}&limit=${encodeQueryValue(limit)}`;
    const response = await request({ method: 'GET', path: `/sync${query}` });

    return response.data;
  };

  return { sync };
};
