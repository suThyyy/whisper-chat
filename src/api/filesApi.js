import { ApiError, createHttpClient } from './messagesApi';

const encodeSegment = (value) => encodeURIComponent(String(value));

export const createFilesApi = ({ baseUrl, getAccessToken, fetchImpl, request } = {}) => {
  const client = request ? { request } : createHttpClient({ baseUrl, getAccessToken, fetchImpl });

  const reserveUpload = ({ chatId, messageId, ciphertextBytes, ciphertextSha256 } = {}) => {
    if (!chatId || !messageId) {
      return Promise.reject(
        new ApiError({
          code: 'INVALID_ARGUMENT',
          message: 'chatId and messageId are required',
        })
      );
    }

    return client.request({
      method: 'POST',
      path: `/chats/${encodeSegment(chatId)}/uploads`,
      body: { ciphertextBytes, ciphertextSha256, messageId },
    });
  };

  const uploadCiphertext = ({ uploadId, bytes } = {}) => {
    if (!uploadId) {
      return Promise.reject(
        new ApiError({
          code: 'INVALID_ARGUMENT',
          message: 'uploadId is required',
        })
      );
    }

    if (!(bytes instanceof Uint8Array) && !(bytes instanceof ArrayBuffer)) {
      return Promise.reject(
        new ApiError({
          code: 'INVALID_ARGUMENT',
          message: 'bytes must be a Uint8Array or ArrayBuffer',
        })
      );
    }

    return client.request({
      method: 'PUT',
      path: `/uploads/${encodeSegment(uploadId)}`,
      rawBody: bytes,
    });
  };

  const downloadCiphertext = ({ attachmentId } = {}) =>
    client.request({
      method: 'GET',
      path: `/attachments/${encodeSegment(attachmentId)}`,
      responseType: 'arrayBuffer',
    });

  return {
    downloadCiphertext,
    reserveUpload,
    uploadCiphertext,
  };
};
