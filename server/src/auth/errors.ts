import { ApiError } from '../messages/errors.js';

export { ApiError };

export const GENERIC_LOGIN_ERROR = 'Invalid email or password';
export const GENERIC_AUTH_ERROR = 'Authentication required';

export const invalidCredentials = (): ApiError => new ApiError(401, 'UNAUTHORIZED', GENERIC_LOGIN_ERROR);

export const authUnauthorized = (message = GENERIC_AUTH_ERROR): ApiError => new ApiError(401, 'UNAUTHORIZED', message);

export const authBadRequest = (code: string, message: string): ApiError => new ApiError(400, code, message);

export const authConflict = (code: string, message: string): ApiError => new ApiError(409, code, message);
