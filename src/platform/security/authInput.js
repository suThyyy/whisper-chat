export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;
export const EMAIL_MAX_LENGTH = 254;
export const DISPLAY_NAME_MAX_LENGTH = 100;
export const ABOUT_MAX_LENGTH = 500;
export const DELETE_ACCOUNT_CONFIRMATION = 'DELETE_MY_ACCOUNT';

export const PENDING_TITLE = 'Thiết bị mới cần được duyệt';
export const PENDING_MESSAGE =
  'Thiết bị này chưa được cấp quyền truy cập. Hãy đối chiếu mã xác nhận bên dưới với thiết bị cũ đã đăng nhập, duyệt trên thiết bị cũ rồi bấm Thử đăng nhập lại.';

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

export const validateProfileInput = ({ displayName, about }) => {
  const trimmedName = String(displayName || '').trim();
  const normalizedAbout = String(about ?? '');

  if (!trimmedName) {
    return 'Tên hiển thị không được để trống.';
  }

  if (lengthOf(trimmedName) > DISPLAY_NAME_MAX_LENGTH) {
    return `Tên hiển thị tối đa ${DISPLAY_NAME_MAX_LENGTH} ký tự.`;
  }

  if (lengthOf(normalizedAbout) > ABOUT_MAX_LENGTH) {
    return `Giới thiệu tối đa ${ABOUT_MAX_LENGTH} ký tự.`;
  }

  return null;
};

export const validatePasswordChangeInput = ({
  currentPassword,
  newPassword,
  confirmPassword,
}) => {
  if (!currentPassword || !newPassword) {
    return 'Vui lòng nhập mật khẩu hiện tại và mật khẩu mới.';
  }

  const newLen = lengthOf(newPassword);

  if (newLen < PASSWORD_MIN_LENGTH || newLen > PASSWORD_MAX_LENGTH) {
    return `Mật khẩu mới phải từ ${PASSWORD_MIN_LENGTH} đến ${PASSWORD_MAX_LENGTH} ký tự.`;
  }

  if (confirmPassword !== undefined && newPassword !== confirmPassword) {
    return 'Mật khẩu xác nhận không khớp.';
  }

  return null;
};

export const validateDeleteAccountInput = ({ password, confirmation }) => {
  if (!password) {
    return 'Vui lòng nhập mật khẩu hiện tại để xác nhận.';
  }

  if (String(confirmation || '').trim() !== DELETE_ACCOUNT_CONFIRMATION) {
    return `Vui lòng nhập đúng "${DELETE_ACCOUNT_CONFIRMATION}" để xác nhận xóa tài khoản.`;
  }

  return null;
};

export const describeAccountError = (error) => {
  if (error && (error.status === 429 || error.code === 'RATE_LIMITED')) {
    const seconds = Number(error.retryAfterSeconds);

    return Number.isFinite(seconds) && seconds > 0
      ? `Thao tác quá nhanh. Thử lại sau ${Math.ceil(seconds)} giây.`
      : 'Thao tác quá nhanh. Vui lòng thử lại sau.';
  }

  if (error && error.status === 401) {
    return 'Xác thực không hợp lệ. Vui lòng kiểm tra lại mật khẩu.';
  }

  if (error && error.status === 409) {
    return 'Không thể thực hiện do xung đột trạng thái (ví dụ: bạn đang là chủ nhóm, hãy chuyển quyền hoặc giải tán nhóm trước).';
  }

  if (error && error.status === 413) {
    return 'Ảnh đại diện vượt quá kích thước cho phép (tối đa 512 KiB).';
  }

  if (error && error.code === 'NETWORK_ERROR') {
    return 'Không thể kết nối máy chủ. Vui lòng thử lại.';
  }

  return 'Không thể thực hiện thao tác. Vui lòng thử lại.';
};
