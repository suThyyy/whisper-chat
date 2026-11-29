/** API error with a contract code ({code, message, requestId}); messages never carry secrets. */
export class ApiError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export const unauthorized = (): ApiError => new ApiError(401, 'UNAUTHORIZED', 'Authentication required');
/** Missing, foreign and concealed resources all look the same. */
export const notFound = (): ApiError => new ApiError(404, 'NOT_FOUND', 'Not found');
export const badRequest = (code: string, message: string): ApiError => new ApiError(400, code, message);
export const conflict = (code: string, message: string): ApiError => new ApiError(409, code, message);
/** One generic error for every cryptographic verification failure. */
export const verificationFailed = (): ApiError =>
  new ApiError(400, 'E2EE_VERIFICATION_FAILED', 'E2EE verification failed');
