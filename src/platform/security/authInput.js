export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;
export const EMAIL_MAX_LENGTH = 254;
export const DISPLAY_NAME_MAX_LENGTH = 100;

export const PENDING_TITLE = 'Thiết bị mới cần được duyệt';
export const PENDING_MESSAGE =
  'Thiết bị này chưa được cấp quyền truy cập. Hãy duyệt nó từ một thiết bị đã đăng nhập rồi đăng nhập lại.';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const lengthOf = (text) => Array.from(text).length;

const isValidEmail = (email) => email.length <= EMAIL_MAX_LENGTH && EMAIL_PATTERN.test(email);

/** @returns {string|null} message to show, or null when the input is acceptable */
export const validateLoginInput = ({ email, password }) => {
  const trimmedEmail = String(email || '').trim();

  if (!trimmedEmail || !password) {
    return 'Please enter both your email and password.';
  }

  if (!isValidEmail(trimmedEmail) || lengthOf(password) > PASSWORD_MAX_LENGTH) {
    return 'Incorrect email or password.';
  }

  return null;
};

export const validateSignUpInput = ({ displayName, email, password }) => {
  const trimmedName = String(displayName || '').trim();
  const trimmedEmail = String(email || '').trim();

  if (!trimmedName || !trimmedEmail || !password) {
    return 'Please enter your name, email, and password.';
  }

  if (lengthOf(trimmedName) > DISPLAY_NAME_MAX_LENGTH) {
    return `Name must be at most ${DISPLAY_NAME_MAX_LENGTH} characters.`;
  }

  if (!isValidEmail(trimmedEmail)) {
    return 'Please enter a valid email address.';
  }

  const passwordLength = lengthOf(password);

  if (passwordLength < PASSWORD_MIN_LENGTH || passwordLength > PASSWORD_MAX_LENGTH) {
    return `Password must be ${PASSWORD_MIN_LENGTH} to ${PASSWORD_MAX_LENGTH} characters.`;
  }

  return null;
};

const CREDENTIAL_STATUSES = [400, 401, 403, 404, 409];

/*
 * One message per failure class, never the server's text: nothing here tells whether an email
 * exists or which credential was wrong.
 */
export const describeAuthError = (error, action = 'login') => {
  if (error && (error.status === 429 || error.code === 'RATE_LIMITED')) {
    const seconds = Number(error.retryAfterSeconds);

    return Number.isFinite(seconds) && seconds > 0
      ? `Too many attempts. Try again in ${Math.ceil(seconds)} seconds.`
      : 'Too many attempts. Try again later.';
  }

  if (error && error.code === 'NETWORK_ERROR') {
    return 'Cannot reach the server. Check your connection and try again.';
  }

  if (error && error.status >= 500) {
    return 'The service is temporarily unavailable. Try again later.';
  }

  if (error && CREDENTIAL_STATUSES.includes(error.status)) {
    return action === 'register'
      ? 'Could not create the account. Check your details and try again.'
      : 'Incorrect email or password.';
  }

  return 'Something went wrong. Please try again.';
};
