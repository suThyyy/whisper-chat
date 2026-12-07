import { createHttpClient } from './messagesApi';
import { createAuthSessionRequest } from './authSessionClient';

const encodeSegment = (value) => encodeURIComponent(String(value));

export const createDevicesApi = ({ baseUrl, getAccessToken, fetchImpl, request } = {}) => {
  const client = request ? { request } : createHttpClient({ baseUrl, getAccessToken, fetchImpl });

  return {
    approveDevice: ({ approvalSignature, approvingDeviceId, deviceId, reauthToken } = {}) =>
      client.request({
        body: { approvalSignature, approvingDeviceId, reauthToken },
        method: 'POST',
        path: `/devices/${encodeSegment(deviceId)}/approve`,
      }),
    deletePushToken: ({ deviceId } = {}) =>
      client.request({
        method: 'DELETE',
        path: `/devices/${encodeSegment(deviceId)}/push-token`,
      }),
    listDevices: () => client.request({ method: 'GET', path: '/devices' }),
    listSessions: () => client.request({ method: 'GET', path: '/sessions' }),
    reportSecurityEvent: ({ kind } = {}) =>
      client.request({
        body: { kind },
        method: 'POST',
        path: '/security-events',
      }),
    revokeDevice: ({ deviceId } = {}) =>
      client.request({
        method: 'DELETE',
        path: `/devices/${encodeSegment(deviceId)}`,
      }),
    revokeSession: ({ sessionId } = {}) =>
      client.request({
        method: 'DELETE',
        path: `/sessions/${encodeSegment(sessionId)}`,
      }),
    setPushToken: ({ deviceId, provider = 'expo', token } = {}) =>
      client.request({
        body: { provider, token },
        method: 'PUT',
        path: `/devices/${encodeSegment(deviceId)}/push-token`,
      }),
  };
};

export const devicesApi = createDevicesApi({ request: createAuthSessionRequest() });
